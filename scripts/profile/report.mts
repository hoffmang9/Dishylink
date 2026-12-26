// One column per run, so a change is read as before against after.

import { readFileSync } from "node:fs";
import { basename, join } from "node:path";

interface Sample {
  atMs: number;
  processes: {
    type: string;
    cpuPercent: number;
    wakeupsPerSecond: number;
    workingSetMB: number;
  }[];
  loop: { utilization: number; p99Ms: number; maxMs: number; gcMs: number };
  main: { heapUsedMB: number; retainedMB?: number };
  renderer?: {
    heapUsedMB: number;
    retainedMB?: number;
    nodes: number;
    listeners: number;
    scriptS: number;
    layoutS: number;
    taskS: number;
  };
}

const mean = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / (values.length || 1);
const last = (values: number[]) => values[values.length - 1];

/** Least-squares growth per minute: what a leak shows up as once garbage is gone. */
function slopePerMinute(points: { atMs: number; value: number }[]): number {
  if (points.length < 3) return NaN;
  const meanT = mean(points.map((p) => p.atMs));
  const meanV = mean(points.map((p) => p.value));
  const spread = points.reduce((sum, p) => sum + (p.atMs - meanT) ** 2, 0);
  return (
    (points.reduce((sum, p) => sum + (p.atMs - meanT) * (p.value - meanV), 0) / spread) * 60_000
  );
}

function summarize(directory: string): Record<string, string> {
  const { startedAtMs } = JSON.parse(readFileSync(join(directory, "run.json"), "utf8"));
  const samples = readFileSync(join(directory, "samples.ndjson"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Sample)
    .filter((sample) => sample.atMs > startedAtMs + 5_000);
  const rows: Record<string, string> = {};
  const put = (name: string, value: number, unit: string, digits = 1) => {
    if (Number.isFinite(value)) rows[name] = `${value.toFixed(digits)} ${unit}`;
  };

  const total = (pick: (p: Sample["processes"][number]) => number) =>
    samples.map((sample) => sample.processes.reduce((sum, p) => sum + pick(p), 0));
  put("CPU, all processes (of one core)", mean(total((p) => p.cpuPercent)), "%");
  const types = [...new Set(samples.flatMap((s) => s.processes.map((p) => p.type)))];
  for (const type of types)
    put(
      `  CPU ${type}`,
      mean(
        samples.map((s) =>
          mean(s.processes.filter((p) => p.type === type).map((p) => p.cpuPercent)),
        ),
      ),
      "%",
    );
  put("Memory, all processes (mean)", mean(total((p) => p.workingSetMB)), "MB", 0);
  put("Memory, all processes (peak)", Math.max(...total((p) => p.workingSetMB)), "MB", 0);
  for (const type of types) {
    const sizes = samples.map((s) =>
      s.processes.filter((p) => p.type === type).reduce((sum, p) => sum + p.workingSetMB, 0),
    );
    put(`  Memory ${type} (peak)`, Math.max(...sizes), "MB", 0);
  }
  put("Main loop stall, worst", Math.max(...samples.map((s) => s.loop.maxMs)), "ms", 0);
  put("Main GC", mean(samples.map((s) => s.loop.gcMs)) / 5, "ms/s");

  const retained = (pick: (s: Sample) => number | undefined) =>
    samples.flatMap((s) => {
      const value = pick(s);
      return value === undefined ? [] : [{ atMs: s.atMs, value }];
    });
  for (const [name, points] of [
    ["Main", retained((s) => s.main.retainedMB)],
    ["Window", retained((s) => s.renderer?.retainedMB)],
  ] as const) {
    if (points.length === 0) continue;
    put(`${name} heap after GC, last`, last(points.map((p) => p.value)), "MB");
    put(`${name} heap growth after GC`, slopePerMinute(points), "MB/min", 2);
  }

  const pages = samples.flatMap((s) => (s.renderer ? [{ atMs: s.atMs, ...s.renderer }] : []));
  if (pages.length > 1) {
    const seconds = (last(pages.map((p) => p.atMs)) - pages[0].atMs) / 1_000;
    const rate = (pick: (p: (typeof pages)[number]) => number) =>
      ((pick(pages[pages.length - 1]) - pick(pages[0])) / seconds) * 1_000;
    put(
      "Window script",
      rate((p) => p.scriptS),
      "ms/s",
    );
    put(
      "Window style + layout",
      rate((p) => p.layoutS),
      "ms/s",
    );
    put(
      "Window main thread",
      rate((p) => p.taskS),
      "ms/s",
    );
    put("Window DOM nodes, last", last(pages.map((p) => p.nodes)), "", 0);
    put("Window listeners, last", last(pages.map((p) => p.listeners)), "", 0);
  }
  return rows;
}

export function printReport(directories: string[]): void {
  const columns = directories.map((directory) => ({
    name: basename(directory),
    rows: summarize(directory),
  }));
  const names = [...new Set(columns.flatMap((column) => Object.keys(column.rows)))];
  console.log(["".padEnd(34), ...columns.map((c) => c.name.padStart(18))].join(""));
  for (const name of names)
    console.log(
      [name.padEnd(34), ...columns.map((c) => (c.rows[name] ?? "-").padStart(18))].join(""),
    );
}
