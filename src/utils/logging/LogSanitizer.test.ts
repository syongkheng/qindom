import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { REDACTED, maskEmail, maskNric, maskTail, sanitizePath, sanitizeText } from "./LogSanitizer.js";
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

  test("couple site slugs, custom domains and invite or pass codes never reach a log line", () => {
    assert.equal(sanitizePath("/couple-site/sites/amy-and-ben"), "/couple-site/sites/[Redacted]");
    assert.equal(sanitizePath("/couple-site/sites/amy-and-ben/rsvp"), "/couple-site/sites/[Redacted]/rsvp");
    assert.equal(
      sanitizePath("/couple-site/sites/amy-and-ben/invites/ABCD2345"),
      "/couple-site/sites/[Redacted]/invites/[Redacted]",
    );
    assert.equal(
      sanitizePath("/couple-site/sites/Amy-And-Ben/passes/ABCD2345"),
      "/couple-site/sites/[Redacted]/passes/[Redacted]",
    );
    assert.equal(sanitizePath("/couple-site/sites/by-domain/amyandben.com"), "/couple-site/sites/by-domain/[Redacted]");
    assert.equal(sanitizePath("/couple-site/interest"), "/couple-site/interest");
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
    t.mock.method(console, "warn", (line: string) => lines.push(line));
    logger.warn("Mailer", "SMTP 550 for alice@example.com, otp=123456");
    assert.match(lines[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \| WARN  \| Mailer {25}\| /);
    assert.ok(lines[0].endsWith("SMTP 550 for a****@example.com, otp=[Redacted]"), lines[0]);
  });
});

describe("station token header", () => {
  test("x-station-token values are redacted wherever they appear in text", () => {
    const out = sanitizeText("headers: x-station-token: AbCdEf0123456789_-xyz, accept: json");
    assert.ok(!out.includes("AbCdEf0123456789"), out);
  });
});
