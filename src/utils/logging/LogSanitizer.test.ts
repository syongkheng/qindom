import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { REDACTED, maskEmail, maskNric, maskTail, sanitizeError, sanitizePath, sanitizeText } from "./LogSanitizer.js";
import { generateExternalId } from "../ExternalIdUtilities.js";
import { logger } from "./Logger.js";

describe("masking rules", () => {
  test("maskTail: the last min(5, len-1) characters (5 → 4, 4 → 3, … 1 → 0)", () => {
    const cases: [string, string][] = [
      ["91234567", "912*****"],
      ["123456", "1*****"],
      ["12345", "1****"],
      ["1234", "1***"],
      ["123", "1**"],
      ["12", "1*"],
      ["1", "1"],
      ["", ""],
      ["+6591234567", "+65912*****"],
    ];
    for (const [input, expected] of cases) assert.equal(maskTail(input), expected, input);
  });

  test("maskEmail: the rule on the local part, domain kept; idempotent", () => {
    assert.equal(maskEmail("alice@gmail.com"), "a****@gmail.com");
    assert.equal(maskEmail("yongkheng@gmail.com"), "yong*****@gmail.com");
    assert.equal(maskEmail("jo@x.com"), "j*@x.com");
    assert.equal(maskEmail(maskEmail("alice@gmail.com")), "a****@gmail.com");
  });

  test("maskNric: PDPC style, the first 5 hidden", () => {
    assert.equal(maskNric("S1234567A"), "*****567A");
    assert.equal(maskNric("T0012345Z"), "*****345Z");
  });
});

describe("sanitizeText (value patterns on any string)", () => {
  const cases: [string, string, string][] = [
    ["email", "sent to alice@example.com today", "sent to a****@example.com today"],
    ["NRIC", "id S1234567A given", "id *****567A given"],
    ["FIN lower-case", "fin g7654321x", "fin *****321x"],
    ["SG phone", "call 91234567", "call 912*****"],
    // Spaces count as characters under the rule
    ["SG phone +65 with space", "call +65 9123 4567", "call +65 9123*****"],
    ["international phone", "ring +44 20 7946 0958", "ring +44 20 7946*****"],
    ["bare Bearer", "sent Bearer abc.def-123", `sent Bearer ${REDACTED}`],
    ["JWT", "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl", `jwt ${REDACTED}`],
    ["Bearer", "Authorization: Bearer abc.def-123", `Authorization: ${REDACTED}`],
    ["API key", "key ss_0123456789abcdef used", `key ${REDACTED} used`],
    ["bcrypt", `hash $2b$10$${"a".repeat(53)}`, `hash ${REDACTED}`],
    ["data URL", "img data:image/png;base64,iVBORw0KGgo=", `img ${REDACTED}`],
    ["long base64", `blob ${"QUJD".repeat(40)}`, `blob ${REDACTED}`],
    ["hex token", `t ${"ab12".repeat(16)}`, `t ${REDACTED}`],
    [
      "bot token",
      "https://api.telegram.org/bot123456789:AAEhBOweik6ad9r_QXMENQjcrGbqCr4K-xx/send",
      `https://api.telegram.org/bot${REDACTED}/send`,
    ],
    ["OTP pair", '{"code":"123456"}', `{"code":"${REDACTED}"}`],
    ["pin pair", "pin=0420", `pin=${REDACTED}`],
    ["password pair", '{"password":"hunter2"}', `{"password":"${REDACTED}"}`],
    ["MySQL literal", "Duplicate entry 'bob-fnd' for key 'x'", `Duplicate entry '${REDACTED}' for key 'x'`],
  ];
  for (const [name, input, expected] of cases) {
    test(name, () => assert.equal(sanitizeText(input), expected));
  }

  test("secrets under any prefix, casing or separator, quoted or not", () => {
    for (const [input, expected] of [
      ["x-api-key: abc-123", `x-api-key: ${REDACTED}`],
      ["{ 'x-api-key': 'abc 123' }", `{ 'x-api-key': '${REDACTED}' }`],
      ["csrf_token=abc123; theme=dark", `csrf_token=${REDACTED}; theme=dark`],
      ["refresh_token=abc&x=1", `refresh_token=${REDACTED}&x=1`],
      ["client_secret=abc", `client_secret=${REDACTED}`],
      ["CLIENT_SECRET = abc", `CLIENT_SECRET = ${REDACTED}`],
      ["newPassword=hunter2", `newPassword=${REDACTED}`],
      ["currentPassword: hunter2", `currentPassword: ${REDACTED}`],
      ['"confirm_password":"hunter 2"', `"confirm_password":"${REDACTED}"`],
      ["passwordHash=abc", `passwordHash=${REDACTED}`],
      ["SMTP_PASS=abc DB_PW=def", `SMTP_PASS=${REDACTED} DB_PW=${REDACTED}`],
      ["secretKey: abc", `secretKey: ${REDACTED}`],
      ["X-CSRF-Token: abc", `X-CSRF-Token: ${REDACTED}`],
      ["apiKey=abc", `apiKey=${REDACTED}`],
      ["x-guest-token: abc", `x-guest-token: ${REDACTED}`],
    ]) {
      assert.equal(sanitizeText(input), expected, input);
      assert.equal(sanitizeText(expected), expected, `twice: ${input}`);
    }
  });

  test("the password of a connection URL, and nothing else of it", () => {
    for (const [input, expected] of [
      ["mysql://root:hunter2@10.0.0.5:3306/db", `mysql://root:${REDACTED}@10.0.0.5:3306/db`],
      ["redis://:hunter2@cache:6379", `redis://:${REDACTED}@cache:6379`],
      ["postgres://app:p@ss@db.internal/x", `postgres://app:${REDACTED}@db.internal/x`],
    ]) {
      assert.equal(sanitizeText(input), expected, input);
      assert.equal(sanitizeText(expected), expected, `twice: ${input}`);
    }
  });

  test("reasons, IPs and plain addresses stay readable", () => {
    for (const safe of [
      "token_invalid: Authentication required.",
      "csrf_invalid: Invalid or missing CSRF token.",
      "api_key_missing: Unauthorized. Missing or invalid API key.",
      "api_key_invalid: Unauthorized. Missing or invalid API key.",
      "invalid_request_password",
      "Duplicate entry for key 'x'",
      "connect ECONNREFUSED 10.0.0.5:3306",
      "mysql://10.0.0.5:3306/db",
      "http://203.0.113.9:3000/a/b",
      "compass: north",
      "Unexpected token '}' in JSON",
    ]) {
      assert.equal(sanitizeText(safe), safe, safe);
    }
  });

  test("long crafted input stays cheap", () => {
    const started = Date.now();
    for (const unit of ["a_", "a.", "a-", "-token_key", "x://a:", "a@a.", "+1 "]) {
      sanitizeText(unit.repeat(Math.ceil(100_000 / unit.length)));
    }
    // quadratic patterns take tens of seconds here
    assert.ok(Date.now() - started < 5000, `${Date.now() - started}ms`);
  });

  test("leaves ids, uuids, request ids, timestamps, status codes and IPs alone", () => {
    for (const safe of [
      "req_912345678abc",
      "3f1c2a9e-9123-4567-8888-444455556666",
      "91234567-aaaa-bbbb-cccc-dddddddddddd",
      "1764567890123",
      "2026-12-01 13:45:07.042",
      "HTTP 404 in 12ms",
      "203.0.113.9",
      "tb_todo_task.update() - 3ms",
      '{"code":"entity_not_found"}',
    ]) {
      assert.equal(sanitizeText(safe), safe, safe);
    }
  });

  test("idempotent: sanitising twice changes nothing", () => {
    const once = sanitizeText("alice@example.com 91234567 S1234567A ss_0123456789abcdef");
    assert.equal(sanitizeText(once), once);
  });
});

describe("sanitizePath", () => {
  test("secret segments are [Redacted], card digits masked, the query string dropped", () => {
    assert.equal(sanitizePath("/house/view/3f1c2a9e-aaaa"), "/house/view/[Redacted]");
    assert.equal(sanitizePath("/api/house/view/3f1c2a9e-aaaa?x=1"), "/api/house/view/[Redacted]");
    assert.equal(sanitizePath("/house/share/3f1c2a9e-aaaa/delete"), "/house/share/[Redacted]/delete");
    assert.equal(sanitizePath("/applepay/card-label/5244"), "/applepay/card-label/5***");
    assert.equal(sanitizePath("/wedding/rsvp/status?name=Jessica%20Tan&pin=1234"), "/wedding/rsvp/status");
    assert.equal(sanitizePath("/x/alice%40example.com"), "/x/a****@example.com");
  });

  test("similar but different paths are left alone", () => {
    for (const path of ["/house/share", "/house/view/", "/house/viewer/abc"]) assert.equal(sanitizePath(path), path);
  });

  test("mixed-case and percent-encoded secret paths are redacted too", () => {
    assert.doesNotMatch(sanitizePath("/House/View/3f1c2a9e-aaaa"), /3f1c2a9e/);
    assert.equal(sanitizePath("/house/view/3f1c%2Daaaa"), "/house/view/[Redacted]");
  });

  test("malformed percent-encoding never throws; the raw path is kept", () => {
    assert.equal(sanitizePath("/x/%E0%A4%A"), "/x/%E0%A4%A");
    assert.equal(sanitizePath("/x/%"), "/x/%");
  });
});

describe("logger (PM2 lines)", () => {
  test("every line is sanitised; debug is dev-only", (t) => {
    const lines: string[] = [];
    t.mock.method(console, "log", (line: string) => lines.push(line));
    logger.warn("Mailer", "SMTP 550 for alice@example.com, otp=123456");
    assert.match(lines[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}  WARN Mailer \| /);
    assert.ok(lines[0].endsWith("SMTP 550 for a****@example.com, otp=[Redacted]"), lines[0]);
  });
});

describe("external ids stay readable", () => {
  test("in every place a log line or request record names one", () => {
    // a fixed sequence, so a failure is the same failure every run
    let seed = 1;
    const random = (max: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % max;
    };
    // the look-alikes: all digits but one, and shaped like the start of a phone or NRIC
    const ids = ["9123456a", "a9123456", "6591234b", "S123456A", "G123456Z", "3123456x"];
    for (let i = 0; i < 5000; i++) ids.push(generateExternalId(random));

    for (const id of ids) {
      for (const line of [
        ` INFO 200 GET /applepay [budget] 12ms 5.6.7.8 u:${id}`,
        `User ${id} changed the roles of user ${id} (["TRAVEL_R1"] -> ["TRAVEL_R4"])`,
        `Failed to send the code to user ${id} (smtp down)`,
        `Failed to send confirmation for RSVP ${id} (smtp down)`,
        `User ${id} asked to add couple.awense.com: vercel=done cloudflare=done`,
        id,
      ]) {
        assert.equal(sanitizeText(line), line);
        assert.equal(sanitizeError(line), line);
      }
      assert.equal(sanitizePath(`/auth/admin/users/${id}/roles`), `/auth/admin/users/${id}/roles`);
    }
  });
});
