import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { logger } from "../../config/logger.js";
import { pool } from "../../db/pool.js";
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
    const result = await pool.query<AuthUser>(
      `INSERT INTO users (name, email, password_hash)
       VALUES ($1, $2, $3)
       RETURNING id, name, email, role`,
      [input.name, input.email, passwordHash],
    );
    const user = result.rows[0]!;
    return await issueSession(user);
  } catch (error) {
    if ((error as { code?: string }).code === "23505")
      throw conflict("An account with this email already exists");
    throw error;
  }
}

export async function login(input: LoginDto): Promise<AuthResponseDto> {
  const result = await pool.query<AuthUser & { password_hash: string }>(
    "SELECT id, name, email, role, password_hash FROM users WHERE email = $1",
    [input.email],
  );
  const user = result.rows[0];
  if (!user || !(await bcrypt.compare(input.password, user.password_hash)))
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

  const result = await pool.query<AuthUser>(
    "SELECT id, name, email, role FROM users WHERE id = $1",
    [userId],
  );
  const user = result.rows[0];
  if (!user) throw unauthorized("User no longer exists");
  return await issueSession(user);
}

export async function logout(refreshToken?: string): Promise<void> {
  if (!refreshToken) return;
  await redis.del(REDIS_KEYS.refreshToken(hashToken(refreshToken)));
}

export async function getMe(userId: string): Promise<AuthUser> {
  const result = await pool.query<AuthUser>(
    "SELECT id, name, email, role FROM users WHERE id = $1",
    [userId],
  );
  const user = result.rows[0];
  if (!user) throw notFound("User not found");
  return user;
}

export async function forgotPassword(input: ForgotPasswordDto): Promise<void> {
  const result = await pool.query<{ id: string; name: string; email: string }>(
    "SELECT id, name, email FROM users WHERE email = $1",
    [input.email],
  );
  const user = result.rows[0];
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
      html: `<p>Hi ${user.name},</p><p>Use the following token to reset your SeatFlow password (valid for 15 minutes):</p><p><code>${token}</code></p>`,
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
  const updated = await pool.query(
    "UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2",
    [passwordHash, userId],
  );
  if (!updated.rowCount) throw notFound("User not found");
  await redis.del(key);
}

export async function updateProfile(
  userId: string,
  input: UpdateProfileDto,
): Promise<AuthUser> {
  const fields: string[] = [];
  const values: unknown[] = [];

  if (input.name !== undefined) {
    values.push(input.name);
    fields.push(`name = $${values.length}`);
  }
  if (input.email !== undefined) {
    values.push(input.email);
    fields.push(`email = $${values.length}`);
  }

  values.push(userId);
  try {
    const result = await pool.query<AuthUser>(
      `UPDATE users SET ${fields.join(", ")}, updated_at = NOW()
       WHERE id = $${values.length}
       RETURNING id, name, email, role`,
      values,
    );
    const user = result.rows[0];
    if (!user) throw notFound("User not found");
    return user;
  } catch (error) {
    if ((error as { code?: string }).code === "23505")
      throw conflict("An account with this email already exists");
    throw error;
  }
}
