import { Exceptions } from "../exceptions/AppExceptions.js";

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
      throw new Exceptions.InvalidRequest(fieldName, "mandatory");
    }
  }

  static string(fieldToValidate: unknown, fieldName: string) {
    if (typeof fieldToValidate !== "string") {
      throw new Exceptions.InvalidRequest(fieldName, "format");
    }
  }

  static boolean(fieldToValidate: unknown, fieldName: string) {
    if (typeof fieldToValidate !== "boolean") {
      throw new Exceptions.InvalidRequest(fieldName, "format");
    }
  }

  static number(fieldToValidate: unknown, fieldName: string) {
    if (typeof fieldToValidate !== "number" || Number.isNaN(fieldToValidate)) {
      throw new Exceptions.InvalidRequest(fieldName, "format");
    }
  }

  static oneOf<T extends string>(fieldToValidate: unknown, allowedValues: readonly T[], fieldName: string) {
    if (typeof fieldToValidate !== "string" || !allowedValues.includes(fieldToValidate as T)) {
      throw new Exceptions.InvalidRequest(fieldName, "format");
    }
  }

  static regex(fieldToValidate: unknown, pattern: RegExp, fieldName: string) {
    if (typeof fieldToValidate !== "string" || !pattern.test(fieldToValidate)) {
      throw new Exceptions.InvalidRequest(fieldName, "format");
    }
  }

  static email(fieldToValidate: unknown, fieldName: string) {
    this.regex(fieldToValidate, /^[^\s@]+@[^\s@]+\.[^\s@]+$/, fieldName);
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

  /** Required string, trimmed, 1..maxLength characters (match maxLength to the column). Returns the trimmed value. */
  static requiredText(fieldToValidate: unknown, fieldName: string, maxLength: number): string {
    this.requiredString(fieldToValidate, fieldName);
    const trimmed = (fieldToValidate as string).trim();
    if (!trimmed || charLength(trimmed) > maxLength) {
      throw new Exceptions.InvalidRequest(fieldName, "format");
    }
    return trimmed;
  }

  /** Optional string: undefined/null/blank → null, otherwise trimmed and at most maxLength characters. */
  static optionalText(fieldToValidate: unknown, fieldName: string, maxLength: number): string | null {
    if (fieldToValidate === undefined || fieldToValidate === null || fieldToValidate === "") return null;
    this.string(fieldToValidate, fieldName);
    const trimmed = (fieldToValidate as string).trim();
    if (charLength(trimmed) > maxLength) {
      throw new Exceptions.InvalidRequest(fieldName, "format");
    }
    return trimmed || null;
  }
}
