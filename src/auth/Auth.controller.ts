import { logger } from "../utils/logging/Logger.js";
import { Request, Router } from "express";
import KnexSqlUtilities from "../utils/KnexSqlUtilities.js";
import { MandatoryTokenFilter } from "../middlewares/TokenFilter.js";
import {
  countAsFailedAttempt,
  deletionCodeRequestLimiter,
  deletionCodeVerifyLimiter,
  loginLimiter,
  passwordCheckLimiter,
  preflightLimiter,
  registerLimiter,
  resendVerifyLimiter,
  sessionCheckLimiter,
  verifyEmailLimiter,
} from "../middlewares/RateLimiter.js";
import { getUser, route } from "../utils/RequestUtilities.js";
import { toMessage } from "../utils/ErrorUtilities.js";
import { setAuthCookies, clearAuthCookies, JWT_COOKIE } from "../utils/AuthCookieUtilities.js";
import { AuthRegistrationService } from "./AuthRegistration.service.js";
import { AuthSessionService } from "./AuthSession.service.js";
import createAuthAdminController from "./AuthAdmin.controller.js";
import { AccountDeletionService, AccountLiveConnections } from "./AccountDeletion.service.js";
import type { RequestLogStore } from "../utils/logging/RequestLogStore.js";
import {
  validateAccountDeleteBody,
  validateAccountDeleteCodeBody,
  validateConsentBody,
  validateEmailBody,
  validateLoginBody,
  validatePasswordUpdateBody,
  validatePasswordValidateBody,
  validateRegisterBody,
  validateVerifyEmailBody,
} from "./Auth.validator.js";
import {
  AuthAccountDeletedDto,
  AuthAccountDeleteCodeDto,
  AuthAccountDeletionCheckDto,
  AuthConsentDto,
  AuthLoggedOutDto,
  AuthPasswordValidityDto,
  AuthPreflightDto,
  AuthRegisteredDto,
  AuthSessionDto,
  AuthUpdatedDto,
  AuthVerificationDto,
  AuthVerifyCodeSentDto,
} from "./Auth.types.js";

/**
 * `/auth` (mounted with `mw.std`): registration, login, session and password routes; the
 * OWNER-only `/auth/admin/*` routes live in `AuthAdmin.controller.ts`.
 * A JWT only ever leaves through `setAuthCookies` (httpOnly cookie), never in a response body.
 * `live` is what holds a user's open sockets, for account deletion to close.
 */
export default function createAuthController(
  db: KnexSqlUtilities,
  requestLogs?: RequestLogStore,
  live: AccountLiveConnections = {},
): Router {
  const router = Router();
  const sessions = new AuthSessionService(db);
  const registration = new AuthRegistrationService(db, sessions);
  const deletion = new AccountDeletionService(db, live);

  router.use("/admin", createAuthAdminController(db, requestLogs));

  // Tells the login form whether to show register or login next.
  router.post(
    "/preflight",
    preflightLimiter,
    route("AuthController.POST /preflight", "Failed to check email", async (req, cr) => {
      const body = validateEmailBody(req.body);
      return cr.ok<AuthPreflightDto>(await registration.preflight(body));
    }),
  );

  router.post(
    "/login",
    loginLimiter,
    route("AuthController.POST /login", "Failed to login", async (req, cr, res) => {
      const body = validateLoginBody(req.body);
      const { token, session } = await sessions.login(body);
      setAuthCookies(res, token);
      return cr.ok<AuthSessionDto>(session);
    }),
  );

  // Creates an unverified account and emails a 6-digit code.
  router.post(
    "/register",
    registerLimiter,
    route("AuthController.POST /register", "Failed to register", async (req, cr) => {
      const body = validateRegisterBody(req.body);
      return cr.ok<AuthRegisteredDto>(await registration.register(body));
    }),
  );

  // Code + password → verified account and a session cookie.
  router.post(
    "/verify-email",
    verifyEmailLimiter,
    route("AuthController.POST /verify-email", "Failed to verify email", async (req, cr, res) => {
      const body = validateVerifyEmailBody(req.body);
      const { token, session } = await registration.verifyEmail(body);
      setAuthCookies(res, token);
      return cr.ok<AuthSessionDto>(session);
    }),
  );

  // Always answers 200 { sent: true }, whatever happened (bad body, unknown email, mail failure),
  // so the response never reveals whether an email is registered. Failures are logged.
  router.post(
    "/resend-verify",
    resendVerifyLimiter,
    route("AuthController.POST /resend-verify", "Failed to resend code", async (req, cr) => {
      try {
        const body = validateEmailBody(req.body);
        await registration.resendVerifyCode(body);
      } catch (err) {
        logger.warn("AuthController", `Resend failed (hidden from the client): ${toMessage(err)}`);
      }
      return cr.ok<AuthVerifyCodeSentDto>({ sent: true });
    }),
  );

  // Validates the session cookie (MandatoryTokenFilter already checked it; roles come from the DB row).
  router.post(
    "/verification",
    sessionCheckLimiter,
    MandatoryTokenFilter,
    route("AuthController.POST /verification", "Failed to verify token", async (req, cr) => {
      const { id, username, roles } = getUser(req);
      const consented = await sessions.hasConsented(id);
      return cr.ok<AuthVerificationDto>({ username, roles, consented, exist: true });
    }),
  );

  // Records the session user's agreement to the privacy policy (accounts from before it was recorded).
  router.post(
    "/consent",
    MandatoryTokenFilter,
    route("AuthController.POST /consent", "Failed to record your consent", async (req, cr) => {
      const body = validateConsentBody(req.body);
      await sessions.recordConsent(getUser(req).id, body);
      return cr.ok<AuthConsentDto>({ consented: true });
    }),
  );

  // Clears the auth + CSRF cookies and, when the cookie holds a valid JWT, revokes it server-side
  // (best-effort, never fails). Deliberately not behind MandatoryTokenFilter: logout's job is to
  // reset a broken/expired session, so it must succeed even when the token or CSRF check would
  // fail (fndom's logout-on-401 depends on it).
  router.post(
    "/logout",
    route("AuthController.POST /logout", "Failed to log out", async (req, cr, res) => {
      const token = req.cookies?.[JWT_COOKIE];
      if (token) await sessions.invalidateSession(token);
      clearAuthCookies(res);
      return cr.ok<AuthLoggedOutDto>({ loggedOut: true });
    }),
  );

  // Re-checks the session user's password. A wrong one still answers 200 { isValid: false } but counts
  // toward passwordCheckLimiter (shared with /password/update).
  router.post(
    "/password/validate",
    MandatoryTokenFilter,
    passwordCheckLimiter,
    route("AuthController.POST /password/validate", "Failed to validate password", async (req, cr, res) => {
      const { password } = validatePasswordValidateBody(req.body);
      const validity = await sessions.validatePassword(getUser(req).id, password);
      if (!validity.isValid) countAsFailedAttempt(res);
      return cr.ok<AuthPasswordValidityDto>(validity);
    }),
  );

  // A wrong current password is a 401, so it counts toward passwordCheckLimiter.
  router.post(
    "/password/update",
    MandatoryTokenFilter,
    passwordCheckLimiter,
    route("AuthController.POST /password/update", "Failed to update password", async (req, cr, res) => {
      const body = validatePasswordUpdateBody(req.body);
      const { token } = await sessions.updatePassword(getUser(req).id, body);
      // The change rotated the token: refresh this session's cookie so the user who just changed
      // it stays logged in while every other session drops.
      setAuthCookies(res, token);
      return cr.ok<AuthUpdatedDto>({ updated: true });
    }),
  );

  const sessionToken = (req: Request) => String(req.cookies?.[JWT_COOKIE] ?? "");

  // Deleting (anonymising) the session user's account: what it reaches, the emailed code, then the deletion.
  // A wrong password is a 401, so it counts toward passwordCheckLimiter, shared with the password routes.
  router.get(
    "/account/delete/check",
    MandatoryTokenFilter,
    route("AuthController.GET /account/delete/check", "Failed to check your account", async (req, cr) =>
      cr.ok<AuthAccountDeletionCheckDto>(await deletion.check(getUser(req).id)),
    ),
  );

  router.post(
    "/account/delete/code",
    MandatoryTokenFilter,
    passwordCheckLimiter,
    deletionCodeRequestLimiter,
    route("AuthController.POST /account/delete/code", "Failed to send the code", async (req, cr) => {
      const body = validateAccountDeleteCodeBody(req.body);
      return cr.ok<AuthAccountDeleteCodeDto>(await deletion.sendCode(getUser(req).id, body, sessionToken(req)));
    }),
  );

  router.post(
    "/account/delete",
    MandatoryTokenFilter,
    passwordCheckLimiter,
    deletionCodeVerifyLimiter,
    route("AuthController.POST /account/delete", "Failed to delete your account", async (req, cr, res) => {
      const body = validateAccountDeleteBody(req.body);
      await deletion.delete(getUser(req).id, body, sessionToken(req));
      clearAuthCookies(res);
      return cr.ok<AuthAccountDeletedDto>({ deleted: true });
    }),
  );

  return router;
}
