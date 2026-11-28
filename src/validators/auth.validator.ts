import { z } from "zod";

const email = z.string().trim().toLowerCase().email("Invalid email");
const password = z.string().min(8, "Password must be at least 8 characters").max(100);
const code = z.string().trim().regex(/^\d{6}$/, "The code is 6 digits");

export const loginSchema = z.object({
  login: z.string().trim().min(1, "Email or username is required"),
  password: z.string().min(1, "Password is required"),
  rememberMe: z.boolean().optional(),
});
export const registerSchema = z.object({
  full_name: z.string().trim().min(2, "Name is too short").max(120),
  username: z
    .string()
    .trim()
    .min(3, "Username must be at least 3 characters")
    .max(50)
    .regex(/^[a-zA-Z0-9_.]+$/, "Only letters, numbers, _ and ."),
  email,
  password,
});
export const emailSchema = z.object({ email });
export const verifyEmailSchema = z.object({ email, code, rememberMe: z.boolean().optional() });
export const resetPasswordSchema = z.object({ email, code, new_password: password });

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type EmailInput = z.infer<typeof emailSchema>;
export type VerifyEmailInput = z.infer<typeof verifyEmailSchema>;
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
