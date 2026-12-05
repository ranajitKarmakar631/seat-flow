import { Router } from "express";
import { asyncCatch } from "../../middleware/async-catch.js";
import { authenticate } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import { listMyBookings } from "../bookings/booking.controller.js";
import * as authController from "./auth.controller.js";
import {
  forgotPasswordSchema,
  loginSchema,
  logoutSchema,
  refreshSchema,
  registerSchema,
  resetPasswordSchema,
  updateProfileSchema,
} from "./auth.schemas.js";

export const authRouter = Router();

authRouter.post(
  "/register",
  validateBody(registerSchema),
  asyncCatch(authController.register),
);

authRouter.post(
  "/login",
  validateBody(loginSchema),
  asyncCatch(authController.login),
);

authRouter.post(
  "/refresh",
  validateBody(refreshSchema),
  asyncCatch(authController.refresh),
);

authRouter.post(
  "/logout",
  validateBody(logoutSchema),
  asyncCatch(authController.logout),
);

authRouter.get("/me", authenticate, asyncCatch(authController.getMe));

authRouter.post(
  "/forgot-password",
  validateBody(forgotPasswordSchema),
  asyncCatch(authController.forgotPassword),
);

authRouter.post(
  "/reset-password",
  validateBody(resetPasswordSchema),
  asyncCatch(authController.resetPassword),
);

export const userRouter = Router();
userRouter.use(authenticate);

userRouter.patch(
  "/me",
  validateBody(updateProfileSchema),
  asyncCatch(authController.updateProfile),
);

userRouter.get("/me/bookings", asyncCatch(listMyBookings));
