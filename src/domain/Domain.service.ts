import { Exceptions } from "../exceptions/AppExceptions.js";
import { logger } from "../utils/logging/Logger.js";
import {
  APEX_DOMAIN,
  CloudflareZone,
  DomainConfig,
  Fetch,
  VercelProject,
  isOurRecord,
  readDomainConfig,
} from "./Domain.providers.js";
import type { DnsRecord, VercelDomain } from "./Domain.providers.js";
import { DnsState, DomainChangeDto, DomainDto, DomainListDto, DomainStepStatus, VercelState } from "./Domain.types.js";
import { LOCKED_NAMES, isLabel, isLockedName } from "./Domain.validator.js";

const LOG_TAG = "Domains";
const SUFFIX = `.${APEX_DOMAIN}`;
/** Record types that send visitors somewhere. */
const ADDRESS_TYPES: readonly string[] = ["A", "AAAA", "CNAME"];

/** A provider call that failed has already been logged (Domain.providers). */
async function attempt<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof Exceptions.ExternalRequest) return null;
    throw err;
  }
}

const labelOf = (hostname: string) => (hostname === APEX_DOMAIN ? "" : hostname.slice(0, -SUFFIX.length));
const isOurs = (hostname: string) => hostname === APEX_DOMAIN || hostname.endsWith(SUFFIX);

function dnsState(records: DnsRecord[] | null, hostname: string): DnsState {
  if (!records) return DnsState.UNKNOWN;
  const here = records.filter((r) => r.name === hostname);
  const ours = here.find(isOurRecord);
  if (ours) return ours.proxied ? DnsState.PROXIED : DnsState.OK;
  return here.length ? DnsState.OTHER : DnsState.MISSING;
}

function vercelState(domains: VercelDomain[] | null, hostname: string): VercelState {
  if (!domains) return VercelState.UNKNOWN;
  const domain = domains.find((d) => d.name === hostname);
  if (!domain) return VercelState.MISSING;
  return domain.verified ? VercelState.VERIFIED : VercelState.UNVERIFIED;
}

/** awense.com's subdomains: each is a domain on the Vercel project and a CNAME in Cloudflare. */
export class DomainService {
  constructor(private readonly fetchImpl: Fetch = (url, init) => fetch(url, init)) {}

  async list(): Promise<DomainListDto> {
    const config = readDomainConfig();
    const base = { apex: APEX_DOMAIN, lockedNames: [...LOCKED_NAMES] };
    if ("missing" in config) return { ...base, configured: false, missing: config.missing, domains: [] };

    const [vercel, records] = await Promise.all([
      attempt(new VercelProject(config, this.fetchImpl).list()),
      attempt(new CloudflareZone(config, this.fetchImpl).records()),
    ]);
    if (!vercel && !records) throw new Exceptions.ExternalRequest("Vercel and Cloudflare");

    const hostnames = new Set(
      [...(vercel ?? []).map((d) => d.name), ...(records ?? []).filter(isOurRecord).map((r) => r.name)].filter(isOurs),
    );
    const domains: DomainDto[] = [...hostnames].sort().map((hostname) => {
      const name = labelOf(hostname);
      return {
        name,
        hostname,
        locked: !isLabel(name) || isLockedName(name),
        vercel: vercelState(vercel, hostname),
        cloudflare: dnsState(records, hostname),
      };
    });
    return { ...base, configured: true, missing: [], domains };
  }

  /**
   * Safe to repeat. Vercel goes first, so DNS never points at Vercel for a name the project doesn't hold
   * (someone else could claim it).
   */
  async add(actorId: number, name: string): Promise<DomainChangeDto> {
    const config = this.requireConfig();
    const hostname = `${name}${SUFFIX}`;
    const zone = new CloudflareZone(config, this.fetchImpl);
    let vercel: DomainStepStatus = DomainStepStatus.SKIPPED;
    let cloudflare: DomainStepStatus = DomainStepStatus.SKIPPED;

    // read DNS before touching anything: a record that isn't ours means the name is taken
    const records = await attempt(zone.records(hostname));
    const pointed = records?.some(isOurRecord) ?? false;
    if (!records) cloudflare = DomainStepStatus.FAILED;
    else if (records.length && !pointed) cloudflare = DomainStepStatus.CONFLICT;
    else {
      vercel = (await attempt(new VercelProject(config, this.fetchImpl).add(hostname))) ?? DomainStepStatus.FAILED;
      if (pointed) cloudflare = DomainStepStatus.DONE;
      else if (vercel === DomainStepStatus.DONE) {
        const created = await attempt(zone.createCname(hostname).then(() => true));
        cloudflare = created ? DomainStepStatus.DONE : DomainStepStatus.FAILED;
      }
    }
    return this.report(actorId, "add", { name, hostname, vercel, cloudflare });
  }

  /**
   * Safe to repeat. DNS goes first, and only CNAMEs pointing at our target are deleted. Vercel keeps the
   * name while any address record remains, so nothing is left pointing at a name the project gave up.
   */
  async remove(actorId: number, name: string): Promise<DomainChangeDto> {
    const config = this.requireConfig();
    const hostname = `${name}${SUFFIX}`;
    const zone = new CloudflareZone(config, this.fetchImpl);
    let vercel: DomainStepStatus = DomainStepStatus.SKIPPED;

    const cloudflare = await attempt(this.deleteOurRecords(zone, hostname));
    if (cloudflare === DomainStepStatus.DONE) {
      const removed = await attempt(new VercelProject(config, this.fetchImpl).remove(hostname).then(() => true));
      vercel = removed ? DomainStepStatus.DONE : DomainStepStatus.FAILED;
    }
    return this.report(actorId, "remove", {
      name,
      hostname,
      vercel,
      cloudflare: cloudflare ?? DomainStepStatus.FAILED,
    });
  }

  private async deleteOurRecords(zone: CloudflareZone, hostname: string): Promise<DomainStepStatus> {
    const records = await zone.records(hostname);
    for (const record of records.filter(isOurRecord)) await zone.deleteRecord(record.id);
    const stillPointed = records.some((r) => !isOurRecord(r) && ADDRESS_TYPES.includes(r.type));
    return stillPointed ? DomainStepStatus.KEPT : DomainStepStatus.DONE;
  }

  private requireConfig(): DomainConfig {
    const config = readDomainConfig();
    if (!("missing" in config)) return config;
    logger.error(LOG_TAG, `Not configured: ${config.missing.join(", ")} not set`);
    throw new Exceptions.Unknown();
  }

  private report(actorId: number, action: "add" | "remove", change: DomainChangeDto): DomainChangeDto {
    const outcome = `vercel=${change.vercel} cloudflare=${change.cloudflare}`;
    logger.info(LOG_TAG, `User ${actorId} asked to ${action} ${change.hostname}: ${outcome}`);
    return change;
  }
}
