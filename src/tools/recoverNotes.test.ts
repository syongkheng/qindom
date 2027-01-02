import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRecoveryArgs } from "./recoverNotes.args.js";

const RECOVER = ["--event", "3", "--admin", "Adm1nAbc", "--reason", "why", "--proof", "p.jpg", "--out", "n.csv"];

describe("recovery tool command line", () => {
  test("reads a recovery and a proof export", () => {
    assert.deepEqual(parseRecoveryArgs(RECOVER), {
      mode: "recover",
      eventId: "3",
      adminId: "Adm1nAbc",
      reason: "why",
      proofPath: "p.jpg",
      outPath: "n.csv",
    });
    assert.deepEqual(parseRecoveryArgs(["--export-proof=abc", "--admin", "A", "--reason", "r", "--out", "o"]), {
      mode: "export-proof",
      sourceRequestId: "abc",
      adminId: "A",
      reason: "r",
      outPath: "o",
    });
    assert.equal(parseRecoveryArgs(["-h"]).mode, "help");
  });

  test("says what is wrong", () => {
    for (const argv of [
      [],
      ["--event", "3"],
      [...RECOVER, "--code", "123456"],
      [...RECOVER, "extra"],
      [...RECOVER, "--export-proof", "x"],
    ]) {
      assert.equal(parseRecoveryArgs(argv).mode, "usage-error", argv.join(" "));
    }
  });

  test("--help and a wrong command run without any settings, from an empty folder", () => {
    const empty = mkdtempSync(join(tmpdir(), "recovery-cli-"));
    try {
      const run = (args: string[]) =>
        spawnSync(
          process.execPath,
          [
            "--import",
            import.meta.resolve("tsx"),
            fileURLToPath(new URL("./recoverNotes.ts", import.meta.url)),
            ...args,
          ],
          { cwd: empty, encoding: "utf8", env: { PATH: process.env.PATH } },
        );
      const help = run(["--help"]);
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /--event[\s\S]*--admin[\s\S]*--reason[\s\S]*--proof[\s\S]*--out/);
      const wrong = run(["--event", "1"]);
      assert.equal(wrong.status, 2);
      assert.match(wrong.stderr, /Missing: --admin/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
