import { randomInt } from "node:crypto";
import bcrypt from "bcryptjs";
import { prisma } from "../lib/prisma.js";
import { HttpError } from "../utils/HttpError.js";
import { mailer } from "./mail.service.js";

/* =====================================================================
   أكواد الإيميل: 6 أرقام، بتنحفظ مشفّرة، بتنتهي بعد 10 دقايق،
   5 محاولات بالكثير، والكود الجديد بيلغي اللي قبله.
   ===================================================================== */

export type CodePurpose = "verify_email" | "reset_password";

const CODE_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const RESEND_SECONDS = 60;

const WORDING: Record<CodePurpose, { subject: string; intro: string }> = {
  verify_email: { subject: "Confirm your QADIYA email", intro: "Use this code to confirm your email address:" },
  reset_password: { subject: "Reset your QADIYA password", intro: "Use this code to choose a new password:" },
};

// نفس الوقت تقريباً سواء الإيميل موجود أو لأ، عشان ما ينعرف مين عنده حساب
const NO_USER_HASH = bcrypt.hashSync("000000", 10);

export const invalidCode = () => new HttpError(400, "The code is wrong or has expired. Request a new one.", "INVALID_CODE");

/** Creates a new code and emails it. Inside the resend wait it does nothing, because a code was just sent. */
export async function sendCode(user: { user_id: bigint; email: string }, purpose: CodePurpose): Promise<void> {
  const last = await prisma.email_codes.findFirst({
    where: { user_id: user.user_id, purpose },
    orderBy: { created_at: "desc" },
    select: { code_id: true, created_at: true },
  });
  if (last && Date.now() - last.created_at.getTime() < RESEND_SECONDS * 1000) return;

  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const now = new Date();
  const created = await prisma.$transaction(async (tx) => {
    await tx.email_codes.updateMany({ where: { user_id: user.user_id, purpose, used_at: null }, data: { used_at: now } });
    return tx.email_codes.create({
      data: {
        user_id: user.user_id, purpose, code_hash: await bcrypt.hash(code, 10),
        expires_at: new Date(now.getTime() + CODE_MINUTES * 60_000),
      },
      select: { code_id: true },
    });
  });

  const { subject, intro } = WORDING[purpose];
  try {
    await mailer.send({
      to: user.email,
      subject,
      text: `${intro}\n\n${code}\n\nIt expires in ${CODE_MINUTES} minutes. If this wasn't you, you can ignore this email.`,
    });
  } catch (err) {
    // the email did not leave: remove the code, so asking again does not hit the resend wait
    await prisma.email_codes.delete({ where: { code_id: created.code_id } });
    throw err;
  }
}

/** Checks the code and uses it up. Throws the same error for every failure. */
export async function consumeCode(userId: bigint | null, purpose: CodePurpose, code: string): Promise<void> {
  const row = userId === null ? null : await prisma.email_codes.findFirst({
    where: { user_id: userId, purpose, used_at: null, expires_at: { gt: new Date() }, attempts: { lt: MAX_ATTEMPTS } },
    orderBy: { created_at: "desc" },
    select: { code_id: true, code_hash: true },
  });
  if (!row) {
    await bcrypt.compare(code, NO_USER_HASH);
    throw invalidCode();
  }

  // counted before comparing, so parallel requests cannot get more tries
  const counted = await prisma.email_codes.updateMany({
    where: { code_id: row.code_id, attempts: { lt: MAX_ATTEMPTS } },
    data: { attempts: { increment: 1 } },
  });
  if (!counted.count || !(await bcrypt.compare(code, row.code_hash))) throw invalidCode();

  const used = await prisma.email_codes.updateMany({ where: { code_id: row.code_id, used_at: null }, data: { used_at: new Date() } });
  if (!used.count) throw invalidCode();
}
