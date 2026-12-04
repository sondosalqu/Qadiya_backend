import "dotenv/config";
import { z } from "zod";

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
  // مفتاح توقيع روابط الملفات الحساسة (src/utils/signedFiles.ts). فاضي = التوقيع مش مفعّل.
  // لازم يكون مفتاح عشوائي طويل ومختلف عن JWT_SECRET:  node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
  FILE_URL_SECRET: z.preprocess((v) => (v === "" ? undefined : v), z.string().optional()),
  GEMINI_API_KEY: z.preprocess((v) => (v === "" ? undefined : v), z.string().optional()),
  GEMINI_MODEL: z.string().default("gemini-3.5-flash-lite"),
  GEMINI_TTS_MODEL: z.string().default("gemini-3.1-flash-tts-preview"),
  GEMINI_TTS_DEFAULT_VOICE: z.string().default("Schedar"),
}).superRefine((e, ctx) => {
  const s = e.FILE_URL_SECRET;
  if (s === undefined) return;
  const bad = (message: string) => ctx.addIssue({ code: "custom", path: ["FILE_URL_SECRET"], message });
  if (s.length < 32) bad("FILE_URL_SECRET must be at least 32 characters");
  if (s === e.JWT_SECRET) bad("FILE_URL_SECRET must not be the same as JWT_SECRET");
  if (new Set(s).size < 12) bad("FILE_URL_SECRET is too simple: use a random value");
  if (/change|secret|example|placeholder|your|default|password|qadiya/i.test(s)) bad("FILE_URL_SECRET looks like a placeholder: use a random value");
});

const parsed = EnvSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("❌ Invalid environment variables:");
  for (const issue of parsed.error.issues) {
    console.error(`   - ${issue.path.join(".")}: ${issue.message}`);
  }
  process.exit(1);
}

export const env = parsed.data;