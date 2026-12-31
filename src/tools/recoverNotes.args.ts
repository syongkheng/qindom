import { parseArgs } from "node:util";

// The recovery tool's command line. No imports of the app: `--help` and a wrong command load no settings.

export const USAGE = `Recover a couple's secret notes, with their consent. Every run is recorded and the couple are told.

On the server, from the project folder:

  NODE_ENV=prd node src/tools/recoverNotes.js --event <id> --admin <user id> \\
    --reason "<why>" --proof <consent.jpg|.png|.pdf> --out <new file.csv>

Get an earlier run's proof of consent back:

  NODE_ENV=prd node src/tools/recoverNotes.js --export-proof <reference> --admin <user id> \\
    --reason "<why>" --out <new file>

  --event         the guestbook's id
  --admin         the 8-character user id of your own owner account; a code is emailed to it
  --reason        why this is being done (at least 15 characters; kept in the audit)
  --proof         the couple's consent: a JPEG, PNG or PDF of at most 5 MB (kept, encrypted)
  --out           where to write; a file that doesn't exist yet, outside the project folder
  --export-proof  the reference of an earlier run
  --help          this text

See src/tools/README.md.`;

export interface RecoverArgs {
  mode: "recover";
  eventId: string;
  adminId: string;
  reason: string;
  proofPath: string;
  outPath: string;
}

export interface ExportProofArgs {
  mode: "export-proof";
  sourceRequestId: string;
  adminId: string;
  reason: string;
  outPath: string;
}

export type ToolArgs = RecoverArgs | ExportProofArgs | { mode: "help" } | { mode: "usage-error"; problem: string };

const OPTIONS = {
  event: { type: "string" },
  admin: { type: "string" },
  reason: { type: "string" },
  proof: { type: "string" },
  out: { type: "string" },
  "export-proof": { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

const problem = (text: string): ToolArgs => ({ mode: "usage-error", problem: text });

export function parseRecoveryArgs(argv: string[]): ToolArgs {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: OPTIONS, strict: true, allowPositionals: false }));
  } catch (error) {
    return problem((error as Error).message);
  }
  if (values.help) return { mode: "help" };

  const exporting = values["export-proof"] !== undefined;
  const needed = exporting
    ? (["admin", "reason", "out"] as const)
    : (["event", "admin", "reason", "proof", "out"] as const);
  const missing = needed.filter((name) => !values[name]);
  if (missing.length > 0) return problem(`Missing: ${missing.map((name) => `--${name}`).join(", ")}`);
  if (exporting && (values.event !== undefined || values.proof !== undefined)) {
    return problem("--export-proof takes no --event or --proof.");
  }

  const common = { adminId: values.admin!, reason: values.reason!, outPath: values.out! };
  return exporting
    ? { mode: "export-proof", sourceRequestId: values["export-proof"]!, ...common }
    : { mode: "recover", eventId: values.event!, proofPath: values.proof!, ...common };
}
