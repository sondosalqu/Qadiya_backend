import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import { createApp } from "../../src/app.js";
import { prisma } from "../../src/lib/prisma.js";
import { mailer, type MailMessage } from "../../src/services/mail.service.js";
import { codeLimiter } from "../../src/middleware/rateLimit.js";
import { HttpError } from "../../src/utils/HttpError.js";

/* Accounts with real emails, against the real database, with the sending replaced:
   nothing leaves by email here. Every account this file makes is deleted at the end. */

const app = createApp();
const RUN = Math.random().toString(36).slice(2, 8);
const T = { timeout: 60_000 };
const PASSWORD = "first-password-1";

let sent: MailMessage[] = [];
const send = vi.spyOn(mailer, "send");
const ready = vi.spyOn(mailer, "assertReady");

let n = 0;
const newAccount = () => {
  n++;
  return { full_name: "Auth Test", username: `auth_${RUN}_${n}`, email: `auth_${RUN}_${n}@test.local`, password: PASSWORD };
};
const post = (path: string, body: object) => request(app).post(`/api/auth/${path}`).send(body);
const codeIn = (m: MailMessage) => /\b(\d{6})\b/.exec(m.text)![1];
const lastTo = (email: string) => [...sent].reverse().find((m) => m.to === email)!;

// the sending wait would block asking again for a code: move the last code back in time
const pastResendWait = (email: string) => prisma.email_codes.updateMany({
  where: { users: { email } }, data: { created_at: new Date(Date.now() - 120_000) },
});

async function registered() {
  const a = newAccount();
  expect((await post("register", a)).status).toBe(201);
  return { ...a, code: codeIn(lastTo(a.email)) };
}
async function confirmed() {
  const a = await registered();
  expect((await post("verify-email", { email: a.email, code: a.code })).status).toBe(200);
  await pastResendWait(a.email);
  return a;
}

beforeAll(() => {
  send.mockImplementation(async (m) => { sent.push(m); });
  ready.mockImplementation(() => {});
});
beforeEach(() => {
  sent = [];
});
afterAll(async () => {
  send.mockRestore();
  ready.mockRestore();
  await prisma.users.deleteMany({ where: { username: { startsWith: `auth_${RUN}_` } } });
}, 60_000);

describe("register and confirm the email", () => {
  it("register gives no session: it sends a code, and only a hash of it is stored", T, async () => {
    const a = newAccount();
    const r = await post("register", a);
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ needsVerification: true, email: a.email });
    expect(r.body.token).toBeUndefined();

    const code = codeIn(lastTo(a.email));
    const row = await prisma.email_codes.findFirstOrThrow({ where: { users: { email: a.email } } });
    expect(row.code_hash).not.toContain(code);
    expect(row.purpose).toBe("verify_email");
    expect(row.expires_at.getTime()).toBeGreaterThan(Date.now());
  });

  it("cannot sign in before confirming, and is told which email to confirm", T, async () => {
    const a = await registered();
    const r = await post("login", { login: a.username, password: PASSWORD });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe("EMAIL_NOT_VERIFIED");
    expect(r.body.email).toBe(a.email);
  });

  it("a wrong password does not reveal that the account is unconfirmed", T, async () => {
    const a = await registered();
    const r = await post("login", { login: a.email, password: "not-the-password" });
    expect(r.status).toBe(401);
    expect(r.body.email).toBeUndefined();
  });

  it("the right code signs in, then the password works, and the code cannot be used again", T, async () => {
    const a = await registered();
    const r = await post("verify-email", { email: a.email, code: a.code });
    expect(r.status).toBe(200);
    expect(r.body.token).toEqual(expect.any(String));
    expect(r.body.user.username).toBe(a.username);
    expect((await post("login", { login: a.email, password: PASSWORD })).status).toBe(200);
    expect((await post("verify-email", { email: a.email, code: a.code })).status).toBe(400);
  });

  it("after 5 wrong tries even the right code is refused", T, async () => {
    const a = await registered();
    const wrong = a.code === "111111" ? "222222" : "111111";
    for (let i = 0; i < 5; i++) expect((await post("verify-email", { email: a.email, code: wrong })).status).toBe(400);
    const r = await post("verify-email", { email: a.email, code: a.code });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("INVALID_CODE");
  });

  it("an expired code is refused", T, async () => {
    const a = await registered();
    await prisma.email_codes.updateMany({ where: { users: { email: a.email } }, data: { expires_at: new Date(Date.now() - 1000) } });
    expect((await post("verify-email", { email: a.email, code: a.code })).status).toBe(400);
  });

  it("a new code replaces the old one", T, async () => {
    const a = await registered();
    await pastResendWait(a.email);
    expect((await post("resend-code", { email: a.email })).status).toBe(200);
    await vi.waitFor(() => expect(sent.filter((m) => m.to === a.email)).toHaveLength(2));
    const fresh = codeIn(lastTo(a.email));
    if (fresh !== a.code) expect((await post("verify-email", { email: a.email, code: a.code })).status).toBe(400);
    expect((await post("verify-email", { email: a.email, code: fresh })).status).toBe(200);
  });

  it("asking again within a minute does not send another email", T, async () => {
    const a = await registered();
    await post("resend-code", { email: a.email });
    await new Promise((r) => setTimeout(r, 500));
    expect(sent.filter((m) => m.to === a.email)).toHaveLength(1);
  });

  it("a confirmed email or a taken username is refused; an unconfirmed email can register again", T, async () => {
    const taken = await confirmed();
    expect((await post("register", { ...newAccount(), email: taken.email })).status).toBe(409);
    expect((await post("register", { ...newAccount(), username: taken.username })).status).toBe(409);

    const first = await registered();
    await pastResendWait(first.email);
    const again = { ...newAccount(), email: first.email, password: "second-password-2" };
    expect((await post("register", again)).status).toBe(201);
    expect(await prisma.users.count({ where: { email: first.email } })).toBe(1);
    const r = await post("verify-email", { email: first.email, code: codeIn(lastTo(first.email)) });
    expect(r.status).toBe(200);
    expect((await post("login", { login: first.email, password: "second-password-2" })).status).toBe(200);
  });

  it("if the email cannot be sent, register says so and the same details can try again", T, async () => {
    const a = newAccount();
    send.mockImplementationOnce(async () => { throw new HttpError(503, "down", "MAIL_FAILED"); });
    expect((await post("register", a)).status).toBe(503);
    expect((await post("register", a)).status).toBe(201);
    expect(lastTo(a.email)).toBeDefined();
  });

  it("signing in before confirming says so if the code cannot be sent, instead of claiming it was", T, async () => {
    const a = await registered();
    await pastResendWait(a.email);
    send.mockImplementationOnce(async () => { throw new HttpError(503, "down", "MAIL_FAILED"); });
    const r = await post("login", { login: a.email, password: PASSWORD });
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe("MAIL_FAILED");
  });

  it("a server with no email account says so for forgot password and new code, for any email", T, async () => {
    ready.mockImplementationOnce(() => { throw new HttpError(503, "not set up", "MAIL_NOT_CONFIGURED"); });
    expect((await post("forgot-password", { email: `nobody_${RUN}@test.local` })).status).toBe(503);
    ready.mockImplementationOnce(() => { throw new HttpError(503, "not set up", "MAIL_NOT_CONFIGURED"); });
    expect((await post("resend-code", { email: `nobody_${RUN}@test.local` })).status).toBe(503);
  });
});

describe("forgot password", () => {
  const ask = async (email: string) => {
    const r = await post("forgot-password", { email });
    expect(r.status).toBe(200);
    return r.body;
  };

  // the reset email, not the confirmation email the same account got before
  const resetCode = async (email: string) => {
    const mail = await vi.waitFor(() => {
      const found = sent.find((m) => m.to === email && /Reset/.test(m.subject));
      expect(found).toBeDefined();
      return found!;
    });
    return codeIn(mail);
  };

  it("answers the same whether the email has an account or not, and only a real account gets a code", T, async () => {
    const a = await confirmed();
    const stranger = `nobody_${RUN}@test.local`;
    expect(await ask(a.email)).toEqual(await ask(stranger));
    await resetCode(a.email);
    expect(lastTo(stranger)).toBeUndefined();
  });

  it("the code changes the password: the old one stops working, the new one works, the code cannot be reused", T, async () => {
    const a = await confirmed();
    await ask(a.email);
    const code = await resetCode(a.email);

    const wrong = code === "111111" ? "222222" : "111111";
    expect((await post("reset-password", { email: a.email, code: wrong, new_password: "new-password-22" })).status).toBe(400);
    expect((await post("reset-password", { email: a.email, code, new_password: "short" })).status).toBe(422);

    expect((await post("reset-password", { email: a.email, code, new_password: "new-password-22" })).status).toBe(200);
    expect((await post("login", { login: a.email, password: PASSWORD })).status).toBe(401);
    expect((await post("login", { login: a.email, password: "new-password-22" })).status).toBe(200);
    expect((await post("reset-password", { email: a.email, code, new_password: "third-password-3" })).status).toBe(400);
  });

  it("a code for confirming the email cannot reset a password", T, async () => {
    const a = await registered();
    expect((await post("reset-password", { email: a.email, code: a.code, new_password: "new-password-22" })).status).toBe(400);
  });

  it("an unknown email gets the same error as a wrong code", T, async () => {
    const r = await post("reset-password", { email: `nobody_${RUN}@test.local`, code: "123456", new_password: "new-password-22" });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("INVALID_CODE");
  });

  it("resetting also confirms an unconfirmed email, because the code reached it", T, async () => {
    const a = await registered();
    await ask(a.email);
    const code = await resetCode(a.email);
    expect((await post("reset-password", { email: a.email, code, new_password: "new-password-22" })).status).toBe(200);
    expect((await post("login", { login: a.email, password: "new-password-22" })).status).toBe(200);
  });
});

describe("limits", () => {
  it("too many requests from one address → 429 with a clear message", T, async () => {
    const small = express();
    small.use(codeLimiter(2, false));
    small.post("/", (_req, res) => { res.json({ ok: true }); });
    expect((await request(small).post("/")).status).toBe(200);
    expect((await request(small).post("/")).status).toBe(200);
    const r = await request(small).post("/");
    expect(r.status).toBe(429);
    expect(r.body.error.code).toBe("TOO_MANY_REQUESTS");
  });
});
