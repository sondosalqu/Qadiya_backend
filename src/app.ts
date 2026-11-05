import cors from "cors";
import express from "express";
import helmet from "helmet";
import morgan from "morgan";
import { env } from "./config/env.js";
import { prisma } from "./lib/prisma.js";
import { apiRouter } from "./routes/index.js";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler.js";

export function createApp() {
  const app = express();

  app.set("json replacer", (_key: string, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value
  );
  app.use(helmet());
  // بس الـorigins اللي بـCORS_ORIGINS (مفصولة بفاصلة)
  app.use(cors({ origin: env.CORS_ORIGINS.split(",").map((o) => o.trim()) }));
  // القضية المستوردة كاملة (validate / commit) ممكن تكون أكبر من 1mb
  app.use("/api/admin/cases/import", express.json({ limit: "10mb" }));
  app.use(express.json({ limit: "1mb" }));
  app.use(morgan("dev"));

  app.get("/api/health", async (_req, res) => {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ status: "ok", database: "connected", time: new Date().toISOString() });
  });

  app.use("/api", apiRouter);
  app.use(notFoundHandler); 
  app.use(errorHandler);     

  return app;
}