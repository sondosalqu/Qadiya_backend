import { prisma } from "../lib/prisma.js";

/** The account as it is now, or null when it was disabled or deleted. Read on every request, never kept:
    a token lives up to 30 days, so the token alone does not prove that the account may still enter. */
export async function activeAccount(userId: bigint): Promise<{ role: string } | null> {
  const user = await prisma.users.findUnique({ where: { user_id: userId }, select: { role: true, is_active: true } });
  return user?.is_active ? { role: user.role } : null;
}
