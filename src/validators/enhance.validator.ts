import { z } from "zod";

const idString = z
  .string()
  .regex(/^\d+$/, "Must be a numeric id")
  .transform((v) => BigInt(v));

const ratio = z.number().min(0).max(1);
const size = z.number().gt(0).max(1);

// نفس الحدود اللي بالـPython بالضبط
const opsSchema = z.object({
  // ── Basic (مجاني) ──
  brightness: z.number().int().min(-100).max(100).default(0),
  contrast: z.number().min(0.5).max(3).default(1),
  grayscale: z.boolean().default(false),
  // ── Advanced (بنقاط) ──
  sharpen: z.number().min(0).max(3).default(0),
  denoise: z.number().int().min(0).max(30).default(0),
  clahe: z.boolean().default(false),
  upscale: z.number().int().min(1).max(4).default(1),
});

export const enhanceSchema = z
  .object({
  source: z.enum(["scene", "file", "frame"]), // صورة المشهد، ملف من جهاز، أو لقطة من فيديو
  id: idString, // scene_id أو evidence_id (للـframe: رقم الفيديو)
  time: z.number().min(0).max(86400).optional(), // للـframe بس: وقت اللقطة بالثواني
  box: z.object({ x: ratio, y: ratio, w: size, h: size }).optional(), // بدون box = الصورة كلها
  ops: opsSchema.prefault({}), // prefault: إذا ما انبعتت، بتتعبى القيم الافتراضية
  })
  .refine((v) => v.source !== "frame" || v.time !== undefined, {
    message: "Send the frame time",
    path: ["time"],
  });

export type EnhanceInput = z.infer<typeof enhanceSchema>;
