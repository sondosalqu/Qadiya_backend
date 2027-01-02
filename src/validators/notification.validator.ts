import { z } from "zod";
import { NOTIFICATION_KINDS } from "../services/notification.service.js";

const numericId = (name: string) =>
  z.string().regex(/^\d{1,18}$/, `${name} must be a number`).transform((v) => BigInt(v));

export const caseParams = z.object({ caseId: numericId("caseId") });

// a notification id is its item: "<kind>:<id>" (never a rule id)
const notificationId = z.string().regex(new RegExp(`^(${NOTIFICATION_KINDS.join("|")}):[0-9]{1,18}$`), "Not a notification id");

// POST /:caseId/notifications/seen — only the ids the player was shown (no "all": what was not shown stays unseen)
export const markSeenBody = z.object({ ids: z.array(notificationId).min(1).max(100) }).strict();
