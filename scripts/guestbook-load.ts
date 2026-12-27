/**
 * Load test of the guestbook's room view: the real socket layer and relay on a bare server, with the
 * service (auth and snapshot) stubbed. No database, no env file, nothing outside this computer.
 *
 *   node --import tsx scripts/guestbook-load.ts [seconds] [phones] [share of guests moving, 0 to 1]
 *
 * The clients (one pretend wall and the phones) run in a child process, so the server's CPU, memory and
 * event-loop lag are measured on their own. Some phones stop reading after their first picture.
 */
import { fork } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { GuestbookRelay, type GuestbookSocket } from "../src/guestbook/Guestbook.relay.js";
import {
  attachGuestbookWebSockets,
  GUESTBOOK_WS_PHONE_PATH,
  GUESTBOOK_WS_WALL_PATH,
} from "../src/guestbook/Guestbook.ws.js";

const ORIGIN = "http://load.test";
const REPORT_MS = 250;
const HEARTBEAT_MS = 5000;
const STALLED = 10;
/** A phone pressing an arrow, as the controller does while it is held. */
const PRESS_MS = 250;

interface Scenario {
  phones: number;
  /** The share of guests who have moved in each report. */
  moving: number;
  label: string;
}

const SCENARIOS: Scenario[] = [
  { phones: 150, moving: 0.2, label: "a party: a fifth of the guests moving" },
  { phones: 150, moving: 1, label: "worst case: everyone moving at once" },
  { phones: 300, moving: 0.2, label: "a party: a fifth of the guests moving" },
  { phones: 300, moving: 1, label: "worst case: everyone moving at once" },
];

interface ClientReport {
  /** Bytes a phone that reads was sent, on average, over the measured time. */
  bytes: number;
  /** The size of one full picture. */
  full: number;
  wallBytes: number;
  wallReceived: number;
}

// ── clients (child process) ──

async function clients(url: string, { phones, moving }: Scenario, ms: number): Promise<ClientReport> {
  const open = async (path: string) => {
    const ws = new WebSocket(url + path, { origin: ORIGIN });
    await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
    return ws;
  };
  const report: ClientReport = { bytes: 0, full: 0, wallBytes: 0, wallReceived: 0 };
  let measuring = false;

  const wall = await open(GUESTBOOK_WS_WALL_PATH);
  let tick = 0;
  let timer: NodeJS.Timeout | undefined;
  const say = (frame: object) => {
    const text = JSON.stringify({ type: "scene", v: 1, ...frame });
    if (measuring) report.wallBytes += text.length;
    wall.send(text);
  };
  const position = (i: number) => [i + 1, (i * 37 + tick * 29) % 10_000, (i * 91 + tick * 17) % 10_000];
  const notes = () => [0, 1, 2].map((i) => [((Math.floor(tick / 40) + i) % 30) + 1, 0, 9000]);
  wall.on("message", (data) => {
    const message = JSON.parse(data.toString());
    if (message.type === "action" && measuring) report.wallReceived++;
    if (message.type !== "report") return;
    clearInterval(timer);
    if (!message.on) return;
    say({
      full: true,
      size: [1920, 1080],
      p: Array.from({ length: phones }, (_, i) => position(i)),
      moment: ["", 0, 0],
      evening: false,
      notes: notes(),
    });
    let next = 0;
    let beat = performance.now();
    timer = setInterval(() => {
      tick++;
      const count = Math.round(phones * moving);
      const p = Array.from({ length: count }, (_, i) => position((next + i) % phones));
      next = (next + count) % phones;
      if (p.length) say({ p, ...(tick % 40 === 0 ? { notes: notes() } : {}) });
      else if (performance.now() - beat >= HEARTBEAT_MS) say({});
      else return;
      beat = performance.now();
    }, REPORT_MS);
  });
  wall.send(JSON.stringify({ type: "auth", key: "wall", screen: "load" }));

  const received = new Array<number>(phones).fill(0);
  const sockets: WebSocket[] = [];
  const pressing: NodeJS.Timeout[] = [];
  let pictures = 0;
  for (let i = 0; i < phones; i++) {
    const ws = await open(GUESTBOOK_WS_PHONE_PATH);
    sockets.push(ws);
    ws.on("message", (data: Buffer) => {
      // the frame's own header, too
      if (measuring) received[i]! += data.length + (data.length > 125 ? 4 : 2);
      const head = data.subarray(0, 40).toString();
      if (head.startsWith('{"type":"ready"')) ws.send(JSON.stringify({ type: "watch", on: true }));
      else if (head.startsWith('{"type":"room","full":true')) {
        report.full = data.length;
        pictures++;
        // the first few stop reading: a phone in a pocket on a poor network
        if (i < STALLED) ws.pause();
      }
    });
    ws.send(JSON.stringify({ type: "auth", token: String(i + 1) }));
    // one in ten is walking their character about
    if (i >= STALLED && i % 10 === 0) {
      pressing.push(setInterval(() => ws.send(JSON.stringify({ type: "action", action: "left" })), PRESS_MS));
    }
  }
  while (pictures < phones) await new Promise((resolve) => setTimeout(resolve, 50));
  process.send!("ready");
  measuring = true;
  await new Promise((resolve) => setTimeout(resolve, ms));
  measuring = false;
  clearInterval(timer);
  pressing.forEach(clearInterval);
  const readers = received.slice(STALLED);
  report.bytes = readers.reduce((sum, n) => sum + n, 0) / readers.length;
  for (const ws of [...sockets, wall]) ws.terminate();
  return report;
}

// ── server (parent process) ──

async function run(scenario: Scenario, ms: number) {
  const { phones } = scenario;
  const guests = Array.from({ length: phones }, (_, i) => ({
    id: i + 1,
    nickname: `Guest number ${i + 1}`,
    avatar: {
      hair: "ponytail",
      top: "tshirt",
      bottom: "trousers",
      accessory: "glasses",
      skinColor: "#f1c7a3",
      hairColor: "#1c1716",
      topColor: "#3b5ba9",
      bottomColor: "#2a2a33",
    } as const,
  }));
  const messages = Array.from({ length: 30 }, (_, i) => ({
    id: i + 1,
    guestId: i + 1,
    publicText: "Wishing you a lifetime of love and laughter together.",
    createdAt: 0,
  }));

  /** Counts what the server does to the phones' sockets. */
  const seen = { sockets: [] as GuestbookSocket[], terminated: 0, fulls: 0, mostBuffered: 0 };
  class CountingRelay extends GuestbookRelay {
    override addPhone(socket: GuestbookSocket, eventId: number, guestId: number) {
      seen.sockets.push(socket);
      const send = socket.send.bind(socket);
      socket.send = (text) => {
        if (text.startsWith('{"type":"room","full":true')) seen.fulls++;
        send(text);
      };
      const terminate = socket.terminate?.bind(socket);
      socket.terminate = () => {
        seen.terminated++;
        terminate?.();
      };
      return super.addPhone(socket, eventId, guestId);
    }
  }

  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const sockets = attachGuestbookWebSockets(server, {
    service: {
      authenticateGuest: async (token: string) => ({ eventId: 1, guestId: Number(token) }),
      authenticateWall: async () => ({ id: 1 }) as never,
      wallSnapshot: async () => ({
        title: "Load test",
        tableCount: 15,
        isOpen: true,
        isPaused: false,
        guests,
        messages,
      }),
    },
    relay: new CountingRelay(),
    allowedOrigins: [ORIGIN],
    upgradeLimiter: { allow: () => true },
  });

  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const rssBefore = process.memoryUsage().rss;
  const child = fork(fileURLToPath(import.meta.url), ["client", url, JSON.stringify(scenario), String(ms)], {
    execArgv: ["--import", "tsx"],
  });
  const lag = monitorEventLoopDelay({ resolution: 10 });
  let cpu = process.cpuUsage();
  let started = 0;
  let rss = 0;
  const sample = setInterval(() => {
    rss = Math.max(rss, process.memoryUsage().rss);
    for (const socket of seen.sockets) seen.mostBuffered = Math.max(seen.mostBuffered, socket.bufferedAmount);
  }, 200);
  const report = await new Promise<ClientReport>((resolve, reject) => {
    child.on("message", (message) => {
      if (message === "ready") {
        lag.enable();
        cpu = process.cpuUsage();
        started = performance.now();
      } else resolve(message as ClientReport);
    });
    child.on("exit", (code) => code && reject(new Error(`clients exited with ${code}`)));
  });
  const used = process.cpuUsage(cpu);
  const elapsed = performance.now() - started;
  lag.disable();
  clearInterval(sample);
  // before closing, which disconnects everyone
  const { terminated, fulls, mostBuffered } = seen;
  sockets.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));

  const perSecond = report.bytes / (ms / 1000);
  const mb = (bytes: number) => (bytes / 1024 / 1024).toFixed(1);
  const percent = (((used.user + used.system) / 1000 / elapsed) * 100).toFixed(1);
  console.log(`\n${phones} phones, ${scenario.label}`);
  console.log(`  full picture              ${(report.full / 1024).toFixed(1)} KB`);
  console.log(`  to each phone             ${(perSecond / 1024).toFixed(2)} KB/s = ${mb(perSecond * 3600)} MB/hour`);
  console.log(`  all ${phones} watching, 4 hours   ${((perSecond * 3600 * 4 * phones) / 1024 ** 3).toFixed(2)} GB out`);
  console.log(`  from the wall             ${(report.wallBytes / (ms / 1000) / 1024).toFixed(2)} KB/s`);
  console.log(`  presses reaching the wall ${Math.round(report.wallReceived / (ms / 1000))}/s`);
  console.log(
    `  event-loop lag            p50 ${(lag.percentile(50) / 1e6).toFixed(1)} ms, p99 ${(lag.percentile(99) / 1e6).toFixed(1)} ms, max ${(lag.max / 1e6).toFixed(1)} ms (10 ms is the sampling step)`,
  );
  console.log(`  server CPU                ${percent}% of one core`);
  console.log(`  server memory             ${mb(rss)} MB (${mb(rss - rssBefore)} MB above idle)`);
  console.log(
    `  ${STALLED} phones not reading     most waiting ${(mostBuffered / 1024).toFixed(0)} KB, ${terminated} disconnected, ${fulls - phones} extra full pictures`,
  );
}

async function main() {
  const [role, url, scenario, ms] = process.argv.slice(2);
  if (role === "client") {
    const report = await clients(url!, JSON.parse(scenario!) as Scenario, Number(ms));
    process.send!(report);
    process.disconnect();
    return;
  }
  // here the arguments are [seconds] [phones] [moving]
  const seconds = Number(role) || 30;
  const custom = url ? [{ phones: Number(url), moving: Number(scenario ?? 1), label: "as asked" }] : null;
  console.log(`Each scenario is measured for ${seconds} s.`);
  for (const each of custom ?? SCENARIOS) await run(each, seconds * 1000);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
