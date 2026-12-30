// Run the profiling build of the desktop app under a known load, then report.
//
//   npm run build:profile
//   npm run profile:desktop -- --scenario dashboard --minutes 5 --label before
//   npm run profile:desktop -- --report before after
//
// Scenarios: `dashboard` leaves the window open and alone, `tray` closes it so only
// the recorder runs, `panels` opens and closes every panel and the sky view over
// and over, which is what shows a listener or a GL context that is never let go.
//
// The devices are stand-ins on loopback unless --real is passed, and the app runs
// on its own data directory either way.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Page } from "playwright-core";
import { printReport } from "./report.mts";
import { seedHistory } from "./seedHistory.mts";
import { startStandInDevices } from "./standInDevices.mts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    scenario: { type: "string", default: "dashboard" },
    minutes: { type: "string", default: "5" },
    label: { type: "string", default: "run" },
    real: { type: "boolean", default: false },
    report: { type: "boolean", default: false },
  },
});

const ROOT = resolve(".profile");
const DEBUG_PORT = 9_339;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

if (values.report) {
  printReport(positionals.map((label) => join(ROOT, label)));
  process.exit(0);
}
if (!existsSync("dist-electron/main.js")) throw new Error("run `npm run build:profile` first");

const runDir = join(ROOT, values.label);
// Shared between runs: it holds the orbital elements, which CelesTrak asks callers
// to fetch once and keep.
const userData = join(ROOT, "user-data");
rmSync(runDir, { recursive: true, force: true });
mkdirSync(runDir, { recursive: true });
await seedHistory(join(userData, "data"));

const devices = values.real ? null : await startStandInDevices();
const handlePath = "/SpaceX.API.Device.Device/Handle";
const electronPath = createRequire(import.meta.url)("electron") as unknown as string;
const app = spawn(
  electronPath,
  [
    ".",
    `--remote-debugging-port=${DEBUG_PORT}`,
    // A window behind another would be throttled, and the figures would depend on
    // what else is on screen.
    "--disable-backgrounding-occluded-windows",
    "--use-mock-keychain",
  ],
  {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      DISHYLINK_PROFILE_DIR: runDir,
      DISHYLINK_PROFILE_USER_DATA: userData,
      ...(devices && {
        DISH_ORIGIN: devices.dishOrigin,
        DISH_URL: devices.dishOrigin + handlePath,
        ROUTER_ORIGIN: devices.routerOrigin,
        ROUTER_URL: devices.routerOrigin + handlePath,
      }),
    },
  },
);
let log = "";
app.stdout.on("data", (chunk) => (log += chunk));
app.stderr.on("data", (chunk) => (log += chunk));
let exited = false;
app.on("exit", () => (exited = true));

async function openPage(): Promise<Page> {
  for (let attempt = 0; attempt < 60; attempt++) {
    await sleep(500);
    try {
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${DEBUG_PORT}`);
      const page = browser.contexts()[0]?.pages()[0];
      if (page) return page;
      await browser.close();
    } catch {
      // not listening yet
    }
  }
  throw new Error(`the app never opened a window\n${log}`);
}

/** Each toolbar destination in turn, opened for a moment and dismissed. */
async function cyclePanels(page: Page, untilMs: number): Promise<number> {
  let cycles = 0;
  const panels = ["Network", "Settings", "Data usage", "Alignment", "Speed test"];
  while (Date.now() < untilMs && !exited) {
    for (const name of panels) {
      await page.getByRole("button", { name, exact: true }).first().click({ timeout: 10_000 });
      await sleep(1_500);
      await page.keyboard.press("Escape");
      await sleep(500);
    }
    await page.evaluate(() => (location.hash = "satellite"));
    await sleep(2_000);
    await page.keyboard.press("Escape");
    await sleep(1_000);
    cycles++;
  }
  return cycles;
}

try {
  const page = await openPage();
  await page.waitForSelector("main", { timeout: 60_000 });
  await sleep(10_000);
  if (values.scenario !== "tray") await page.screenshot({ path: join(runDir, "screen.png") });
  if (devices) for (const key of Object.keys(devices.counts)) devices.counts[key] = 0;
  const startedAtMs = Date.now();
  const untilMs = startedAtMs + Number(values.minutes) * 60_000;
  let cycles: number | undefined;
  if (values.scenario === "panels") cycles = await cyclePanels(page, untilMs);
  else if (values.scenario === "tray") await page.close();
  // Halfway, so it is taken from the steady state and not from startup.
  while (Date.now() < (startedAtMs + untilMs) / 2 && !exited) await sleep(500);
  app.kill("SIGUSR2");
  while (Date.now() < untilMs && !exited) await sleep(500);
  if (values.scenario === "panels") await sleep(25_000);
  const seconds = (Date.now() - startedAtMs) / 1_000;
  const requestsPerMinute = Object.fromEntries(
    Object.entries(devices?.counts ?? {}).map(([key, count]) => [
      key,
      Math.round((count / seconds) * 600) / 10,
    ]),
  );
  writeFileSync(
    join(runDir, "run.json"),
    JSON.stringify({ ...values, startedAtMs, cycles, requestsPerMinute }, null, 2),
  );
} finally {
  app.kill("SIGTERM");
  writeFileSync(join(runDir, "app.log"), log);
  devices?.close();
}
if (existsSync(join(runDir, "run.json"))) {
  console.log(readFileSync(join(runDir, "run.json"), "utf8"));
  printReport([runDir]);
}
process.exit(0);
