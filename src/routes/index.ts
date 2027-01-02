import { Router } from "express";
import { authRouter } from "./auth.routes.js";

import { casesRouter } from "./cases.routes.js";
import { adminCasesRouter } from "./admin-cases.routes.js";
import { adminPersonsRouter } from "./admin-persons.routes.js";
import { sceneRouter } from "./scene.routes.js";
import { findingRouter } from "./finding.routes.js";
import { enhanceRouter } from "./enhance.routes.js";
import { documentRouter } from "./document.routes.js";

import { videoRouter } from "./video.routes.js";
import { fileRouter } from "./file.routes.js";
import { adminAnalysisRouter } from "./admin-analysis.routes.js";
import { caseInterviewRouter, interviewRouter } from "./interview.routes.js";
import { conclusionRouter } from "./conclusion.routes.js";
import { caseLabRouter } from "./lab.routes.js";

export const apiRouter = Router();

apiRouter.use("/auth", authRouter);
apiRouter.use("/cases/:caseId/interviews", caseInterviewRouter);
apiRouter.use("/cases/:caseId/conclusion", conclusionRouter);
apiRouter.use("/cases/:caseId/lab", caseLabRouter);
apiRouter.use("/cases", casesRouter);
apiRouter.use("/admin/cases", adminCasesRouter);
apiRouter.use("/admin/persons", adminPersonsRouter);
apiRouter.use("/scenes", sceneRouter);
apiRouter.use("/findings", findingRouter);
apiRouter.use("/enhance", enhanceRouter);
apiRouter.use("/documents", documentRouter);

apiRouter.use("/videos", videoRouter);
apiRouter.use("/files", fileRouter);
apiRouter.use("/admin/analysis", adminAnalysisRouter);
apiRouter.use("/interviews", interviewRouter);

