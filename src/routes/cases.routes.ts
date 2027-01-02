import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import * as casesController from "../controllers/cases.controller.js";
import * as caseFileController from "../controllers/case-file.controller.js";
import * as notebookController from "../controllers/notebook.controller.js";
import * as timelineController from "../controllers/timeline.controller.js";
import * as boardController from "../controllers/board.controller.js";
import * as pointsController from "../controllers/points.controller.js";
import * as notificationController from "../controllers/notification.controller.js";

export const casesRouter = Router();

casesRouter.get("/", requireAuth, casesController.listMyCases);

casesRouter.post("/:caseId/open", requireAuth, casesController.openCase);

// the case file a player reads (hidden items only after they are unlocked for this player)
casesRouter.get("/:caseId/file", requireAuth, caseFileController.getCaseFile);
casesRouter.get("/:caseId/people", requireAuth, caseFileController.listPeople);
casesRouter.get("/:caseId/people/:personId", requireAuth, caseFileController.getPerson);
casesRouter.get("/:caseId/statements", requireAuth, caseFileController.listStatements);
casesRouter.get("/:caseId/social", requireAuth, caseFileController.listSocialPosts);
// Evidence page (read only): visible police materials outside devices + the player's own findings
casesRouter.get("/:caseId/evidence", requireAuth, caseFileController.listEvidence);

// the player's Notebook (always his own progress, from the token)
casesRouter.get("/:caseId/notes", requireAuth, notebookController.listNotes);
casesRouter.post("/:caseId/notes", requireAuth, notebookController.createNote);
casesRouter.patch("/:caseId/notes/:noteId", requireAuth, notebookController.updateNote);
casesRouter.put("/:caseId/notes/:noteId/pin", requireAuth, notebookController.setPinned);
casesRouter.delete("/:caseId/notes/:noteId", requireAuth, notebookController.deleteNote);
casesRouter.post("/:caseId/notes/:noteId/attachments", requireAuth, notebookController.addAttachment);
casesRouter.delete("/:caseId/notes/:noteId/attachments/:attachmentId", requireAuth, notebookController.removeAttachment);

// the player's Investigation Timeline (always his own progress, from the token)
casesRouter.get("/:caseId/timeline", requireAuth, timelineController.getTimeline);
casesRouter.post("/:caseId/timeline", requireAuth, timelineController.createEvent);
casesRouter.post("/:caseId/timeline/conflicts", requireAuth, timelineController.createConflict);
casesRouter.delete("/:caseId/timeline/conflicts/:conflictId", requireAuth, timelineController.deleteConflict);
casesRouter.patch("/:caseId/timeline/:eventId", requireAuth, timelineController.updateEvent);
casesRouter.delete("/:caseId/timeline/:eventId", requireAuth, timelineController.deleteEvent);

// the player's Investigation Board (always his own progress, from the token)
casesRouter.get("/:caseId/board", requireAuth, boardController.getBoard);
casesRouter.post("/:caseId/board/nodes", requireAuth, boardController.addNode);
casesRouter.patch("/:caseId/board/nodes/:nodeId", requireAuth, boardController.moveNode);
casesRouter.delete("/:caseId/board/nodes/:nodeId", requireAuth, boardController.removeNode);
casesRouter.post("/:caseId/board/connections", requireAuth, boardController.addConnection);
casesRouter.delete("/:caseId/board/connections/:connectionId", requireAuth, boardController.removeConnection);

// the player's Investigation Points: balance, costs, last entries of the ledger
casesRouter.get("/:caseId/points", requireAuth, pointsController.getPoints);

// Unlock notifications (Step 3.8): only this player's, only for items already visible to him
casesRouter.get("/:caseId/notifications", requireAuth, notificationController.listNotifications);
casesRouter.post("/:caseId/notifications/seen", requireAuth, notificationController.markSeen);
