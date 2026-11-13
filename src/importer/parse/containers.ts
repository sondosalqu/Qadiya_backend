import type { SplitIssue } from "../split.js";
import type { EvidenceOut } from "./evidence.js";

/* =====================================================================
   CONTAINERS — exhibits that hold other exhibits, opened by the player
   in their own viewer (agreed with the game side, Maiar):

     DEV-   a device         (laptop, USB, phone …)  → a file window
     DOC-   a sheet / letter                          → a page viewer
     BOOK-  a diary, notebook, ledger                 → a book with pages
     CCTV-  a camera system                           → a recordings screen (videos only)

   A container is an exhibit that something is "Found In" (exhibit table column).
   Its clue code is built from the kind: DEV-LAPTOP-01, BOOK-DIARY-01, CCTV-CAM-01.
   The admin never types it: he can only change the kind in the review page.
   Reserved for later (not built in the game yet): DEV-PHONE, TV-, CAM-.
   ===================================================================== */

export type ContainerKind = "device" | "document" | "book" | "cctv";
export const PREFIX: Record<ContainerKind, string> = { device: "DEV", document: "DOC", book: "BOOK", cctv: "CCTV" };

// what the viewer of each kind can show
export const CONTENT_TYPES: Record<ContainerKind, string[]> = {
  device: ["image", "document", "video", "digital"],
  document: ["image", "document"],
  book: ["image", "document"],
  cctv: ["video"],
};

export interface ContainerOut {
  key: string;                  // the clue code of the container: DEV-LAPTOP-01
  evidence: string;             // the exhibit that IS the container: E-05
  kind: ContainerKind;
  subtype: string;              // LAPTOP, USB, DIARY … (second part of the code)
  confidence: number;
}

// the first word that matches decides; order matters ("notebook computer" is a laptop, not a book)
const KINDS: [RegExp, ContainerKind, string][] = [
  [/\b(laptop|notebook computer|macbook)\b/i, "device", "LAPTOP"],
  [/\b(usb|flash drive|thumb drive|memory stick|pen drive)\b/i, "device", "USB"],
  [/\b(phone|mobile|smartphone|iphone|android)\b/i, "device", "PHONE"],
  [/\b(tablet|ipad)\b/i, "device", "TABLET"],
  [/\b(computer|desktop|pc|hard drive|hdd|ssd|sd card|memory card|server)\b/i, "device", "COMPUTER"],
  [/\b(cctv|dvr|nvr|surveillance|security camera|camera system|recorder)\b/i, "cctv", "CAM"],
  [/\b(diary|journal)\b/i, "book", "DIARY"],
  [/\b(ledger|account book)\b/i, "book", "LEDGER"],
  [/\b(notebook|book|album|planner|agenda)\b/i, "book", "BOOK"],
  [/\b(letter|envelope)\b/i, "document", "LETTER"],
  [/\b(note|sheet|page|document|file folder|folder|receipt|form)\b/i, "document", "NOTE"],
];

export function guessKind(e: { title: string; description: string | null }): { kind: ContainerKind; subtype: string } | null {
  const text = `${e.title} ${e.description ?? ""}`;
  for (const [re, kind, subtype] of KINDS) if (re.test(e.title)) return { kind, subtype };   // the title first
  for (const [re, kind, subtype] of KINDS) if (re.test(text)) return { kind, subtype };
  return null;
}

export function buildContainers(evidence: EvidenceOut[]): { containers: ContainerOut[]; issues: SplitIssue[] } {
  const issues: SplitIssue[] = [];
  const byKey = new Map(evidence.map((e) => [e.key, e]));
  const holders: string[] = [];
  for (const e of evidence) if (e.found_in && !holders.includes(e.found_in)) holders.push(e.found_in);

  const containers: ContainerOut[] = [];
  const count = new Map<string, number>();
  for (const h of holders) {
    const box = byKey.get(h);
    if (!box) continue;                                   // reported by the reference check (unknown exhibit)
    const g = guessKind(box);
    if (!g) {
      issues.push({ level: "error", code: "CONTAINER_KIND_UNKNOWN",
        message: `${h} "${box.title}" has exhibits found in it, but it is not a device, document, book or CCTV system. Choose its kind, or remove "Found In".`,
        location: box.source });
      continue;
    }
    const base = `${PREFIX[g.kind]}-${g.subtype}`;
    const n = (count.get(base) ?? 0) + 1;
    count.set(base, n);
    if (g.subtype === "PHONE")
      issues.push({ level: "warning", code: "CONTAINER_NOT_BUILT", message: `${h} is a phone: the phone viewer is not built in the game yet.`, location: box.source });
    // what is inside is NOT copied here: it is always read from evidence[].found_in (one source of truth)
    containers.push({ key: `${base}-${String(n).padStart(2, "0")}`, evidence: h, kind: g.kind, subtype: g.subtype, confidence: 0.8 });
  }
  return { containers, issues };
}
