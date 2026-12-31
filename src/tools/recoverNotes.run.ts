/**
 * Wires the recovery to the real database, mail, terminal and file system, and closes them afterwards.
 * Imported only by `recoverNotes.ts`, after the env file is loaded.
 */
import fs from "fs";
import os from "os";
import path from "path";
import readline from "readline";
import { fileURLToPath } from "url";
import db, { closeDatabase } from "../config/db/mysql.js";
import { MailerUtilities } from "../utils/MailerUtilities.js";
import { GuestbookRecoveryService, RecoveryResult } from "../guestbook/GuestbookRecovery.service.js";
import type { ExportProofArgs, RecoverArgs } from "./recoverNotes.args.js";

/** The nearest folder above this file with a package.json: the repo here, /home/ubuntu/qindom on the server. */
function projectDir(): string {
  let folder = path.dirname(fileURLToPath(import.meta.url));
  while (!fs.existsSync(path.join(folder, "package.json")) && folder !== path.dirname(folder)) {
    folder = path.dirname(folder);
  }
  return folder;
}

/** Who is signed in to the server, and who they were before `sudo`. */
function osUser(): string | null {
  try {
    const { username } = os.userInfo();
    const { SUDO_USER } = process.env;
    return SUDO_USER ? `${username} (sudo from ${SUDO_USER})` : username;
  } catch {
    return null;
  }
}

/** Reads typed (or piped) lines; null once the input ends or on Ctrl-C. */
function createPrompt() {
  let terminal: readline.Interface | undefined;
  let lines: AsyncIterator<string> | undefined;
  return {
    async ask(question: string): Promise<string | null> {
      if (!terminal) {
        terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
        terminal.on("SIGINT", () => terminal!.close());
        lines = terminal[Symbol.asyncIterator]();
      }
      process.stdout.write(question);
      const next = await lines!.next();
      return next.done ? null : next.value;
    },
    close: () => terminal?.close(),
  };
}

export async function runRecoveryTool(args: RecoverArgs | ExportProofArgs): Promise<boolean> {
  const prompt = createPrompt();
  const service = new GuestbookRecoveryService(db, {
    sendMail: (mail) => MailerUtilities.sendMail(mail),
    prompt: prompt.ask,
    say: (line) => console.log(line),
    projectDir: projectDir(),
    osUser: osUser(),
  });
  try {
    const result: RecoveryResult =
      args.mode === "recover" ? await service.recover(args) : await service.exportProof(args);
    console.log(result.message);
    if (result.warning) console.error(`WARNING: ${result.warning}`);
    return result.ok;
  } finally {
    prompt.close();
    MailerUtilities.close();
    await closeDatabase();
  }
}
