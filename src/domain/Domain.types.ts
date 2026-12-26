/**
 * What one provider did for an add or remove. `kept`: an address record that isn't ours was left in place.
 * `unverified`: the Vercel project holds the name but won't serve it until it is verified.
 */
export const DomainStepStatus = {
  DONE: "done",
  CONFLICT: "conflict",
  FAILED: "failed",
  SKIPPED: "skipped",
  KEPT: "kept",
  UNVERIFIED: "unverified",
} as const;
export type DomainStepStatus = (typeof DomainStepStatus)[keyof typeof DomainStepStatus];

/** The Vercel project's side of a hostname. `unknown`: Vercel couldn't be read. */
export const VercelState = {
  VERIFIED: "verified",
  UNVERIFIED: "unverified",
  MISSING: "missing",
  UNKNOWN: "unknown",
} as const;
export type VercelState = (typeof VercelState)[keyof typeof VercelState];

/** The DNS side: `ok` our CNAME, `proxied` our CNAME behind Cloudflare's proxy, `other` some other record. */
export const DnsState = {
  OK: "ok",
  PROXIED: "proxied",
  OTHER: "other",
  MISSING: "missing",
  UNKNOWN: "unknown",
} as const;
export type DnsState = (typeof DnsState)[keyof typeof DnsState];

export interface DomainDto {
  /** The label before the apex; empty for the apex itself. */
  name: string;
  hostname: string;
  /** Can't be removed here. */
  locked: boolean;
  vercel: VercelState;
  cloudflare: DnsState;
}

export interface DomainListDto {
  /** False when the server has no provider tokens; `missing` names the variables to set. */
  configured: boolean;
  missing: string[];
  apex: string;
  lockedNames: string[];
  domains: DomainDto[];
}

export interface DomainChangeDto {
  name: string;
  hostname: string;
  vercel: DomainStepStatus;
  cloudflare: DomainStepStatus;
}

export interface DomainBody {
  name: string;
}
