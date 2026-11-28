import type { Request, Response } from "express";
import {
  emailSchema, loginSchema, registerSchema, resetPasswordSchema, verifyEmailSchema,
} from "../validators/auth.validator.js";
import * as authService from "../services/auth.service.js";

export async function register(req: Request, res: Response) {
  const data = registerSchema.parse(req.body ?? {});
  const result = await authService.register(data);
  res.status(201).json(result);
}

export async function login(req: Request, res: Response) {
  const data = loginSchema.parse(req.body ?? {});
  const result = await authService.login(data);
  res.status(200).json(result);
}

export async function verifyEmail(req: Request, res: Response) {
  const data = verifyEmailSchema.parse(req.body ?? {});
  res.status(200).json(await authService.verifyEmail(data));
}

export async function resendCode(req: Request, res: Response) {
  const data = emailSchema.parse(req.body ?? {});
  res.status(200).json(await authService.resendCode(data));
}

export async function forgotPassword(req: Request, res: Response) {
  const data = emailSchema.parse(req.body ?? {});
  res.status(200).json(await authService.forgotPassword(data));
}

export async function resetPassword(req: Request, res: Response) {
  const data = resetPasswordSchema.parse(req.body ?? {});
  res.status(200).json(await authService.resetPassword(data));
}

export async function me(_req: Request, res: Response) {
  const user = await authService.getMe(res.locals.user.id);
  res.status(200).json(user);
}

export async function logout(_req: Request, res: Response) {
  // الـtoken بيمسحه الفرونت. السيرفر بس بيأكد.
  res.status(200).json({ message: "Logged out" });
}