import type { Request, Response } from "express";
import type {
  ForgotPasswordDto,
  LoginDto,
  LogoutDto,
  RefreshDto,
  RegisterDto,
  ResetPasswordDto,
  UpdateProfileDto,
} from "./auth.dto.js";
import * as authService from "./auth.service.js";

export async function register(req: Request, res: Response): Promise<void> {
  const result = await authService.register(req.body as RegisterDto);
  res.status(201).json({ success: true, data: result });
}

export async function login(req: Request, res: Response): Promise<void> {
  const result = await authService.login(req.body as LoginDto);
  res.json({ success: true, data: result });
}

export async function refresh(req: Request, res: Response): Promise<void> {
  const result = await authService.refresh(req.body as RefreshDto);
  res.json({ success: true, data: result });
}

export async function logout(req: Request, res: Response): Promise<void> {
  const { refreshToken } = (req.body ?? {}) as LogoutDto;
  await authService.logout(refreshToken);
  res.json({ success: true });
}

export async function getMe(req: Request, res: Response): Promise<void> {
  const user = await authService.getMe(req.user!.id);
  res.json({ success: true, data: user });
}

export async function forgotPassword(
  req: Request,
  res: Response,
): Promise<void> {
  await authService.forgotPassword(req.body as ForgotPasswordDto);
  res.json({
    success: true,
    message:
      "If an account with that email exists, a password reset email has been sent.",
  });
}

export async function resetPassword(
  req: Request,
  res: Response,
): Promise<void> {
  await authService.resetPassword(req.body as ResetPasswordDto);
  res.json({ success: true, message: "Password has been reset." });
}

export async function updateProfile(
  req: Request,
  res: Response,
): Promise<void> {
  const user = await authService.updateProfile(
    req.user!.id,
    req.body as UpdateProfileDto,
  );
  res.json({ success: true, data: user });
}
