import type { Request } from "express";
import { IDecodedTokenUser } from "../token/Token.types.js";
import { hasRole } from "../utils/RequestUtilities.js";

/** Global roles (tb_aa_auth_user.roles, JSON string[]). SYSTEM_R5 is the OWNER. */

export const Roles = {
  OWNER: "SYSTEM_R5",
  /** Legacy literal: stored on older rows. */
  LEGACY_ADMIN: "admin",
} as const;

/**
 * Accepted role format: MODULE_R<1-5> (e.g. SYSTEM_R5, TRAVEL_R4) or the legacy 'admin'.
 * Guards role writes so a typo such as 'SYSTEM_r5' can't be saved silently.
 */
const ROLE_PATTERN = /^(?:[A-Z][A-Z0-9]*_R[1-5]|admin)$/;

/**
 * Parses `tb_aa_auth_user.roles` (a JSON array string). Bad or missing JSON → no roles.
 * Always read roles from the DB row, not the JWT: the token's roles are a login-time
 * snapshot, so a demoted admin would otherwise keep access until it expires.
 */
export function parseRoles(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function isValidRole(role: unknown): role is string {
  return typeof role === "string" && ROLE_PATTERN.test(role);
}

export function isOwner(req: Request): boolean {
  return hasRole(req, Roles.OWNER);
}

export function userIsOwner(user: Pick<IDecodedTokenUser, "roles"> | undefined): boolean {
  return user?.roles?.includes(Roles.OWNER) ?? false;
}
