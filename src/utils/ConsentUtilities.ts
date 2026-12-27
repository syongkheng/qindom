import { PRIVACY_POLICY_VERSION } from "../constants/Privacy.js";
import { Time } from "../constants/Time.js";
import { Exceptions } from "../exceptions/AppExceptions.js";

const VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const isDate = (value: string) => {
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
};

/**
 * The privacy policy version the person agreed to (`consentVersion`), or 400 `consent_required`. A version
 * older than ours is refused (the page is stale). A newer one is taken, up to tomorrow's date, because the
 * site is released before this server.
 */
export function requireConsent(value: unknown, now = Date.now()): string {
  const latest = new Date(now + Time.DAY_MS).toISOString().slice(0, 10);
  const isAccepted =
    typeof value === "string" &&
    VERSION_PATTERN.test(value) &&
    isDate(value) &&
    value >= PRIVACY_POLICY_VERSION &&
    value <= latest;

  if (!isAccepted) throw new Exceptions.ConsentRequired();
  return value;
}
