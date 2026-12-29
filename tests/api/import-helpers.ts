import request from "supertest";
import type { Express } from "express";

/* What the Import Review does when the admin has read and confirmed every change: validate, confirm what the
   server lists, commit. `original` is the signed original of the preview (or signOriginal, without a request). */
export async function commitConfirmed(app: Express, token: string, original: unknown, extraction: unknown) {
  const send = (what: string, body: object) => request(app).post(`/api/admin/cases/import/${what}`).set({ Authorization: `Bearer ${token}` }).send(body);
  const review = await send("validate", { original, extraction });
  return send("commit", { original, extraction, approvals: approveAll(review.body) });
}
export const approveAll = (review: { fingerprint?: string | null; changes?: { id: string; approval: boolean }[] | null }) =>
  ({ fingerprint: review.fingerprint ?? "", items: (review.changes ?? []).filter((c) => c.approval).map((c) => c.id) });
