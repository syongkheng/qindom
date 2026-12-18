import { LogEmoji } from "../constants/LogEmoji.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { StructuralValidationUtilities as V } from "../utils/StructuralValidationUtilities.js";
import { TgAdminBody } from "./TgBot.types.js";
import { trace } from "../utils/logging/Trace.js";

/** `{ telegramUserId }`: a positive integer, as a number or a numeric string. */
export function validateAdminBody(body: Record<string, unknown> | undefined): TgAdminBody {
  V.required(body?.telegramUserId, "telegramUserId");
  const raw = body?.telegramUserId;
  const telegramUserId = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof telegramUserId !== "number" || !Number.isSafeInteger(telegramUserId) || telegramUserId <= 0) {
    trace.line(`(M) 'telegramUserId' positive integer ${LogEmoji.error} `);
    throw new Exceptions.InvalidRequest("telegramUserId", "format");
  }
  return { telegramUserId };
}
