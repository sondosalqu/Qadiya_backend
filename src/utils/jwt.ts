import jwt from "jsonwebtoken";
import { env } from "../config/env.js";

export interface TokenPayload {
  sub: string;                      // user_id
  role: "investigator" | "admin";
}

// إنشاء الـtoken (بالـLogin). expiresIn اختياري، غير هيك بياخد JWT_EXPIRES_IN
export function signToken(payload: TokenPayload, expiresIn: string = env.JWT_EXPIRES_IN): string {
  return jwt.sign(payload, env.JWT_SECRET, {
    expiresIn: expiresIn as jwt.SignOptions["expiresIn"],
  });
}

// فحص الـtoken (بالـmiddleware): بيرمي error إذا الـtoken غلط أو منتهي
export function verifyToken(token: string): TokenPayload {
  return jwt.verify(token, env.JWT_SECRET) as TokenPayload;
}