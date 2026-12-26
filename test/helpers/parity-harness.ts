import { createRequire, syncBuiltinESMExports } from "node:module";
import type { ObjectDef } from "../../src/lib/catalog/types";
import type { Transport } from "../../src/lib/catalog/owner-policy";
import { HOST_HOLD } from "../../src/lib/host-hold";
import { CommandGate } from "../../src/lib/lifecycle/command-gate";
import { ProbeMemory } from "../../src/lib/lifecycle/probe-memory";
import { DISCOVERY_SCHEMA } from "../../src/lib/lifecycle/discovery-schema";
import { TransportConnectionAdapter } from "../../src/lib/lifecycle/transport-connection-adapter";
import { defaultFactory, YncaClient } from "../../src/lib/ynca/ynca-client";
import { createSubunitCache } from "../../src/lib/ynca/subunit-cache";
import { YncaDeviceController } from "../../src/lib/device-controller";
import { defaultSend, YamahaYxcClient, type YxcSend } from "../../src/lib/yxc/http-client";
import { YxcDeviceController } from "../../src/lib/yxc/device-controller";
import { PushLiveness } from "../../src/lib/yxc/push-liveness";
import { defaultGetter, defaultPoster, XmlClient } from "../../src/lib/xml/xml-client";
import type { TrafficRecorder } from "../../src/lib/diagnostics/traffic-recorder";
import {
  recordedXmlGetter,
  recordedXmlPoster,
  recordedYncaFactory,
  recordedYxcSend,
} from "../../src/lib/diagnostics/recorded-transports";
import { XmlDeviceController } from "../../src/lib/xml/device-controller";

const require = createRequire(__filename);

/** One fixture device as the inventory describes it. */
export interface FixtureDevice {
  /** The fixture's id (`rxv6a`). */
  id: string;
  /** Its address — routed to the fixture servers by the inventory hook. */
  ip: string;
  /** The protocols the fixture answers. */
  transports: Transport[];
}

/** The objects one protocol builds for one device, by canonical id — and what it reported. */
export interface TransportTree {
  /** The canonical object definitions. */
  objects: Map<string, ObjectDef>;
  /** The last value the controller reported per canonical id. */
  values: Map<string, unknown>;
  /** Whether the protocol connected (false only where a failed connect may return, `answers.mayFail`). */
  connected: boolean;
}

/**
 * Timers for the clients and gates: the pacing between lines shortened, so a YNCA read-in takes a second, not half a
 * minute. A wait for an ANSWER (one second and more: the marker, the sweep end, the connect) stays real — it ends with
 * the answer, and cut to 50 ms it judged a fixture that answered slower on a loaded CI runner as silent: the RX-A2070's
 * YNCA read-in built three objects (CI run 37423210001, Ubuntu, Node 24; reproduced with an 80 ms answer delay).
 */
const timers = {
  schedule: (handler: () => void, ms: number): ioBroker.Timeout | undefined =>
    setTimeout(handler, ms >= 1000 ? ms : Math.min(ms, 50)) as unknown as ioBroker.Timeout,
  cancel: (handle: ioBroker.Timeout | undefined): void => clearTimeout(handle as unknown as NodeJS.Timeout),
};

const silent = { debug: (): void => undefined, info: (): void => undefined, warn: (): void => undefined };

/**
 * Start the inventory's fixture devices and route their addresses to them (the inventory hook, loaded into this
 * process). Returns the devices and a stopper. Until it stops, a call past a receiver's HTTP windows waits for its place
 * as in the running adapter: without timers the hold refuses it, and the presses of one protocol then kept the next one
 * from connecting (RX-V6A, 50 calls within a second).
 *
 * @returns the devices and the stopper
 */
export async function startFixtures(): Promise<{ devices: FixtureDevice[]; stop: () => Promise<void> }> {
  const fixtures = require("../inventory-fixtures.cjs") as {
    startFixtureDevices(): Promise<{ routes: Record<string, unknown>; stop: () => Promise<void> }>;
    loadFixtures(): Array<{ id: string; ip: string; ynca?: unknown; yxc?: unknown; xml?: unknown }>;
  };
  const running = await fixtures.startFixtureDevices();
  process.env.YAMAHA_FIXTURE_ROUTES = JSON.stringify(running.routes);
  require("../inventory-hook.cjs");
  // The hook patches node:http's exports; the ES module view of a builtin is a copy until it is synced.
  syncBuiltinESMExports();
  const devices = fixtures.loadFixtures().map(f => ({
    id: f.id,
    ip: f.ip,
    transports: (["ynca", "yxc", "xml"] as const).filter(t => f[t] !== undefined),
  }));
  const releaseHostHold = HOST_HOLD.attach({
    schedule: (handler, ms) => setTimeout(handler, ms),
    cancel: handle => clearTimeout(handle as NodeJS.Timeout),
  });
  return {
    devices,
    stop: async () => {
      releaseHostHold();
      await running.stop();
    },
  };
}

/**
 * Connect ONE protocol of a fixture device and collect what it builds — the controller behind its transport adapter,
 * exactly as the adapter wires it, alone on the device.
 *
 * @param device the fixture device
 * @param transport the protocol
 * @param recorder a diagnostics trail listening at the protocol's wire seam, as the adapter wires it
 * @param answers how the MusicCast answers reach the client (a wrong answer played in), and whether a protocol that
 *   does not connect then still returns what it reported
 * @param answers.send wraps the MusicCast send
 * @param answers.mayFail a connect that fails returns what was reported instead of throwing
 * @param answers.act acts on the connected protocol with the objects it built, before it closes
 * @returns the canonical objects and values
 */
export async function readTransport(
  device: FixtureDevice,
  transport: Transport,
  recorder?: TrafficRecorder,
  answers: {
    send?: (send: YxcSend) => YxcSend;
    mayFail?: boolean;
    act?: (adapter: TransportConnectionAdapter, objects: ReadonlyMap<string, ObjectDef>) => Promise<void>;
  } = {},
): Promise<TransportTree> {
  const values = new Map<string, unknown>();
  const adapter = new TransportConnectionAdapter(transport, device.id, (id, value) =>
    values.set(id.slice(device.id.length + 1), value),
  );
  const gate = new CommandGate({ minSpacingMs: 0, timers });
  const probeMemory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
  const common = { upsertObject: adapter.interceptUpsert, setStateAck: adapter.interceptSetStateAck, log: silent };
  if (transport === "ynca") {
    adapter.bind(
      new YncaDeviceController(device.id, {
        ...common,
        client: new YncaClient(
          device.ip,
          timers,
          gate,
          recorder ? recordedYncaFactory(defaultFactory, recorder) : undefined,
        ),
        gate,
        subunitCache: createSubunitCache(undefined, () => undefined),
        probeMemory,
      }),
    );
  } else if (transport === "yxc") {
    adapter.bind(
      new YxcDeviceController(device.id, {
        ...common,
        client: new YamahaYxcClient(
          device.ip,
          recorder
            ? recordedYxcSend(defaultSend(device.ip), recorder)
            : answers.send
              ? answers.send(defaultSend(device.ip))
              : undefined,
          gate,
        ),
        gate,
        aliasZone: (from, to) => adapter.aliasZone(from, to),
        registerPush: () => () => undefined,
        pushLiveness: new PushLiveness(),
        host: device.ip,
        probeMemory,
        scheduleKeepalive: () => () => undefined,
      }),
    );
  } else {
    adapter.bind(
      new XmlDeviceController(
        device.id,
        {
          ...common,
          client: recorder
            ? new XmlClient(
                device.ip,
                recordedXmlPoster(defaultPoster, recorder),
                gate,
                recordedXmlGetter(defaultGetter, recorder),
              )
            : new XmlClient(device.ip, undefined, gate),
          scheduleKeepalive: () => () => undefined,
          gate,
          probeMemory,
          host: device.ip,
        },
        60_000,
      ),
    );
  }
  try {
    const connected = answers.mayFail ? await adapter.connect().catch(() => false) : await adapter.connect();
    if (!connected && !answers.mayFail) {
      throw new Error(`${device.id}/${transport} did not connect`);
    }
    const objects = new Map(adapter.buildObjects().map(def => [def.id, def] as const));
    if (connected) {
      await answers.act?.(adapter, objects);
    }
    // What the controller reported, owned or not — the adapter keeps the last value of every id (C21).
    const reported = (adapter as unknown as { latest: Map<string, unknown> }).latest;
    for (const [id, value] of reported) {
      values.set(id, value);
    }
    return { objects, values, connected };
  } finally {
    adapter.close();
  }
}
