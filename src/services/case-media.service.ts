import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";
import { checkVideo, kindOf, processImage, type MediaKind } from "../utils/media.js";
import { removeUrls, storage } from "./storage.service.js";
import { signFileLink } from "../utils/signedFiles.js";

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

async function draftCase(caseId: bigint) {
  const c = await prisma.cases.findUnique({ where: { case_id: caseId }, select: { publish_status: true } });
  if (!c) throw new HttpError(404, "Case not found", "CASE_NOT_FOUND");
  if (c.publish_status !== "draft") throw new HttpError(409, "Media can only be changed while the case is a draft", "NOT_A_DRAFT");
}

// ---------- the slots ----------
export async function listSlots(caseId: bigint): Promise<MediaSlot[]> {
  const c = await prisma.cases.findUnique({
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
async function store(slot: MediaSlot, file: UploadFile) {
  const kind = kindOf(file.originalname, file.mimetype);
  if (!kind) throw new HttpError(422, "Only JPEG, PNG, WebP images and MP4, WebM videos are accepted", "UNSUPPORTED_FILE");
  if (!slot.accepts.includes(kind))
    throw new HttpError(422, `This slot needs ${slot.accepts.includes("video") ? "a video" : "an image"}`, "WRONG_MEDIA_KIND");

  const media = kind === "image" ? await processImage(file.buffer) : checkVideo(file.buffer, file.originalname);
  const main = await storage.save(media.main, media.mime);
  let thumb: { url: string } | null = null;
  const id = BigInt(slot.id);

  // from here any failure (saving the thumbnail, or the database) removes what was just written: nothing is left orphaned
  try {
    if (media.kind === "image" && slot.target === "evidence") thumb = await storage.save(media.thumb, media.mime);
    switch (slot.target) {
      case "cover":
        await prisma.cases.update({ where: { case_id: id }, data: { cover_image_url: main.url, updated_at: new Date() } });
        break;
      case "person":
        await prisma.persons.update({ where: { person_id: id }, data: { photo_url: main.url } });
        break;
      case "scene":
        await prisma.crime_scenes.update({
          where: { scene_id: id },
          data: { image_url: main.url, image_width: media.kind === "image" ? media.width : null, image_height: media.kind === "image" ? media.height : null },
        });
        break;
      case "evidence":
        await prisma.evidence_items.update({ where: { evidence_id: id }, data: { file_url: main.url, thumbnail_url: thumb?.url ?? null } });
        break;
      case "post":
        await prisma.social_posts.update({ where: { post_id: id }, data: { image_url: main.url } });
        break;
    }
  } catch (err) {
    await removeUrls([main.url, thumb?.url]);
    throw err;
  }
  await removeUrls([slot.url, slot.thumbnail_url]);           // the file it replaced
  return { url: main.url, thumbnail_url: thumb?.url ?? null };
}

async function findSlot(caseId: bigint, target: MediaTarget, id: string): Promise<MediaSlot> {
  const slot = (await listSlots(caseId)).find((s) => s.target === target && (target === "cover" || s.id === id));
  if (!slot) throw new HttpError(404, `No ${target} ${id} in this case`, "SLOT_NOT_FOUND");
  return slot;
}

// ---------- endpoints ----------
export async function uploadOne(caseId: bigint, target: MediaTarget, id: string, file: UploadFile) {
  await draftCase(caseId);
  const slot = await findSlot(caseId, target, id);
  return { target, id: slot.id, ...(await store(slot, file)) };
}

export async function removeOne(caseId: bigint, target: MediaTarget, id: string) {
  await draftCase(caseId);
  const slot = await findSlot(caseId, target, id);
  const sid = BigInt(slot.id);
  switch (target) {
    case "cover": await prisma.cases.update({ where: { case_id: sid }, data: { cover_image_url: null, updated_at: new Date() } }); break;
    case "person": await prisma.persons.update({ where: { person_id: sid }, data: { photo_url: null } }); break;
    case "scene": await prisma.crime_scenes.update({ where: { scene_id: sid }, data: { image_url: null, image_width: null, image_height: null } }); break;
    case "evidence": await prisma.evidence_items.update({ where: { evidence_id: sid }, data: { file_url: null, thumbnail_url: null } }); break;
    case "post": await prisma.social_posts.update({ where: { post_id: sid }, data: { image_url: null } }); break;
  }
  await removeUrls([slot.url, slot.thumbnail_url]);
}

export async function uploadBulk(caseId: bigint, files: UploadFile[]) {
  await draftCase(caseId);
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
      const saved = await store(slot, file);
      Object.assign(slot, saved);                              // a later replace removes the right file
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
export async function mediaUrlsOf(caseId: bigint): Promise<string[]> {
  const slots = await listSlots(caseId);
  return slots.flatMap((s) => [s.url, s.thumbnail_url]).filter((u): u is string => !!u);
}
