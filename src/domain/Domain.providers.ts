import { Time } from "../constants/Time.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { logger } from "../utils/logging/Logger.js";

// The two APIs behind /domains. Only a status, an error code or an error name is ever logged: never a
// response body, a header or an error message, any of which could carry a token.

export const APEX_DOMAIN = "awense.com";
/** The Vercel project's CNAME target. Only records pointing here are ever deleted. */
export const CNAME_TARGET = "a3c69dc9a66b9380.vercel-dns-017.com";

const VERCEL_API = "https://api.vercel.com";
const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";
const DEFAULT_VERCEL_PROJECT = "fndom-fe";
const REQUEST_TIMEOUT_MS = 10 * Time.SECOND_MS;
const PAGE_SIZE = 100;
/** A stop for runaway paging; far more than this account will hold. */
const MAX_PAGES = 20;
/** Cloudflare's "automatic" TTL. */
const AUTO_TTL = 1;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const LOG_TAG = "Domains";

export type Fetch = typeof fetch;

export interface DomainConfig {
  vercelToken: string;
  vercelProject: string;
  vercelTeamSlug: string | null;
  cloudflareToken: string;
}

/** Read on each call (see config/README.md). Blank counts as unset. */
export function readDomainConfig(env: NodeJS.ProcessEnv = process.env): DomainConfig | { missing: string[] } {
  const vercelToken = env.VERCEL_TOKEN?.trim();
  const cloudflareToken = env.CLOUDFLARE_DNS_TOKEN?.trim();
  if (!vercelToken || !cloudflareToken) {
    return {
      missing: [...(vercelToken ? [] : ["VERCEL_TOKEN"]), ...(cloudflareToken ? [] : ["CLOUDFLARE_DNS_TOKEN"])],
    };
  }
  return {
    vercelToken,
    cloudflareToken,
    vercelProject: env.VERCEL_PROJECT?.trim() || DEFAULT_VERCEL_PROJECT,
    vercelTeamSlug: env.VERCEL_TEAM_SLUG?.trim() || null,
  };
}

interface Answer {
  status: number;
  ok: boolean;
  body: any;
}

/** Network failures, timeouts and unreadable bodies are 502s; other statuses are the caller's to read. */
async function call(
  fetchImpl: Fetch,
  provider: string,
  url: string,
  token: string,
  method: "GET" | "POST" | "DELETE" = "GET",
  body?: unknown,
): Promise<Answer> {
  try {
    const res = await fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    // a delete is judged by its status (and `success`), so an empty body doesn't turn it into a failure
    const json = method === "DELETE" ? await res.json().catch(() => null) : await res.json();
    return { status: res.status, ok: res.ok, body: json };
  } catch (err) {
    logger.warn(LOG_TAG, `${provider} ${method} failed: ${err instanceof Error ? err.name : "unknown error"}`);
    throw new Exceptions.ExternalRequest(provider);
  }
}

/** Logs why a provider refused and returns the exception to throw. */
function refused(provider: string, method: string, answer: Answer) {
  const code = answer.body?.error?.code ?? answer.body?.errors?.[0]?.code ?? "none";
  logger.warn(LOG_TAG, `${provider} ${method} answered ${answer.status} (code ${String(code).slice(0, 60)})`);
  return new Exceptions.ExternalRequest(provider);
}

export interface VercelDomain {
  name: string;
  verified: boolean;
}

export class VercelProject {
  constructor(
    private readonly config: DomainConfig,
    private readonly fetchImpl: Fetch,
  ) {}

  private url(path: string, query: Record<string, string> = {}): string {
    const params = new URLSearchParams(query);
    if (this.config.vercelTeamSlug) params.set("slug", this.config.vercelTeamSlug);
    const search = params.size ? `?${params}` : "";
    return `${VERCEL_API}${path}${search}`;
  }

  private domainsPath(version: "v9" | "v10"): string {
    return `/${version}/projects/${encodeURIComponent(this.config.vercelProject)}/domains`;
  }

  private call(url: string, method?: "GET" | "POST" | "DELETE", body?: unknown) {
    return call(this.fetchImpl, "Vercel", url, this.config.vercelToken, method, body);
  }

  async list(): Promise<VercelDomain[]> {
    const found: VercelDomain[] = [];
    let until: number | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = { limit: String(PAGE_SIZE), ...(until ? { until: String(until) } : {}) };
      const answer: Answer = await this.call(this.url(this.domainsPath("v9"), query));
      if (!answer.ok || !Array.isArray(answer.body?.domains)) throw refused("Vercel", "GET", answer);
      found.push(...answer.body.domains.map((d: any) => ({ name: String(d.name), verified: d.verified === true })));
      until = answer.body.pagination?.next ?? null;
      if (!until) break;
    }
    return found;
  }

  /**
   * `conflict`: the name belongs to another project or account. A name already on this project isn't added
   * again. `unverified`: it is on the project, but Vercel won't serve it yet.
   */
  async add(hostname: string): Promise<"done" | "unverified" | "conflict"> {
    const stateOf = (domain: { verified?: unknown }) => (domain.verified === true ? "done" : "unverified");
    const existing = async () => (await this.list()).find((d) => d.name === hostname);
    const found = await existing();
    if (found) return stateOf(found);
    const answer = await this.call(this.url(this.domainsPath("v10")), "POST", { name: hostname });
    if (answer.ok) return stateOf(answer.body ?? {});
    if (answer.status !== HTTP_CONFLICT) throw refused("Vercel", "POST", answer);
    // added between the two calls (a double submit)
    const added = await existing();
    return added ? stateOf(added) : "conflict";
  }

  /** Already gone counts as removed. */
  async remove(hostname: string): Promise<void> {
    const url = this.url(`${this.domainsPath("v9")}/${encodeURIComponent(hostname)}`);
    const answer = await this.call(url, "DELETE");
    if (!answer.ok && answer.status !== HTTP_NOT_FOUND) throw refused("Vercel", "DELETE", answer);
  }
}

export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied: boolean;
}

/** Our CNAME: the only kind of record this feature deletes. */
export const isOurRecord = (record: DnsRecord): boolean =>
  record.type === "CNAME" && record.content.toLowerCase().replace(/\.$/, "") === CNAME_TARGET;

export class CloudflareZone {
  private zoneId: Promise<string> | null = null;

  constructor(
    private readonly config: DomainConfig,
    private readonly fetchImpl: Fetch,
  ) {}

  private async call(path: string, method: "GET" | "POST" | "DELETE" = "GET", body?: unknown): Promise<Answer> {
    const url = `${CLOUDFLARE_API}${path}`;
    const answer = await call(this.fetchImpl, "Cloudflare", url, this.config.cloudflareToken, method, body);
    // a delete answers without `success`, so only an explicit false fails it
    const succeeded = method === "DELETE" ? answer.body?.success !== false : answer.body?.success === true;
    if (!answer.ok || !succeeded) throw refused("Cloudflare", method, answer);
    return answer;
  }

  private zone(): Promise<string> {
    this.zoneId ??= this.call(`/zones?${new URLSearchParams({ name: APEX_DOMAIN })}`).then((answer) => {
      const id = answer.body.result?.[0]?.id;
      if (!id) throw refused("Cloudflare", "GET zone", answer);
      return String(id);
    });
    return this.zoneId;
  }

  /** Every record in the zone, or only those at `hostname`. */
  async records(hostname?: string): Promise<DnsRecord[]> {
    const zone = await this.zone();
    const found: DnsRecord[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const query = new URLSearchParams({
        page: String(page),
        per_page: String(PAGE_SIZE),
        ...(hostname ? { "name.exact": hostname } : {}),
      });
      const answer = await this.call(`/zones/${zone}/dns_records?${query}`);
      found.push(
        ...answer.body.result.map((r: any) => ({
          id: String(r.id),
          type: String(r.type),
          name: String(r.name).toLowerCase(),
          content: String(r.content),
          proxied: r.proxied === true,
        })),
      );
      if (page >= (answer.body.result_info?.total_pages ?? 1)) break;
    }
    // checked here too, so a filter the API ignored can never widen what gets deleted
    return hostname ? found.filter((r) => r.name === hostname) : found;
  }

  async createCname(hostname: string): Promise<void> {
    await this.call(`/zones/${await this.zone()}/dns_records`, "POST", {
      type: "CNAME",
      name: hostname,
      content: CNAME_TARGET,
      proxied: false,
      ttl: AUTO_TTL,
    });
  }

  async deleteRecord(id: string): Promise<void> {
    await this.call(`/zones/${await this.zone()}/dns_records/${encodeURIComponent(id)}`, "DELETE");
  }
}
