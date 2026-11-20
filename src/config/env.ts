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