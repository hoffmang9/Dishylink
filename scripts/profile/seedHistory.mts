// The recordings of someone who has run the app all year.
//
// A fresh data directory profiles the one day nobody complains about. The costs
// that matter grow with what has been recorded, so a run starts from a full one:
// every minute of the calendar year so far, six hours of samples, and half an hour
// of per-second readings for every device.

import { createWriteStream, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { CLIENT_COUNT } from "./standInDevices.mts";

const wave = (t: number, period: number) => 0.5 + 0.5 * Math.sin((2 * Math.PI * t) / period);

async function writeRows(path: string, rows: Iterable<unknown>): Promise<void> {
  const stream = createWriteStream(path);
  for (const row of rows)
    if (!stream.write(`${JSON.stringify(row)}\n`)) await once(stream, "drain");
  stream.end();
  await once(stream, "finish");
}

export async function seedHistory(dataDir: string): Promise<void> {
  rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });
  const nowMs = Date.now();
  const thisMinute = Math.floor(nowMs / 60_000) * 60;
  const yearStart = Math.ceil(new Date(new Date().getFullYear(), 0, 1).getTime() / 60_000) * 60;

  function* energy() {
    for (let minute = yearStart; minute < thisMinute; minute += 60)
      yield {
        minute,
        wattSeconds: 3_600 + 1_200 * wave(minute, 7_200),
        samples: 60,
        downlinkBits: 1.2e9 * wave(minute, 5_400),
        uplinkBits: 1.8e8 * wave(minute, 3_600),
      };
  }
  function* latency() {
    const bins = [0, 0, 24, 30, 4, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (let minute = yearStart; minute < thisMinute; minute += 60) {
      const sumMs = 1_800 + 200 * wave(minute, 4_800);
      const source = { count: 60, sumMs, sumSqMs: sumMs * 31, minMs: 22.5, maxMs: 55.25, bins };
      yield { minute, samples: 60, dish: source, router: source, dropSum: 0.1, dropCount: 60 };
    }
  }
  await writeRows(join(dataDir, "energy.ndjson"), energy());
  await writeRows(join(dataDir, "latency.ndjson"), latency());

  const samples = Array.from({ length: 6 * 3_600 }, (_, index) => ({
    timestampMs: nowMs - (6 * 3_600 - index) * 1_000,
    latencyMs: Math.round(240 + 120 * wave(index, 37)) / 10,
    dropRate: 0,
    downlinkBps: Math.round(4e7 * wave(index, 61)),
    uplinkBps: Math.round(6e6 * wave(index, 43)),
    powerW: Math.round(600 + 200 * wave(index, 29)) / 10,
    routerLatencyMs: 31,
    routerPingSuccessPercent: 99.8,
  }));
  writeFileSync(join(dataDir, "samples.json"), JSON.stringify(samples));

  const devices = Array.from({ length: CLIENT_COUNT }, (_, index) => ({
    key: String(1_000 + index),
    macAddress: `02:00:00:00:00:${(index + 1).toString(16).padStart(2, "0")}`,
  }));
  const clientSamples = [];
  for (let second = 30 * 60; second > 0; second--)
    for (const device of devices)
      clientSamples.push({ ...device, atMs: nowMs - second * 1_000, downMbps: 0.2, upMbps: 0.05 });
  writeFileSync(join(dataDir, "client-samples.json"), JSON.stringify(clientSamples));

  function* clientMinutes() {
    for (let minute = thisMinute - 6 * 3_600; minute < thisMinute; minute += 60)
      for (const device of devices)
        yield {
          minute,
          ...device,
          downMbps: 0.2,
          upMbps: 0.05,
          downPeakMbps: 0.9,
          upPeakMbps: 0.2,
          rxBytes: 1e9,
          txBytes: 1e8,
        };
  }
  await writeRows(join(dataDir, "clients.ndjson"), clientMinutes());
}
