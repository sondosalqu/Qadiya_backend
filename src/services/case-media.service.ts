import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";
import { checkVideo, kindOf, processImage, type MediaKind } from "../utils/media.js";
import { removeUrls, storage } from "./storage.service.js";
import { signFileLink } from "../utils/signedFiles.js";
import { NOT_A_DRAFT, withDraftCase, type Tx } from "./draft-guard.service.js";
import { removeUnreferenced } from "./file-refs.service.js";

/* =====================================================================
   صور وفيديوهات القضية (للأدمن، بعد Save as draft وقبل Publish)

   كل خانة إلها اسم متوقع محسوب من الـcode (ما في عمود للأسامي):
     cover.jpg · P-02.jpg (persons.code) · E-03.jpg / E-03.mp4
     scene_<code>.jpg · post_01.jpg (من POST-01)
   ===================================================================== */

export type MediaTarget = "cover" | "person" | "scene" | "evidence" | "post";

export interface MediaSlot {
  target: MediaTarget;
  id: string;                     // case_id للغلاف، وإلا id الصف
  code: string | null;            // P-02, E-03, main_hall, POST-01
  label: string;
  expected: string | null;        // الاسم المتوقع للملف
  accepts: MediaKind[];
  required: boolean;              // لازم قبل النشر
  hidden: boolean;                // Part B
  url: string | null;
  thumbnail_url: string | null;
}

export interface UploadFile { originalname: string; mimetype: string; buffer: Buffer }

const pad2 = (n: number) => String(n).padStart(2, "0");
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

type Db = Tx | typeof prisma;

/** a quick answer before a big file is processed; withDraftCase decides for real (under the lock) */
async function draftOrFail(caseId: bigint) {
  const c = await prisma.cases.findUnique({ where: { case_id: caseId }, select: { publish_status: true } });
  if (!c) throw new HttpError(404, "Case not found", "CASE_NOT_FOUND");
  if (c.publish_status !== "draft") throw new HttpError(409, "Media can only be changed while the case is a draft", NOT_A_DRAFT);
}

// ---------- the slots ----------
export async function listSlots(caseId: bigint, db: Db = prisma): Promise<MediaSlot[]> {
  const c = await db.cases.findUnique({
    where: { case_id: caseId },
    select: {
      case_number: true, title: true, cover_image_url: true,
      persons_persons_case_idTocases: { orderBy: [{ display_order: "asc" }, { person_id: "asc" }], select: { person_id: true, code: true, full_name: true, photo_url: true, is_hidden_initially: true } },
      crime_scenes: { orderBy: { display_order: "asc" }, select: { scene_id: true, code: true, title: true, image_url: true, is_hidden_initially: true } },
      evidence_items: { where: { origin_type: "police" }, orderBy: { display_order: "asc" }, select: { evidence_id: true, code: true, title: true, media_type: true, file_url: true, thumbnail_url: true, is_hidden_initially: true } },
      social_posts: { orderBy: { post_id: "asc" }, select: { post_id: true, code: true, image_url: true, is_hidden_initially: true, persons: { select: { full_name: true } } } },
    },
  });
  if (!c) throw new HttpError(404, "Case not found", "CASE_NOT_FOUND");

  const slots: MediaSlot[] = [{
    target: "cover", id: String(caseId), code: null, label: `${c.case_number} — ${c.title}`, expected: "cover.jpg",
    accepts: ["image"], required: false, hidden: false, url: c.cover_image_url, thumbnail_url: null,
  }];
  c.persons_persons_case_idTocases.forEach((p, i) => {
    const code = p.code ?? `P-${pad2(i + 1)}`;          // persons.code (v4.7); a person without one: its place in the list
    slots.push({ target: "person", id: String(p.person_id), code, label: p.full_name, expected: `${code}.jpg`,
                 accepts: ["image"], required: false, hidden: p.is_hidden_initially, url: p.photo_url, thumbnail_url: null });
  });
  for (const s of c.crime_scenes)
    slots.push({ target: "scene", id: String(s.scene_id), code: s.code, label: s.title, expected: s.code ? `scene_${s.code}.jpg` : null,
                 accepts: ["image"], required: true, hidden: s.is_hidden_initially, url: s.image_url, thumbnail_url: null });
  for (const e of c.evidence_items) {
    const video = e.media_type === "video";
    slots.push({ target: "evidence", id: String(e.evidence_id), code: e.code, label: e.title,
                 expected: e.code ? `${e.code}.${video ? "mp4" : "jpg"}` : null,
                 accepts: video ? ["video"] : ["image"], required: e.media_type === "image" || video,
                 hidden: e.is_hidden_initially, url: e.file_url, thumbnail_url: e.thumbnail_url });
  }
  for (const p of c.social_posts) {
    const n = /^POST-(\d+)$/.exec(p.code ?? "")?.[1];
    slots.push({ target: "post", id: String(p.post_id), code: p.code, label: `Post by ${p.persons.full_name}`, expected: n ? `post_${n}.jpg` : null,
                 accepts: ["image"], required: false, hidden: p.is_hidden_initially, url: p.image_url, thumbnail_url: null });
  }
  return slots;
}

// ---------- which slot a file name is for ----------
function slotForName(fileName: string, slots: MediaSlot[]): MediaSlot | null {
  const base = fileName.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "").toLowerCase();
  const find = (target: MediaTarget, code: string) => slots.find((s) => s.target === target && s.code?.toLowerCase() === code) ?? null;
  if (base === "cover") return slots.find((s) => s.target === "cover") ?? null;

  const person = /^p-?(\d{1,3})$/.exec(base);
  if (person) return find("person", `p-${pad2(Number(person[1]))}`);
  const evidence = /^e-?(\d{1,3})$/.exec(base);
  if (evidence) return find("evidence", `e-${pad2(Number(evidence[1]))}`);
  const scene = /^scene_(.+)$/.exec(base);
  if (scene) return find("scene", scene[1]);
  const post = /^post_(\d{1,3})$/.exec(base);
  if (post) return find("post", `post-${pad2(Number(post[1]))}`);
  const author = /^post_(.+)$/.exec(base)?.[1];
  if (author) {
    // older files name posts after their author ("post_omar_khatib.jpg"): only if that author has one post
    const own = slots.filter((s) => s.target === "post" && slug(s.label.replace(/^Post by /, "")) === author);
    return own.length === 1 ? own[0] : null;
  }
  return null;
}

// ---------- write one file into one slot ----------
/* 1. checks (outside the lock): the case is a draft, the slot exists and takes this kind of file
   2. the file is processed and stored (outside the lock: it can take a while)
   3. one transaction under the case lock: reads the slot again (its current file), writes the link
   4. failed anywhere after 2 → the new files are removed (nothing points to them)
      committed → the file it replaced is removed, unless another row still uses it */
function kindFor(slot: MediaSlot, file: UploadFile): MediaKind {
  const kind = kindOf(file.originalname, file.mimetype);
  if (!kind) throw new HttpError(422, "Only JPEG, PNG, WebP images and MP4, WebM videos are accepted", "UNSUPPORTED_FILE");
  if (!slot.accepts.includes(kind))
    throw new HttpError(422, `This slot needs ${slot.accepts.includes("video") ? "a video" : "an image"}`, "WRONG_MEDIA_KIND");
  return kind;
}

async function writeLink(tx: Tx, slot: MediaSlot, url: string | null, thumb: string | null, size: { width: number; height: number } | null) {
  const id = BigInt(slot.id);
  switch (slot.target) {
    case "cover":
      await tx.cases.update({ where: { case_id: id }, data: { cover_image_url: url, updated_at: new Date() } });
      break;
    case "person":
      await tx.persons.update({ where: { person_id: id }, data: { photo_url: url } });
      break;
    case "scene":
      await tx.crime_scenes.update({ where: { scene_id: id }, data: { image_url: url, image_width: size?.width ?? null, image_height: size?.height ?? null } });
      break;
    case "evidence":
      await tx.evidence_items.update({ where: { evidence_id: id }, data: { file_url: url, thumbnail_url: thumb } });
      break;
    case "post":
      await tx.social_posts.update({ where: { post_id: id }, data: { image_url: url } });
      break;
  }
}

async function store(caseId: bigint, target: MediaTarget, id: string, file: UploadFile) {
  const before = await findSlot(prisma, caseId, target, id);
  const kind = kindFor(before, file);
  const media = kind === "image" ? await processImage(file.buffer) : checkVideo(file.buffer, file.originalname);
  const written: string[] = [];
  let replaced: (string | null)[];
  let saved: { url: string; thumbnail_url: string | null };
  try {
    const main = await storage.save(media.main, media.mime);
    written.push(main.url);
    let thumb: string | null = null;
    if (media.kind === "image" && target === "evidence") {
      thumb = (await storage.save(media.thumb, media.mime)).url;
      written.push(thumb);
    }
    saved = { url: main.url, thumbnail_url: thumb };
    replaced = await withDraftCase(caseId, async (tx) => {
      const slot = await findSlot(tx, caseId, target, id);          // its file now, under the lock
      kindFor(slot, file);
      await writeLink(tx, slot, main.url, thumb, media.kind === "image" ? { width: media.width, height: media.height } : null);
      return [slot.url, slot.thumbnail_url];
    }, "Media");
  } catch (err) {
    await removeUrls(written);                                       // new keys: nothing else can point to them
    throw err;
  }
  await removeUnreferenced(replaced);
  return { slot: before, ...saved };
}

async function findSlot(db: Db, caseId: bigint, target: MediaTarget, id: string): Promise<MediaSlot> {
  const slot = (await listSlots(caseId, db)).find((s) => s.target === target && (target === "cover" || s.id === id));
  if (!slot) throw new HttpError(404, `No ${target} ${id} in this case`, "SLOT_NOT_FOUND");
  return slot;
}

// ---------- endpoints ----------
export async function uploadOne(caseId: bigint, target: MediaTarget, id: string, file: UploadFile) {
  await draftOrFail(caseId);
  const { slot, url, thumbnail_url } = await store(caseId, target, id, file);
  return { target, id: slot.id, url, thumbnail_url };
}

export async function removeOne(caseId: bigint, target: MediaTarget, id: string) {
  const removed = await withDraftCase(caseId, async (tx) => {
    const slot = await findSlot(tx, caseId, target, id);
    await writeLink(tx, slot, null, null, null);
    return [slot.url, slot.thumbnail_url];
  }, "Media");
  await removeUnreferenced(removed);
}

export async function uploadBulk(caseId: bigint, files: UploadFile[]) {
  await draftOrFail(caseId);
  const slots = await listSlots(caseId);
  const matched: { file: string; target: string }[] = [];
  const unmatched: string[] = [];
  const failed: { file: string; reason: string }[] = [];
  const used = new Set<MediaSlot>();

  for (const file of files) {
    const slot = slotForName(file.originalname, slots);
    if (!slot) { unmatched.push(file.originalname); continue; }
    if (used.has(slot)) { failed.push({ file: file.originalname, reason: "Another file in this upload is for the same slot" }); continue; }
    used.add(slot);
    try {
      await store(caseId, slot.target, slot.id, file);              // each file: its own transaction under the case lock
      matched.push({ file: file.originalname, target: slot.code ? `${slot.target} ${slot.code}` : slot.target });
    } catch (err) {
      failed.push({ file: file.originalname, reason: err instanceof HttpError ? err.message : "Could not be saved" });
    }
  }
  return { matched, unmatched, failed };
}

/** The links an admin gets (signed: a Part B image must still preview in the media step).
    Only for the admin routes, which check the role first. The stored links stay unsigned. */
export function forAdmin<T extends { url: string | null; thumbnail_url: string | null }>(x: T): T {
  return { ...x, url: signFileLink(x.url), thumbnail_url: signFileLink(x.thumbnail_url) };
}

/** every stored file of a case (to delete them with the case) */
export async function mediaUrlsOf(caseId: bigint, db: Db = prisma): Promise<string[]> {
  const slots = await listSlots(caseId, db);
  return slots.flatMap((s) => [s.url, s.thumbnail_url]).filter((u): u is string => !!u);
}
