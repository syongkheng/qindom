import { Exceptions } from "../exceptions/AppExceptions.js";
import { StructuralValidationUtilities as V } from "../utils/StructuralValidationUtilities.js";
import { TgAdminAlertsBody, TgAdminBody } from "./TgBot.types.js";

/** `{ telegramUserId }`: a positive integer, as a number or a numeric string. */
export function validateAdminBody(body: Record<string, unknown> | undefined): TgAdminBody {
  V.required(body?.telegramUserId, "telegramUserId");
  const raw = body?.telegramUserId;
  const telegramUserId = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof telegramUserId !== "number" || !Number.isSafeInteger(telegramUserId) || telegramUserId <= 0) {
    throw new Exceptions.InvalidRequest("telegramUserId", "format");
  }
  return { telegramUserId };
}

/** `{ telegramUserId, receivesAlerts }`. */
export function validateAdminAlertsBody(body: Record<string, unknown> | undefined): TgAdminAlertsBody {
  const { telegramUserId } = validateAdminBody(body);
  V.requiredBoolean(body?.receivesAlerts, "receivesAlerts");
  return { telegramUserId, receivesAlerts: body!.receivesAlerts as boolean };
}
