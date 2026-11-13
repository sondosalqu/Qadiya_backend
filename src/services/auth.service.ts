import bcrypt from "bcryptjs";
import { prisma } from "../lib/prisma.js";
import { signToken } from "../utils/jwt.js";
import { HttpError } from "../utils/HttpError.js";
import { consumeCode, sendCode } from "./email-code.service.js";
import { mailer } from "./mail.service.js";
import type {
  EmailInput, LoginInput, RegisterInput, ResetPasswordInput, VerifyEmailInput,
} from "../validators/auth.validator.js";

// مدة الـtoken لما المستخدم يختار Remember Me
const REMEMBER_ME_EXPIRES_IN = "30d";

// الرد المشترك للـLogin والـSign up
function buildAuthResponse(
  user: { user_id: bigint; full_name: string; username: string; email: string; role: string },
  expiresIn?: string,
) {
  const token = signToken(
    { sub: user.user_id.toString(), role: user.role as "investigator" | "admin" },
    expiresIn,
  );
  return {
    token,
    user: {
      user_id: user.user_id.toString(),
      full_name: user.full_name,
      username: user.username,
      email: user.email,
      role: user.role,
    },
  };
}

// الشغل اللي بيبعت إيميل بدون ما الرد يستناه: نفس الرد ونفس الوقت، سواء الإيميل إله حساب أو لأ
function inBackground(work: Promise<unknown>) {
  work.catch((err) => console.error("❌ Could not send the email code:", err instanceof Error ? err.message : err));
}

export async function register(data: RegisterInput) {
  // 1. الإيميل أو الـusername مستخدمين؟
  const others = await prisma.users.findMany({
    where: { OR: [{ email: data.email }, { username: data.username }] },
    select: { user_id: true, email: true, email_verified_at: true },
  });
  // حساب ما تأكد إيميله ما بيحجز الإيميل: التسجيل من جديد بيحل محله
  const unconfirmed = others.find((u) => u.email === data.email && !u.email_verified_at);
  if (others.some((u) => u !== unconfirmed)) {
    throw new HttpError(409, "Email or username is already taken", "ACCOUNT_EXISTS");
  }

  // 2. شفّر الباسورد واعمل الحساب (دايماً investigator). ما بيقدر يدخل قبل ما يأكد إيميله
  const details = {
    full_name: data.full_name,
    username: data.username,
    password_hash: await bcrypt.hash(data.password, 10),
  };
  let user: { user_id: bigint; email: string };
  try {
    user = unconfirmed
      ? await prisma.users.update({ where: { user_id: unconfirmed.user_id }, data: details })
      : await prisma.users.create({ data: { ...details, email: data.email, role: "investigator" } });
  } catch (err) {
    if ((err as { code?: string }).code === "P2002") throw new HttpError(409, "Email or username is already taken", "ACCOUNT_EXISTS");
    throw err;
  }

  // 3. ابعتله كود التأكيد
  await sendCode(user, "verify_email");
  return { needsVerification: true, email: user.email };
}

export async function verifyEmail({ email, code, rememberMe }: VerifyEmailInput) {
  const user = await prisma.users.findUnique({ where: { email } });
  const waiting = user && user.is_active && !user.email_verified_at ? user : null;
  await consumeCode(waiting?.user_id ?? null, "verify_email", code);

  const now = new Date();
  await prisma.users.update({ where: { user_id: waiting!.user_id }, data: { email_verified_at: now, last_login_at: now } });
  return buildAuthResponse(waiting!, rememberMe ? REMEMBER_ME_EXPIRES_IN : undefined);
}

export async function resendCode({ email }: EmailInput) {
  mailer.assertReady();
  const user = await prisma.users.findUnique({ where: { email } });
  if (user?.is_active && !user.email_verified_at) inBackground(sendCode(user, "verify_email"));
  return { message: "If this email is waiting for confirmation, a new code was sent." };
}

export async function forgotPassword({ email }: EmailInput) {
  mailer.assertReady();
  const user = await prisma.users.findUnique({ where: { email } });
  if (user?.is_active) inBackground(sendCode(user, "reset_password"));
  return { message: "If this email has an account, a code was sent to it." };
}

export async function resetPassword({ email, code, new_password }: ResetPasswordInput) {
  const user = await prisma.users.findUnique({ where: { email } });
  const account = user?.is_active ? user : null;
  await consumeCode(account?.user_id ?? null, "reset_password", code);

  await prisma.users.update({
    where: { user_id: account!.user_id },
    data: {
      password_hash: await bcrypt.hash(new_password, 10),
      // الكود وصل لهالإيميل، فهو مؤكد
      email_verified_at: account!.email_verified_at ?? new Date(),
    },
  });
  return { message: "Your password was changed. You can sign in now." };
}

export async function login({ login, password, rememberMe }: LoginInput) {
  const user = await prisma.users.findFirst({
    where: { OR: [{ email: login.toLowerCase() }, { username: login }] },
  });

  const ok = user && user.is_active && (await bcrypt.compare(password, user.password_hash));
  if (!ok) {
    throw new HttpError(401, "Wrong email/username or password", "INVALID_CREDENTIALS");
  }

  // الباسورد صح، بس الإيميل لسا مش مؤكد: كود جديد، والواجهة بتروح لشاشة الكود
  if (!user.email_verified_at) {
    await sendCode(user, "verify_email");            // الباسورد صح، فبنستنى ونحكي إذا الإيميل ما انبعت
    throw new HttpError(403, "Confirm your email first. We sent you a code.", "EMAIL_NOT_VERIFIED", { email: user.email });
  }

  await prisma.users.update({
    where: { user_id: user.user_id },
    data: { last_login_at: new Date() },
  });

  // Remember Me → 30 يوم، غير هيك JWT_EXPIRES_IN (يوم واحد)
  return buildAuthResponse(user, rememberMe ? REMEMBER_ME_EXPIRES_IN : undefined);
}

export async function getMe(userId: bigint) {
  const user = await prisma.users.findUnique({
    where: { user_id: userId },
    select: { user_id: true, full_name: true, username: true, email: true, role: true },
  });
  if (!user) throw new HttpError(404, "User not found", "NOT_FOUND");
  return { ...user, user_id: user.user_id.toString() };
}