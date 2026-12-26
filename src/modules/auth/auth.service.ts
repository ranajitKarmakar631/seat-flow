import { createHash, randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import bcrypt from "bcryptjs";
import { logger } from "../../config/logger.js";
import { prisma } from "../../db/prisma.js";
import { redis } from "../../redis/client.js";
import { REDIS_KEYS } from "../../redis/keys.js";
import { MailService } from "../mail/mail.service.js";
import {
  badRequest,
  conflict,
  notFound,
  unauthorized,
} from "../../shared/errors.js";
import type {
  AuthResponseDto,
  AuthUser,
  ForgotPasswordDto,
  LoginDto,
  RefreshDto,
  RegisterDto,
  ResetPasswordDto,
  UpdateProfileDto,
} from "./auth.dto.js";
import { signAccessToken } from "../../middleware/auth.js";

const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
const PASSWORD_RESET_TTL_SECONDS = 15 * 60;

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function issueSession(user: AuthUser): Promise<AuthResponseDto> {
  const refreshToken = randomBytes(32).toString("hex");
  await redis.set(
    REDIS_KEYS.refreshToken(hashToken(refreshToken)),
    user.id,
    "EX",
    REFRESH_TOKEN_TTL_SECONDS,
  );
  return {
    user,
    accessToken: signAccessToken(user),
    refreshToken,
  };
}

export async function register(input: RegisterDto): Promise<AuthResponseDto> {
  const passwordHash = await bcrypt.hash(input.password, 12);
  try {
    const user = await prisma.user.create({
      data: {
        name: input.name,
        email: input.email,
        passwordHash,
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
      },
    });
    return await issueSession(user);
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "P2002") {
      throw conflict("An account with this email already exists");
    }
    throw error;
  }
}

export async function login(input: LoginDto): Promise<AuthResponseDto> {
  const user = await prisma.user.findUnique({
    where: { email: input.email },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      passwordHash: true,
    },
  });
  if (!user || !(await bcrypt.compare(input.password, user.passwordHash)))
    throw unauthorized("Invalid email or password");
  const publicUser: AuthUser = {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
  };
  return await issueSession(publicUser);
}

export async function refresh(input: RefreshDto): Promise<AuthResponseDto> {
  const key = REDIS_KEYS.refreshToken(hashToken(input.refreshToken));
  const userId = await redis.get(key);
  if (!userId) throw unauthorized("Invalid or expired refresh token");

  await redis.del(key);

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
    },
  });
  if (!user) throw unauthorized("User no longer exists");
  return await issueSession(user);
}

export async function logout(refreshToken?: string): Promise<void> {
  if (!refreshToken) return;
  await redis.del(REDIS_KEYS.refreshToken(hashToken(refreshToken)));
}

export async function getMe(userId: string): Promise<AuthUser> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
    },
  });
  if (!user) throw notFound("User not found");
  return user;
}

export async function forgotPassword(input: ForgotPasswordDto): Promise<void> {
  const user = await prisma.user.findUnique({
    where: { email: input.email },
    select: { id: true, name: true, email: true },
  });
  if (!user) return;

  const token = randomBytes(32).toString("hex");
  const tokenHash = hashToken(token);
  await redis.set(
    REDIS_KEYS.passwordResetToken(tokenHash),
    user.id,
    "EX",
    PASSWORD_RESET_TTL_SECONDS,
  );

  try {
    await MailService.getInstance().enqueue({
      idempotencyKey: `password-reset:${user.id}:${tokenHash.slice(0, 16)}`,
      category: "AUTH_OTP",
      to: user.email,
      subject: "SeatFlow Password Reset",
      html: `<p>Hi ${escapeHtml(user.name)},</p><p>Use the following token to reset your SeatFlow password (valid for 15 minutes):</p><p><code>${token}</code></p>`,
      text: `Hi ${user.name},\n\nUse the following token to reset your SeatFlow password (valid for 15 minutes):\n\n${token}\n`,
    });
  } catch (error) {
    logger.error(
      { err: error, userId: user.id },
      "Failed to enqueue password reset email",
    );
  }
}

export async function resetPassword(input: ResetPasswordDto): Promise<void> {
  const key = REDIS_KEYS.passwordResetToken(hashToken(input.token));
  const userId = await redis.get(key);
  if (!userId) throw badRequest("Invalid or expired password reset token");

  const passwordHash = await bcrypt.hash(input.password, 12);
  const updated = await prisma.user.updateMany({
    where: { id: userId },
    data: { passwordHash },
  });
  if (!updated.count) throw notFound("User not found");
  await redis.del(key);
}

export async function updateProfile(
  userId: string,
  input: UpdateProfileDto,
): Promise<AuthUser> {
  const data: Prisma.UserUpdateInput = {};
  if (input.name !== undefined) data.name = input.name;
  if (input.email !== undefined) data.email = input.email;

  try {
    return await prisma.user.update({
      where: { id: userId },
      data,
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
      },
    });
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === "P2002")
      throw conflict("An account with this email already exists");
    if (code === "P2025") throw notFound("User not found");
    throw error;
  }
}
