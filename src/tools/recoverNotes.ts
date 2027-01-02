/**
 * Break-glass recovery of a couple's secret notes, run by hand on the server (see README.md beside this file).
 * Nothing over HTTP or Telegram reaches it. Only the argument parser is imported up front, so that `--help` and
 * a wrong command load no settings and connect to nothing.
 */
import { parseRecoveryArgs, USAGE } from "./recoverNotes.args.js";

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

async function main(argv: string[]): Promise<number> {
  const args = parseRecoveryArgs(argv);
  if (args.mode === "help") {
    console.log(USAGE);
    return EXIT_OK;
  }
  if (args.mode === "usage-error") {
    console.error(`${args.problem}\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  // the server's way (`index.ts`): the env file before any module that reads it
  const { ENV_FILE } = await import("../config/loadEnv.js");
  if (!process.env.DB_URL) {
    console.error(`No database settings in ${ENV_FILE}. On the server: NODE_ENV=prd, from the project folder.`);
    return EXIT_FAILED;
  }
  const { runRecoveryTool } = await import("./recoverNotes.run.js");
  return (await runRecoveryTool(args)) ? EXIT_OK : EXIT_FAILED;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch(async (error: unknown) => {
    const { sanitizeText } = await import("../utils/logging/LogSanitizer.js");
    console.error(`Stopped: ${sanitizeText(error instanceof Error ? error.message : String(error))}`);
    process.exitCode = EXIT_FAILED;
  });
