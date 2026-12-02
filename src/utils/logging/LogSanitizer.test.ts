import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  REDACTED,
  maskEmail,
  maskName,
  maskNric,
  maskTail,
  sanitizePath,
  sanitizeStrings,
  sanitizeText,
  sanitizeValue,
} from "./LogSanitizer.js";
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

  test("maskName: first character of every word", () => {
    assert.equal(maskName("Jessica Tan"), "J****** T**");
    assert.equal(maskName("yongkheng"), "y********");
    assert.equal(maskName("  Ann  Lee "), "  A**  L** ");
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

describe("sanitizeValue (field names + patterns)", () => {
  test("personal fields are masked by kind; secrets are [Redacted]; IPs kept", () => {
    const input = {
      name: "Jessica Tan",
      username: "yongkheng",
      newUsername: "newname",
      email: "alice@example.com",
      collaboratorEmail: "bob@example.com",
      contactNumber: "+6591234567",
      nric: "S1234567A",
      paxNames: ["Ann Lee", "Bob"],
      message: "Hi, I'm Jessica, call me at 91234567",
      dietaryRestrictions: "no nuts",
      q: "21 Lower Kent Ridge Rd",
      lat: 1.352083,
      cardLast4: "5244",
      password: "hunter2",
      token: "abc",
      deviceToken: "abc",
      readKey: "rk_x",
      pairingCode: "123456",
      pin: "0420",
      challenge: "AB12CD",
      pfpPictureBlob: "data:image/png;base64,AAA",
      smsBody: "UOB card 5244 SGD 12.00 at SHOP",
      code: "123456",
      ipAddress: "203.0.113.9",
      status: "Ok",
    };
    assert.deepEqual(sanitizeValue(input), {
      name: "J****** T**",
      username: "y********",
      newUsername: "n******",
      email: "a****@example.com",
      collaboratorEmail: "b**@example.com",
      contactNumber: "+65912*****",
      nric: "*****567A",
      paxNames: ["A** L**", "B**"],
      message: "[Redacted 36 chars]",
      dietaryRestrictions: "[Redacted 7 chars]",
      q: "[Redacted 22 chars]",
      lat: "1.3*****",
      cardLast4: "5***",
      password: REDACTED,
      token: REDACTED,
      deviceToken: REDACTED,
      readKey: REDACTED,
      pairingCode: REDACTED,
      pin: REDACTED,
      challenge: REDACTED,
      pfpPictureBlob: REDACTED,
      smsBody: "[Redacted 31 chars]",
      code: REDACTED,
      ipAddress: "203.0.113.9",
      status: "Ok",
    });
  });

  test("nested objects and arrays, error codes kept, Buffers / circular refs handled, input untouched", () => {
    const guest = { name: "Ann", contactNumber: "81234567" };
    const input: Record<string, unknown> = {
      additionalGuestContact: [guest],
      data: { code: "entity_not_found", key: "todo" },
      file: Buffer.from("x"),
      when: new Date(0),
    };
    input.self = input;
    const out = sanitizeValue(input) as Record<string, unknown>;
    assert.deepEqual(out.additionalGuestContact, [{ name: "A**", contactNumber: "812*****" }]);
    assert.deepEqual(out.data, { code: "entity_not_found", key: "todo" });
    assert.equal(out.file, REDACTED);
    assert.equal(out.when, "1970-01-01T00:00:00.000Z");
    assert.equal(out.self, "[Circular]");
    assert.equal(guest.name, "Ann", "input not mutated");
  });

  test("unclassified strings still get the value patterns, and long ones are cut after redaction", () => {
    const out = sanitizeValue({ note2: "mail alice@example.com", body: "x ".repeat(400) }) as Record<string, string>;
    assert.equal(out.note2, "mail a****@example.com");
    assert.match(out.body, /… \(\+\d+ chars\)$/);
  });

  test("sanitizeStrings: caller-reduced data keeps its shape (patterns only)", () => {
    assert.deepEqual(sanitizeStrings({ message: "[11 chars]", email: "[19 chars]", consent: true }), {
      message: "[11 chars]",
      email: "[19 chars]",
      consent: true,
    });
  });
});

describe("sanitizePath", () => {
  test("capability segments are [Redacted]; card digits masked; query by field name", () => {
    assert.equal(sanitizePath("/house/view/3f1c2a9e-aaaa"), "/house/view/[Redacted]");
    assert.equal(sanitizePath("/house/share/3f1c2a9e-aaaa/delete"), "/house/share/[Redacted]/delete");
    assert.equal(sanitizePath("/house/share"), "/house/share");
    assert.equal(sanitizePath("/itinerary/v/AB12CD34"), "/itinerary/v/[Redacted]");
    assert.equal(sanitizePath("/applepay/card-label/5244"), "/applepay/card-label/5***");
    assert.equal(
      sanitizePath("/wedding/rsvp/status?name=Jessica%20Tan&pin=1234&page=2"),
      "/wedding/rsvp/status?name=J******+T**&pin=%5BRedacted%5D&page=2",
    );
    assert.equal(sanitizePath("/geocode?q=21%20Lower%20Kent%20Ridge"), "/geocode?q=%5BRedacted+19+chars%5D");
    assert.equal(sanitizePath("/x/alice%40example.com"), "/x/a****@example.com");
    assert.equal(sanitizePath("/todo/abc/update"), "/todo/abc/update");
  });
});

describe("sanitizePath edge cases", () => {
  test("a capability segment is redacted under any mount prefix and before a query string", () => {
    assert.equal(sanitizePath("/api/house/view/3f1c2a9e-aaaa"), "/api/house/view/[Redacted]");
    assert.equal(sanitizePath("/house/view/3f1c2a9e-aaaa?x=1"), "/house/view/[Redacted]?x=1");
    assert.equal(sanitizePath("/itinerary/v/AB12CD34/"), "/itinerary/v/[Redacted]/");
  });

  test("similar but different paths are left alone (no empty or partial-prefix matches)", () => {
    assert.equal(sanitizePath("/house/view/"), "/house/view/");
    assert.equal(sanitizePath("/house/viewer/abc"), "/house/viewer/abc");
    assert.equal(sanitizePath("/itinerary/vx/AB12CD34"), "/itinerary/vx/AB12CD34");
  });

  test("Express routes paths case-insensitively, so mixed-case capability paths are redacted too", () => {
    // GET /House/View/<token> and /ITINERARY/V/<code> reach the same public handlers.
    assert.doesNotMatch(sanitizePath("/House/View/3f1c2a9e-aaaa"), /3f1c2a9e-aaaa/);
    assert.doesNotMatch(sanitizePath("/ITINERARY/V/AB12CD34"), /AB12CD34/);
  });

  test("a percent-encoded capability segment is decoded before redaction", () => {
    assert.equal(sanitizePath("/house/view/3f1c%2Daaaa"), "/house/view/[Redacted]");
  });

  test("malformed percent-encoding never throws; the raw path is kept", () => {
    assert.equal(sanitizePath("/x/%E0%A4%A"), "/x/%E0%A4%A");
    assert.equal(sanitizePath("/x/%"), "/x/%");
  });

  test("query: empty query dropped, empty values kept, repeated keys kept, field names case-insensitive", () => {
    assert.equal(sanitizePath("/x?"), "/x");
    assert.equal(sanitizePath("/x?pin="), "/x?pin=");
    assert.equal(sanitizePath("/x?a=1&a=2"), "/x?a=1&a=2");
    assert.equal(
      sanitizePath("/x?password=hunter2&Password=x&token=abc"),
      "/x?password=%5BRedacted%5D&Password=%5BRedacted%5D&token=%5BRedacted%5D",
    );
    assert.equal(sanitizePath("/x?email=bob%40example.com"), "/x?email=b**%40example.com");
    assert.equal(sanitizePath("/x?nric=S1234567D"), "/x?nric=*****567D");
  });

  test("idempotent: sanitising an already sanitised path changes nothing", () => {
    for (const url of [
      "/house/view/3f1c2a9e-aaaa",
      "/applepay/card-label/5244",
      "/wedding/rsvp/status?name=Jessica%20Tan&pin=1234&page=2",
      "/x/alice%40example.com",
    ]) {
      const once = sanitizePath(url);
      assert.equal(sanitizePath(once), once, url);
    }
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
