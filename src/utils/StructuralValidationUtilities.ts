import { LogEmoji } from "../constants/LogEmoji.js";
import { Exceptions } from "../exceptions/AppExceptions.js";
import { trace } from "./logging/Trace.js";

type ValidationContext = "(M)" | "(O)";

/**
 * Length in characters (Unicode code points), the unit MySQL uses for utf8mb4 VARCHAR(n):
 * an emoji is 1, not the 2 UTF-16 units `String.length` reports.
 */
export function charLength(value: string): number {
  return [...value].length;
}

export class StructuralValidationUtilities {
  // ── Primitives ───────────────────────────────────────────────────────────────

  static required(fieldToValidate: unknown, fieldName: string): void {
    if (fieldToValidate === undefined || fieldToValidate === null) {
      trace.line(`(M) '${fieldName}' required ${LogEmoji.error} `);
      throw new Exceptions.InvalidRequest(fieldName, "mandatory");
    }
    trace.line(`(M) '${fieldName}' required ${LogEmoji.success} `);
  }

  static string(fieldToValidate: unknown, fieldName: string, ctx: ValidationContext = "(M)") {
    if (typeof fieldToValidate !== "string") {
      trace.line(`${ctx} '${fieldName}' string ${LogEmoji.error} `);
      throw new Exceptions.InvalidRequest(fieldName, "format");
    }
    trace.line(`${ctx} '${fieldName}' string ${LogEmoji.success} `);
  }

  static boolean(fieldToValidate: unknown, fieldName: string, ctx: ValidationContext = "(M)") {
    if (typeof fieldToValidate !== "boolean") {
      trace.line(`${ctx} '${fieldName}' boolean ${LogEmoji.error} `);
      throw new Exceptions.InvalidRequest(fieldName, "format");
    }
    trace.line(`${ctx} '${fieldName}' boolean ${LogEmoji.success} `);
  }

  static number(fieldToValidate: unknown, fieldName: string, ctx: ValidationContext = "(M)") {
    if (typeof fieldToValidate !== "number" || Number.isNaN(fieldToValidate)) {
      trace.line(`${ctx} '${fieldName}' number ${LogEmoji.error} `);
      throw new Exceptions.InvalidRequest(fieldName, "format");
    }
    trace.line(`${ctx} '${fieldName}' number ${LogEmoji.success} `);
  }

  static oneOf<T extends string>(
    fieldToValidate: unknown,
    allowedValues: readonly T[],
    fieldName: string,
    ctx: ValidationContext = "(M)",
  ) {
    if (typeof fieldToValidate !== "string" || !allowedValues.includes(fieldToValidate as T)) {
      trace.line(`${ctx} '${fieldName}' oneOf ${LogEmoji.error} `);
      throw new Exceptions.InvalidRequest(fieldName, "format");
    }
    trace.line(`${ctx} '${fieldName}' oneOf ${LogEmoji.success} `);
  }

  static regex(fieldToValidate: unknown, pattern: RegExp, fieldName: string, ctx: ValidationContext = "(M)") {
    if (typeof fieldToValidate !== "string" || !pattern.test(fieldToValidate)) {
      trace.line(`${ctx} '${fieldName}' regex ${LogEmoji.error} `);
      throw new Exceptions.InvalidRequest(fieldName, "format");
    }
    trace.line(`${ctx} '${fieldName}' regex ${LogEmoji.success} `);
  }

  static email(fieldToValidate: unknown, fieldName: string, ctx: ValidationContext = "(M)") {
    this.regex(fieldToValidate, /^[^\s@]+@[^\s@]+\.[^\s@]+$/, fieldName, ctx);
  }

  // ── Optional field helpers (skip if absent, validate format if present) ─────

  static optionalString(fieldToValidate: unknown, fieldName: string) {
    if (fieldToValidate === undefined || fieldToValidate === null) {
      trace.line(`(O) '${fieldName}' ${LogEmoji.warning}`);
      return;
    }
    this.string(fieldToValidate, fieldName, "(O)");
  }

  static optionalEmail(fieldToValidate: unknown, fieldName: string) {
    if (fieldToValidate === undefined || fieldToValidate === null) {
      trace.line(`(O) '${fieldName}' ${LogEmoji.warning}`);
      return;
    }
    this.string(fieldToValidate, fieldName, "(O)");
    this.email(fieldToValidate, fieldName, "(O)");
  }

  static optionalContactNumber(fieldToValidate: unknown, fieldName: string) {
    if (fieldToValidate === undefined || fieldToValidate === null) {
      trace.line(`(O) '${fieldName}' ${LogEmoji.warning}`);
      return;
    }
    this.regex(fieldToValidate, /^\+?[\d\s\-().]{7,20}$/, fieldName, "(O)");
  }

  // ── Combined required + type helpers ─────────────────────────────────────────

  static requiredString(fieldToValidate: unknown, fieldName: string) {
    this.required(fieldToValidate, fieldName);
    this.string(fieldToValidate, fieldName);
  }

  static requiredNumber(fieldToValidate: unknown, fieldName: string) {
    this.required(fieldToValidate, fieldName);
    this.number(fieldToValidate, fieldName);
  }

  static requiredBoolean(fieldToValidate: unknown, fieldName: string) {
    this.required(fieldToValidate, fieldName);
    this.boolean(fieldToValidate, fieldName);
  }

  static requiredEmail(fieldToValidate: unknown, fieldName: string) {
    this.required(fieldToValidate, fieldName);
    this.email(fieldToValidate, fieldName);
  }

  static requiredOneOf<T extends string>(fieldToValidate: unknown, allowedValues: readonly T[], fieldName: string) {
    this.required(fieldToValidate, fieldName);
    this.oneOf(fieldToValidate, allowedValues, fieldName);
  }

  /**
   * Validates that a field is required and constrained to a fixed set of values,
   * but only when `condition` is true (e.g. a dependent field that's only meaningful
   * when a sibling flag is set). No-op when `condition` is false.
   */
  static requiredOneOfWhen<T extends string>(
    condition: boolean,
    fieldToValidate: unknown,
    allowedValues: readonly T[],
    fieldName: string,
  ): void {
    if (!condition) return;
    this.required(fieldToValidate, fieldName);
    this.oneOf(fieldToValidate, allowedValues, fieldName);
  }

  /** Required string, trimmed, 1..maxLength characters (match maxLength to the column). Returns the trimmed value. */
  static requiredText(fieldToValidate: unknown, fieldName: string, maxLength: number): string {
    this.requiredString(fieldToValidate, fieldName);
    const trimmed = (fieldToValidate as string).trim();
    if (!trimmed || charLength(trimmed) > maxLength) {
      trace.line(`(M) '${fieldName}' 1–${maxLength} chars ${LogEmoji.error} `);
      throw new Exceptions.InvalidRequest(fieldName, "format");
    }
    return trimmed;
  }

  /** Optional string: undefined/null/blank → null, otherwise trimmed and at most maxLength characters. */
  static optionalText(fieldToValidate: unknown, fieldName: string, maxLength: number): string | null {
    if (fieldToValidate === undefined || fieldToValidate === null || fieldToValidate === "") return null;
    this.string(fieldToValidate, fieldName, "(O)");
    const trimmed = (fieldToValidate as string).trim();
    if (charLength(trimmed) > maxLength) {
      trace.line(`(O) '${fieldName}' ≤${maxLength} chars ${LogEmoji.error} `);
      throw new Exceptions.InvalidRequest(fieldName, "format");
    }
    return trimmed || null;
  }
}
