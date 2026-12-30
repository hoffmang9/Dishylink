// CPU and memory profiling for a debug build (`npm run profile:desktop`).
//
// Compiled out of every other build: the one import of this module sits behind
// __PROFILE__, which vite.config.ts sets only under DISHYLINK_PROFILE_BUILD=1.
//
// What it records is chosen to tell three things apart that look alike in a task
// manager: work (CPU, event-loop delay), garbage (heap that a collection gives
// back) and a leak (heap that survives one). So beside the ordinary samples it
// forces a collection once a minute and records what was left standing, and only
// that series is worth fitting a slope to.

import { app, type BrowserWindow } from "electron";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay, performance, PerformanceObserver } from "node:perf_hooks";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

const SAMPLE_MS = 5_000;
/** Samples between forced collections. Rare enough not to be the load measured. */
const COLLECT_EVERY = 12;
const CPU_PROFILE_MS = 20_000;

const megabytes = (bytes: number) => Math.round((bytes / 1_048_576) * 100) / 100;

/** `--expose-gc` without a launch flag: V8 reads it when a context is created. */
function exposeGc(): () => void {
  setFlagsFromString("--expose-gc");
  return runInNewContext("gc") as () => void;
}

type Metrics = Record<string, number>;

/**
 * The window read over the DevTools protocol, so nothing has to be added to the
 * page and the page cannot tell it is being measured.
 */
async function readRenderer(window: BrowserWindow, collect: boolean): Promise<Metrics | null> {
  const { debugger: devtools } = window.webContents;
  try {
    if (!devtools.isAttached()) {
      devtools.attach("1.3");
      await devtools.sendCommand("Performance.enable");
    }
    if (collect) await devtools.sendCommand("HeapProfiler.collectGarbage");
    const { metrics } = (await devtools.sendCommand("Performance.getMetrics")) as {
      metrics: { name: string; value: number }[];
    };
    return Object.fromEntries(metrics.map(({ name, value }) => [name, value]));
  } catch {
    return null; // the window closed under the request
  }
}

/** Both sides at once, so a slow frame and what main was doing then line up. */
async function captureCpuProfiles(directory: string, window: BrowserWindow | null): Promise<void> {
  const stamp = Date.now();
  const session = new Session();
  session.connect();
  await session.post("Profiler.enable");
  await session.post("Profiler.start");
  const devtools = window?.webContents.debugger;
  if (devtools?.isAttached()) {
    await devtools.sendCommand("Profiler.enable");
    await devtools.sendCommand("Profiler.start");
  }
  await new Promise((resolve) => setTimeout(resolve, CPU_PROFILE_MS));
  const { profile } = await session.post("Profiler.stop");
  session.disconnect();
  writeFileSync(join(directory, `main-${stamp}.cpuprofile`), JSON.stringify(profile));
  if (devtools?.isAttached()) {
    const renderer = (await devtools.sendCommand("Profiler.stop")) as { profile: unknown };
    writeFileSync(
      join(directory, `renderer-${stamp}.cpuprofile`),
      JSON.stringify(renderer.profile),
    );
  }
}

/**
 * Sample until the app quits: one JSON line every five seconds in
 * `<directory>/samples.ndjson`, plus a pair of CPU profiles on each SIGUSR2.
 */
export function startProfiler(directory: string, currentWindow: () => BrowserWindow | null): void {
  mkdirSync(directory, { recursive: true });
  const output = join(directory, "samples.ndjson");
  const gc = exposeGc();
  const loopDelay = monitorEventLoopDelay({ resolution: 10 });
  loopDelay.enable();
  let gcMs = 0;
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) gcMs += entry.duration;
  }).observe({ entryTypes: ["gc"] });

  let lastUtilization = performance.eventLoopUtilization();
  let ticks = 0;
  // Discarded: each reading's CPU share is measured since the one before it.
  app.getAppMetrics();

  const sample = async () => {
    const collect = ticks++ % COLLECT_EVERY === 0;
    // Read before the forced collection, which would otherwise be billed to the app.
    const processes = app.getAppMetrics().map((metric) => ({
      type: metric.name ?? metric.type,
      // Of one core, as Activity Monitor and top count it. Electron reports a share
      // of the whole machine, which makes a busy thread look like a rounding error.
      cpuPercent: Math.round(metric.cpu.percentCPUUsage * availableParallelism() * 10) / 10,
      wakeupsPerSecond: metric.cpu.idleWakeupsPerSecond,
      workingSetMB: Math.round(metric.memory.workingSetSize / 10.24) / 100,
    }));
    const utilization = performance.eventLoopUtilization();
    const loop = {
      utilization: performance.eventLoopUtilization(utilization, lastUtilization).utilization,
      p99Ms: loopDelay.percentile(99) / 1e6,
      maxMs: loopDelay.max / 1e6,
      gcMs: Math.round(gcMs * 10) / 10,
    };
    const memory = process.memoryUsage();
    if (collect) gc();
    const window = currentWindow();
    const renderer = window ? await readRenderer(window, collect) : null;
    const row = {
      atMs: Date.now(),
      uptimeS: Math.round(process.uptime()),
      processes,
      loop,
      main: {
        rssMB: megabytes(memory.rss),
        heapUsedMB: megabytes(memory.heapUsed),
        externalMB: megabytes(memory.external),
        ...(collect ? { retainedMB: megabytes(process.memoryUsage().heapUsed) } : {}),
      },
      ...(renderer
        ? {
            renderer: {
              heapUsedMB: megabytes(renderer.JSHeapUsedSize),
              ...(collect ? { retainedMB: megabytes(renderer.JSHeapUsedSize) } : {}),
              nodes: renderer.Nodes,
              listeners: renderer.JSEventListeners,
              // Cumulative seconds since the page loaded.
              scriptS: renderer.ScriptDuration,
              layoutS: renderer.LayoutDuration + renderer.RecalcStyleDuration,
              taskS: renderer.TaskDuration,
            },
          }
        : {}),
    };
    appendFileSync(output, `${JSON.stringify(row)}\n`);
    lastUtilization = performance.eventLoopUtilization();
    loopDelay.reset();
    gcMs = 0;
  };

  setInterval(() => void sample(), SAMPLE_MS);

  let capturing = false;
  process.on("SIGUSR2", () => {
    if (capturing) return;
    capturing = true;
    void captureCpuProfiles(directory, currentWindow()).finally(() => {
      capturing = false;
    });
  });
}
