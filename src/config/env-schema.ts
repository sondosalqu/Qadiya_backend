import { z } from "zod";

/* The environment variables and their checks, as a pure function (no process.exit, no console),
   so the rules can be unit tested. config/env.ts applies it once, when the server starts,
   before the app is built and before it listens. */

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  JWT_EXPIRES_IN: z.string().default("1d"),
  CORS_ORIGINS: z.string().default("http://localhost:5173"),
  // وين بتنحفظ صور وفيديوهات القضايا على الديسك (بتنعرض تحت /media)
  UPLOAD_DIR: z.string().default("uploads"),
  // إرسال الإيميلات (أكواد التأكيد ونسيت كلمة السر). Gmail: الإيميل + App Password
  SMTP_HOST: z.string().default("smtp.gmail.com"),
  SMTP_PORT: z.coerce.number().int().positive().default(465),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  // خدمة الـAI (Python) ورابط السيرفر اللي بتنبني منه روابط الملفات (toPublicUrl)
  AI_SERVICE_URL: z.string().url().default("http://localhost:8000"),
  PUBLIC_BASE_URL: z.string().url().default("http://localhost:4000"),
  // مفتاح توقيع روابط الملفات الحساسة (src/utils/signedFiles.ts). إلزامي بالـproduction؛ فاضي بالتطوير = التوقيع مش مفعّل.
  // لازم يكون مفتاح عشوائي طويل ومختلف عن JWT_SECRET:  node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
  FILE_URL_SECRET: z.preprocess((v) => (v === "" ? undefined : v), z.string().optional()),
  GEMINI_API_KEY: z.preprocess((v) => (v === "" ? undefined : v), z.string().optional()),
  GEMINI_MODEL: z.string().default("gemini-3.5-flash-lite"),
  GEMINI_TTS_MODEL: z.string().default("gemini-3.1-flash-tts-preview"),
  GEMINI_TTS_DEFAULT_VOICE: z.string().default("Schedar"),
  // the narrator of the final scene; the people keep their interview voices
  GEMINI_NARRATOR_VOICE: z.string().default("Charon"),
}).superRefine((e, ctx) => {
  const s = e.FILE_URL_SECRET;
  const bad = (message: string) => ctx.addIssue({ code: "custom", path: ["FILE_URL_SECRET"], message });
  if (s === undefined) {
    // production fails closed: without the key, hidden (Part B) and players' files would be served by their link alone
    if (e.NODE_ENV === "production")
      bad("FILE_URL_SECRET is required in production: without it, protected files (Part B, devices, players' crops) are not guarded");
    return;
  }
  // the messages never contain the value
  if (s.length < 32) bad("FILE_URL_SECRET must be at least 32 characters");
  if (s === e.JWT_SECRET) bad("FILE_URL_SECRET must not be the same as JWT_SECRET");
  if (new Set(s).size < 12) bad("FILE_URL_SECRET is too simple: use a random value");
  if (/change|secret|example|placeholder|your|default|password|qadiya/i.test(s)) bad("FILE_URL_SECRET looks like a placeholder: use a random value");
});

export type Env = z.infer<typeof EnvSchema>;

export type EnvCheck =
  | { ok: true; env: Env; warnings: string[] }
  | { ok: false; errors: string[] };

/** Checks raw environment variables. Errors and warnings name the variable, never its value. */
export function checkEnv(raw: Record<string, string | undefined>): EnvCheck {
  const parsed = EnvSchema.safeParse(raw);
  if (!parsed.success)
    return { ok: false, errors: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };
  const warnings: string[] = [];
  if (!parsed.data.FILE_URL_SECRET)
    warnings.push("FILE_URL_SECRET is not set: signed file links are OFF, so protected files (Part B, devices, players' crops) are not guarded. Allowed only outside production.");
  return { ok: true, env: parsed.data, warnings };
}
