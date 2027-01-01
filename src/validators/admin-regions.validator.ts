import { z } from "zod";

const id = (label: string) =>
  z
    .string()
    .regex(/^\d+$/, `${label} must be a number`)
    .transform((v) => BigInt(v));

export const caseParamsSchema = z.object({ caseId: id("Case id") });
export const sceneParamsSchema = z.object({ sceneId: id("Scene id") });
export const evidenceParamsSchema = z.object({ evidenceId: id("Evidence id") });
export const postParamsSchema = z.object({ postId: id("Post id") });

const coord = z.number().min(0).max(1).transform((v) => Math.round(v * 1e5) / 1e5);

const regionSchema = z
  .object({
    region_id: id("Region id").nullish(),
    region_type: z.enum(["area", "object", "text"]),
    x: coord,
    y: coord,
    w: coord.refine((v) => v > 0, "Width must be more than 0"),
    h: coord.refine((v) => v > 0, "Height must be more than 0"),
    title: z.string().trim().max(200).default(""),
    description: z.string().trim().max(2000).default(""),
    revealed_text: z.string().max(500).default(""),
    clue_id: id("Clue id").nullish().transform((v) => v ?? null),
    min_overlap: z.number().min(0.05).max(0.95).default(0.3),
  })
  .refine((r) => r.x + r.w <= 1.00001 && r.y + r.h <= 1.00001, "A region goes outside the image")
  .transform((r) => ({ ...r, w: Math.min(r.w, 1 - r.x), h: Math.min(r.h, 1 - r.y) }));

export const saveRegionsSchema = z.object({
  regions: z.array(regionSchema).max(200),
});

export type RegionInput = z.infer<typeof regionSchema>;
