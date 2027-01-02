import { z } from "zod";

const idString = z
  .string()
  .regex(/^\d+$/, "Must be a numeric id")
  .transform((v) => BigInt(v));

const ratio = z.number().min(0).max(1);
const size = z.number().gt(0).max(1);

export const saveFindingSchema = z.discriminatedUnion("kind", [

  z.object({
    kind: z.literal("device_file"),
    evidence_id: idString,
  }),

  z.object({
    kind: z.literal("object"),
    scene_id: idString,
    x: ratio,
    y: ratio,
    tolerance: ratio.default(0),
  }),

  z.object({
    kind: z.literal("scene_area"),
    scene_id: idString,
    x: ratio,
    y: ratio,
    w: size,
    h: size,
  }),
 
  z.object({
    kind: z.literal("file_area"),
    evidence_id: idString,
    x: ratio,
    y: ratio,
    w: size,
    h: size,
  }),

  // لقطة من فيديو (CCTV): بدون box = اللقطة كلها، مع box = منطقة منها
  z.object({
    kind: z.literal("video_frame"),
    evidence_id: idString,
    time: z.number().min(0).max(86400),
    box: z.object({ x: ratio, y: ratio, w: size, h: size }).optional(),
  }),

  // قراءة نص من منطقة باللقطة (مثلاً لوحة سيارة)
  z.object({
    kind: z.literal("frame_text"),
    evidence_id: idString,
    time: z.number().min(0).max(86400),
    x: ratio,
    y: ratio,
    w: size,
    h: size,
  }),

  // a social post's picture: all of it, or a part of it (box)
  z.object({
    kind: z.literal("post"),
    case_id: idString,
    post_id: idString,
    box: z.object({ x: ratio, y: ratio, w: size, h: size }).optional(),
  }),

  // سطر أو فقرة اختارها اللاعب من ورقة/كتاب: بينحفظ مع النص
  z.object({
    kind: z.literal("text_selection"),
    evidence_id: idString,
    x: ratio,
    y: ratio,
    w: size,
    h: size,
  }),
]);

export type SaveFindingInput = z.infer<typeof saveFindingSchema>;