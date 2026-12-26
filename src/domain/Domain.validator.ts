import { Exceptions } from "../exceptions/AppExceptions.js";
import type { DomainBody } from "./Domain.types.js";

/** Names this feature never adds or removes: the live sites, and mail. Anything starting "_" is refused too. */
export const LOCKED_NAMES: readonly string[] = [
  "www",
  "api",
  "wedding",
  "house",
  "budget",
  "admin",
  "mail",
  "_acme-challenge",
];
const RESERVED_PREFIX = "_";
/** One DNS label, 1–63 characters: no dots, no wildcard, no edge hyphens. ASCII only, checked before lowercasing. */
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
/** Punycode labels can look like another name. */
const PUNYCODE_PREFIX = "xn--";

export const isLabel = (name: string): boolean => LABEL.test(name) && !name.toLowerCase().startsWith(PUNYCODE_PREFIX);

export const isLockedName = (name: string): boolean =>
  name.startsWith(RESERVED_PREFIX) || LOCKED_NAMES.includes(name.toLowerCase());

export function validateDomainName(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Exceptions.InvalidRequest("name", "mandatory");
  const name = value.trim();
  if (isLockedName(name)) throw new Exceptions.ForbiddenAccess("This name is locked");
  if (!isLabel(name)) throw new Exceptions.InvalidRequest("name", "format");
  return name.toLowerCase();
}

export function validateDomainBody(body: unknown): DomainBody {
  return { name: validateDomainName((body as Partial<DomainBody> | null | undefined)?.name) };
}
