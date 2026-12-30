// A dish and a router made of fixtures, answering on loopback.
//
// Profiling needs the same load every run and hours of it, and neither is
// something to ask of the real router: it is a small embedded box that has
// rebooted under polling. These answer the same requests with the same shapes.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { createFileRegistry, fromBinary, fromJson, toBinary } from "@bufbuild/protobuf";
import type { JsonValue } from "@bufbuild/protobuf";
import { FileDescriptorSetSchema } from "@bufbuild/protobuf/wkt";

const registry = createFileRegistry(
  fromBinary(FileDescriptorSetSchema, readFileSync("public/dish.protoset")),
);
const responseSchema = registry.getMessage("SpaceX.API.Device.Response")!;
const fixture = (name: string) => JSON.parse(readFileSync(`schema/sample-${name}.json`, "utf8"));

const RING = 900;
const startedAtMs = Date.now();
const elapsedSeconds = () => Math.floor((Date.now() - startedAtMs) / 1_000);
const wave = (t: number, period: number) => 0.5 + 0.5 * Math.sin((2 * Math.PI * t) / period);

export const CLIENT_COUNT = 30;

const status = fixture("status");
const obstruction = fixture("obstruction");
const history = fixture("history").dishGetHistory;

/** The ring as the dish serves it: `current` counts samples since boot, and each
 *  array is indexed by that count modulo its length. */
function dishHistory(): JsonValue {
  const current = 20_000 + elapsedSeconds();
  const ring = (valueAt: (t: number) => number) => {
    const values = new Array<number>(RING);
    for (let t = current - RING; t < current; t++) values[t % RING] = valueAt(t);
    return values;
  };
  return {
    dishGetHistory: {
      ...history,
      current: String(current),
      popPingDropRate: ring((t) => (t % 97 === 0 ? 0.1 : 0)),
      popPingLatencyMs: ring((t) => 24 + 12 * wave(t, 37) + (t % 7)),
      downlinkThroughputBps: ring((t) => 4e7 * wave(t, 61) + (t % 11) * 1e5),
      uplinkThroughputBps: ring((t) => 6e6 * wave(t, 43) + (t % 5) * 1e5),
      powerIn: ring((t) => 60 + 20 * wave(t, 29)),
    },
  };
}

function dishStatus(): JsonValue {
  const t = elapsedSeconds();
  return {
    ...status,
    dishGetStatus: {
      ...status.dishGetStatus,
      downlinkThroughputBps: 4e7 * wave(t, 61),
      uplinkThroughputBps: 6e6 * wave(t, 43),
      popPingLatencyMs: 24 + 12 * wave(t, 37),
    },
  };
}

const routerClients = (): JsonValue => ({
  wifiGetClients: {
    clients: Array.from({ length: CLIENT_COUNT }, (_, index) => {
      const t = elapsedSeconds();
      const id = (index + 1).toString(16).padStart(2, "0");
      return {
        name: `device-${index + 1}`,
        macAddress: `02:00:00:00:00:${id}`,
        ipAddress: `192.168.1.${index + 20}`,
        clientId: 1_000 + index,
        captiveClientId: id.repeat(32),
        role: "CLIENT",
        iface: "RF_5GHZ",
        signalStrength: -40 - index,
        associatedTimeS: 5_000 + t,
        rxStats: { bytes: String(1e9 + t * (index + 1) * 20_000), throughputMbpsLast15sAvg: 0.2 },
        txStats: { bytes: String(1e8 + t * (index + 1) * 4_000), throughputMbpsLast15sAvg: 0.1 },
        rxStatsValid: true,
        txStatsValid: true,
      };
    }),
  },
});

const DISH: Record<number, () => JsonValue> = {
  1004: dishStatus,
  1007: dishHistory,
  1008: () => ({ getDeviceInfo: { deviceInfo: status.dishGetStatus.deviceInfo } }),
  1017: () => ({ getLocation: { lla: { lat: 47.6, lon: -122.3, alt: 50 } } }),
  2008: () => obstruction,
};
const ROUTER: Record<number, () => JsonValue> = {
  1004: () => ({ wifiGetStatus: { popPingLatencyMs: 31, popPingDropRate5m: 0.002, alerts: {} } }),
  1007: () => ({ wifiGetHistory: {} }),
  1036: () => ({
    getRadioStats: { radioStats: [{ band: "RF_5GHZ", thermalStatus: { temp2: 61 } }] },
  }),
  3002: routerClients,
  3009: () => ({ wifiGetConfig: { wifiConfig: {} } }),
};

/** The oneof's field number, from the tag that opens the request message. */
function requestedField(body: Buffer): number {
  let tag = 0;
  let scale = 1;
  for (let index = 5; index < body.length; index++) {
    tag += (body[index] & 0x7f) * scale;
    if (body[index] < 0x80) break;
    scale *= 128;
  }
  return Math.floor(tag / 8);
}

function frame(flag: number, payload: Uint8Array): Buffer {
  const head = Buffer.alloc(5);
  head[0] = flag;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

async function serve(
  name: string,
  replies: Record<number, () => JsonValue>,
  counts: Record<string, number>,
): Promise<{ server: Server; origin: string }> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const field = requestedField(Buffer.concat(chunks));
      const key = `${name}:${field}`;
      counts[key] = (counts[key] ?? 0) + 1;
      response.setHeader("content-type", "application/grpc-web+proto");
      const reply = replies[field];
      if (!reply) {
        response.setHeader("grpc-status", "12").end();
        return;
      }
      const message = fromJson(responseSchema, reply(), { registry, ignoreUnknownFields: true });
      response.end(
        Buffer.concat([
          frame(0, toBinary(responseSchema, message)),
          frame(0x80, Buffer.from("grpc-status: 0\r\n")),
        ]),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** `counts` is every request received, keyed `device:field`. It is the check that
 *  a change made for speed did not buy it by asking the hardware for more. */
export async function startStandInDevices() {
  const counts: Record<string, number> = {};
  const dish = await serve("dish", DISH, counts);
  const router = await serve("router", ROUTER, counts);
  return {
    counts,
    dishOrigin: dish.origin,
    routerOrigin: router.origin,
    close() {
      for (const { server } of [dish, router]) {
        server.closeAllConnections();
        server.close();
      }
    },
  };
}
