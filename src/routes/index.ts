import { Router } from "express";
import { authRouter } from "./auth.routes.js";
import { casesRouter } from "./cases.routes.js";
import { adminCasesRouter } from "./admin-cases.routes.js";


export const apiRouter = Router();

apiRouter.use("/auth", authRouter);
apiRouter.use("/cases", casesRouter);
apiRouter.use("/admin/cases", adminCasesRouter);