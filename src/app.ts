import cors from "cors";
import express from "express";
import helmet from "helmet";
import morgan from "morgan";
import { env } from "./config/env.js";
import { prisma } from "./lib/prisma.js";
import { uploadDir } from "./services/storage.service.js";
import { apiRouter } from "./routes/index.js";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js";
import { protectedFiles } from "./middleware/protectedFiles.js";

export interface AppOptions {
  /** Guard /media and /uploads: sensitive files only with a signed link (middleware/protectedFiles.ts).
      Off by default until every place that sends file links signs them (docs/TODO.md). */
  protectFiles?: boolean;
}

export function createApp(options: AppOptions = {}) {
  const app = express();
  // a signed file must not be kept 7 days by a shared cache (protectedFiles sets res.locals.signedFile)
  const noStoreIfSigned = (res: express.Response) => {
    if (res.locals.signedFile) res.setHeader("Cache-Control", "private, no-store");
  };

  app.set("json replacer", (_key: string, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value
  );
  app.use(helmet());

  // صور وفيديوهات القضايا. الأسامي UUID، فالرابط ما بيكشف شو بالملف.
  // cross-origin: عشان الويب (3000) والموبايل يقدروا يعرضوها من السيرفر (4000)
  app.use(
    "/media",
    (_req, res, next) => { res.setHeader("Cross-Origin-Resource-Policy", "cross-origin"); next(); },
    ...(options.protectFiles ? [protectedFiles(uploadDir)] : []),
    express.static(uploadDir, { index: false, dotfiles: "deny", maxAge: "7d", setHeaders: noStoreIfSigned }),     // ملف مش موجود → 404 العادي
  );
  // بس الـorigins اللي بـCORS_ORIGINS (مفصولة بفاصلة).
  // وقت التطوير كمان أي عنوان على الشبكة المحلية، لأنه IP الجهاز بيتغيّر (مش بالـproduction)
  const origins = env.CORS_ORIGINS.split(",").map((o) => o.trim());
  const localNetwork = /^https?:\/\/(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?::\d+)?$/;
  app.use(cors({
    origin: (origin, done) =>
      done(null, !origin || origins.includes(origin) || (env.NODE_ENV !== "production" && localNetwork.test(origin))),
  }));
  // القضية المستوردة كاملة (validate / commit) ممكن تكون أكبر من 1mb
  app.use("/api/admin/cases/import", express.json({ limit: "10mb" }));
  app.use(express.json({ limit: "1mb" }));
  app.use(morgan("dev"));

  app.get("/api/health", async (_req, res) => {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: "ok", database: "connected", time: new Date().toISOString() });
  });

  // ملفات ميار (findings، enhance، seeds) بمفاتيح تحت /uploads. و /media تبعي. الاثنين لحد ما نوحّد (المرحلة 5)
  app.use(
    "/uploads",
    ...(options.protectFiles ? [protectedFiles("uploads")] : []),
    express.static("uploads", {
      setHeaders: (res) => {
        res.set("Cross-Origin-Resource-Policy", "cross-origin");
        noStoreIfSigned(res);
      },
    }),
  );

  app.use("/api", apiRouter);
  app.use(notFoundHandler); 
  app.use(errorHandler);     

  return app;
}