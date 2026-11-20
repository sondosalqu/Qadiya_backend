import nodemailer from "nodemailer";
import { env } from "../config/env.js";
import { HttpError } from "../utils/HttpError.js";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

// SMTP_USER / SMTP_PASS بـ.env. بدونهم السيرفر بيشتغل عادي، بس ما بيقدر يبعت إيميلات
const transporter = env.SMTP_USER && env.SMTP_PASS
  ? nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_PORT === 465,
      auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    })
  : null;

const notConfigured = () => new HttpError(503, "Sending email is not set up on the server yet", "MAIL_NOT_CONFIGURED");

export const mailer = {
  /** throws if the server has no email account (the same answer for everybody, so it reveals nothing) */
  assertReady(): void {
    if (!transporter) throw notConfigured();
  },

  async send(message: MailMessage): Promise<void> {
    if (!transporter) throw notConfigured();
    try {
      await transporter.sendMail({ from: `"QADIYA" <${env.SMTP_USER}>`, ...message });
    } catch (err) {
      console.error("❌ Could not send email:", err instanceof Error ? err.message : err);
      throw new HttpError(503, "The email could not be sent, please try again", "MAIL_FAILED");
    }
  },
};
