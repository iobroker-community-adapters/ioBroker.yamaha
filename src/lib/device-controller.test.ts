import { logOnceOn } from "./problem-log";
import { vi } from "vitest";
import { MAX_OBSERVED_VALUES, YncaDeviceController } from "./device-controller";
import type { YncaCapabilities } from "./ynca/capability";
import { availGets, YNCA_CATALOG } from "./ynca/catalog";
import type { ObjectDef } from "./catalog/types";
import { createSubunitCache } from "./ynca/subunit-cache";
import { CommandGate } from "./lifecycle/command-gate";
import { ProbeMemory } from "./lifecycle/probe-memory";
import { DISCOVERY_SCHEMA } from "./lifecycle/discovery-schema";
import { MEMORY_KEY } from "./lifecycle/memory-keys";
import { BUNDLE_FUNCS, FakeClient, testGate } from "../../test/helpers/ynca-fake-client";

/**
 * The receiver answers `@UNDEFINED` to `LISTINFO` — it has no YNCA menus (the RX-V473, #613), as opposed to
 * `@RESTRICTED`, the fake's default verdict "unclear".
 *
 * @param client the fake client
 */
function listInfoUndefined(client: FakeClient): void {
  const base = client.probeKnown;
  client.probeKnown = async (subunit, funcs) => ({
    ...(await base(subunit, funcs)),
    ...(funcs.includes("LISTINFO") ? { LISTINFO: "undefined" as const } : {}),
  });
}

function makeDeps(client: FakeClient): {
  created: string[];
  objects: Array<{ id: string; def: ObjectDef }>;
  acked: Array<{ id: string; value: unknown }>;
  log: { debug: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };
  deps: ConstructorParameters<typeof YncaDeviceController>[1];
} {
  const created: string[] = [];
  const objects: Array<{ id: string; def: ObjectDef }> = [];
  const acked: Array<{ id: string; value: unknown }> = [];
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  return {
    created,
    objects,
    acked,
    log,
    deps: {
      client,
      upsertObject: (id: string, def: ObjectDef) => {
        created.push(id);
        objects.push({ id, def });
        return Promise.resolve();
      },
      setStateAck: (id: string, value: boolean | number | string) => {
        acked.push({ id, value });
      },
      log,
      gate: testGate(),
      probeMemory: new ProbeMemory({ __schema: DISCOVERY_SCHEMA }),
      subunitCache: createSubunitCache(undefined, () => undefined),
    },
  };
}

describe("YncaDeviceController", () => {
  test("start arms the keepalive once, after the sweep", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "RX", subunits: { MAIN: { PWR: "On" } } };
    const { deps } = makeDeps(client);
    const controller = new YncaDeviceController("dev", deps);
    expect(client.keepaliveStarted).toBe(false);
    await controller.start();
    expect(client.keepaliveStarted).toBe(true);
  });

  test("the question whether the device still answers goes to its one connection", async () => {
    const client = new FakeClient();
    const controller = new YncaDeviceController("dev", makeDeps(client).deps);
    expect(await controller.answers()).toBe(true);
    client.there = false;
    expect(await controller.answers()).toBe(false);
  });

  test("start creates the object tree from the swept capabilities", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "RX-A810", subunits: { MAIN: { PWR: "On", VOL: "-30.0" } } };
    const { created, deps } = makeDeps(client);
    const ok = await new YncaDeviceController("living", deps).start();
    expect(ok).toBe(true);
    expect(created).toContain("living.power");
    expect(created).toContain("living.volume");
  });

  test("start seeds the states with the values read during the init sweep", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "RX-A810", subunits: { MAIN: { PWR: "On", VOL: "-30.0", MUTE: "Off" } } };
    const { acked, deps } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    expect(acked).toContainEqual({ id: "living.power", value: true });
    expect(acked).toContainEqual({ id: "living.volume", value: -30 });
    expect(acked).toContainEqual({ id: "living.mute", value: false });
  });

  test("start seeds info.model from SYS:MODELNAME exactly once", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "RX-V6A", subunits: { SYS: { MODELNAME: "RX-V6A" }, MAIN: { PWR: "On" } } };
    const { created, acked, deps } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    expect(created).toContain("living.info.model");
    expect(acked.filter(a => a.id === "living.info.model").map(a => a.value)).toEqual(["RX-V6A"]);
  });

  test("start creates nothing and returns false when no capabilities come back", async () => {
    const client = new FakeClient();
    const { created, deps } = makeDeps(client);
    const ok = await new YncaDeviceController("living", deps).start();
    expect(ok).toBe(false);
    expect(created).toEqual([]);
  });

  test("creates a channel before its child states", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "X", subunits: { MAIN: { PWR: "On" }, ZONE2: { PWR: "On" } } };
    const { created, deps } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    expect(created.indexOf("living.multiroom.zone2")).toBeLessThan(created.indexOf("living.multiroom.zone2.power"));
  });

  test("a device push updates the matching state with an ack", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "X", subunits: { MAIN: { PWR: "Standby" } } };
    const { acked, deps } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    client.emit({ subunit: "MAIN", func: "PWR", value: "On" });
    expect(acked).toContainEqual({ id: "living.power", value: true });
  });

  test("a user write (ack false) is sent to the device", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "RX-A810", subunits: { MAIN: { PWR: "On" } } };
    const controller = new YncaDeviceController("living", makeDeps(client).deps);
    await controller.start();
    client.sent.length = 0;
    void controller.handleWrite("power", true);
    expect(client.sent).toEqual([{ subunit: "MAIN", func: "PWR", value: "On" }]);
  });

  // The receiver answers a PUT only when the value changes, and in standby not at all — the
  // written value stood unacknowledged for good (audit 2026-09-24, B4).
  test("a user PUT of a readable function is followed by a read-back of it", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "RX-A810", subunits: { MAIN: { PWR: "On", VOL: "-40.0" } } };
    const controller = new YncaDeviceController("living", makeDeps(client).deps);
    await controller.start();
    client.gets.length = 0;
    void controller.handleWrite("volume", -30);
    expect(client.sent).toContainEqual({ subunit: "MAIN", func: "VOL", value: "-30.0" });
    expect(client.gets).toEqual([{ subunit: "MAIN", func: "VOL" }]);
  });

  test("a refused PUT puts the device's last reported value back, acknowledged", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "RX-A810", subunits: { MAIN: { PWR: "Standby", VOL: "-40.0" } } };
    let refuse: ((command: string, verdict: "restricted" | "undefined") => void) | undefined;
    client.onRefusal = (handler): void => {
      refuse = handler;
    };
    const { acked, deps } = makeDeps(client);
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    acked.length = 0;
    void controller.handleWrite("volume", -30);
    refuse?.("@MAIN:VOL=-30.0", "restricted");
    expect(acked).toEqual([{ id: "living.volume", value: -40 }]);
  });

  // A frequency snapped onto the station already playing, or the band already set, is answered by
  // nothing — the band-routed tuner writes read back too (audit 2026-09-29, B10).
  test("a band-routed tuner write is followed by a read-back of the function it sent", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "RX-V473", subunits: { TUN: { BAND: "FM", FMFREQ: "98.10" } } };
    const controller = new YncaDeviceController("living", makeDeps(client).deps);
    await controller.start();
    client.gets.length = 0;
    void controller.handleWrite("tuner.frequency", 98150);
    expect(client.sent).toContainEqual({ subunit: "TUN", func: "FMFREQ", value: "98.15" });
    expect(client.gets).toEqual([{ subunit: "TUN", func: "FMFREQ" }]);
  });

  test("a refused source write puts back the value the listening zone showed", async () => {
    const client = new FakeClient();
    client.capabilities = {
      model: "RX-A810",
      subunits: { MAIN: { PWR: "On", INP: "USB" }, USB: { REPEAT: "All", PLAYBACKINFO: "Play" } },
    };
    let refuse: ((command: string, verdict: "restricted" | "undefined") => void) | undefined;
    client.onRefusal = (handler): void => {
      refuse = handler;
    };
    const { acked, deps } = makeDeps(client);
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    acked.length = 0;
    void controller.handleWrite("player.repeat", 0);
    refuse?.("@USB:REPEAT=Off", "restricted");
    expect(acked).toContainEqual({ id: "living.player.repeat", value: 2 });
  });

  // Registered only after the tree was built, the live handler lost what the device pushed while
  // ~250 objects were being created (audit 2026-09-24, B12).
  test("a push that arrives while the tree is being built reaches its state", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "RX-A810", subunits: { MAIN: { PWR: "On", VOL: "-40.0" } } };
    const { acked, deps } = makeDeps(client);
    const upsert = deps.upsertObject;
    let pushed = false;
    deps.upsertObject = async (id, def) => {
      if (!pushed) {
        pushed = true;
        client.emit({ subunit: "MAIN", func: "VOL", value: "-25.0" });
      }
      await upsert(id, def);
    };
    await new YncaDeviceController("living", deps).start();
    expect(acked).toContainEqual({ id: "living.volume", value: -25 });
  });

  // A receiver without INITVOLMODE reports the switched-off initial volume as `INITVOLLVL=Off`
  // (RX-V583); the number state could not take the word and the mode had no datapoint (B7).
  test("INITVOLLVL=Off on a device without INITVOLMODE reads as the initial volume switched off", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "RX-V583", subunits: { MAIN: { PWR: "On", INITVOLLVL: "Off" } } };
    const { acked, objects, deps } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    expect(acked).toContainEqual({ id: "living.advanced.initialVolume.mode", value: false });
    expect(objects.find(o => o.id === "living.advanced.initialVolume.mode")?.def.common.write).toBe(false);
    acked.length = 0;
    client.emit({ subunit: "MAIN", func: "INITVOLLVL", value: "-30.0" });
    expect(acked).toEqual([
      { id: "living.advanced.initialVolume.mode", value: true },
      { id: "living.advanced.initialVolume.level", value: -30 },
    ]);
  });

  // The mute level reads the same MUTE line as `mute`, and writes all four words (audit 2026-09-29, B9).
  test("a dampened mute shows its level next to the mute switch, and a level is written as its word", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "RX-A810", subunits: { MAIN: { PWR: "On", MUTE: "Off" } } };
    const { acked, objects, deps } = makeDeps(client);
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    expect(acked).toContainEqual({ id: "living.muteLevel", value: "Off" });
    expect(objects.find(o => o.id === "living.muteLevel")?.def.common.write).toBe(true);
    acked.length = 0;
    client.emit({ subunit: "MAIN", func: "MUTE", value: "Att -20 dB" });
    expect(acked).toEqual([
      { id: "living.muteLevel", value: "Att -20 dB" },
      { id: "living.mute", value: true },
    ]);
    client.sent.length = 0;
    void controller.handleWrite("muteLevel", "Att -40 dB");
    expect(client.sent).toEqual([{ subunit: "MAIN", func: "MUTE", value: "Att -40 dB" }]);
  });

  test("a device that answers INITVOLMODE keeps its own mode — the level never overwrites it", async () => {
    const client = new FakeClient();
    client.capabilities = {
      model: "RX-A810",
      subunits: { MAIN: { PWR: "On", INITVOLMODE: "Off", INITVOLLVL: "Mute" } },
    };
    const { acked, objects, deps } = makeDeps(client);
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    expect(acked.filter(a => a.id === "living.advanced.initialVolume.mode")).toEqual([
      { id: "living.advanced.initialVolume.mode", value: false },
    ]);
    expect(acked).toContainEqual({ id: "living.advanced.initialVolume.level", value: -80.5 });
    expect(objects.find(o => o.id === "living.advanced.initialVolume.mode")?.def.common.write).toBe(true);
    client.sent.length = 0;
    void controller.handleWrite("advanced.initialVolume.mode", true);
    void controller.handleWrite("advanced.initialVolume.level", -80.5);
    expect(client.sent).toEqual([
      { subunit: "MAIN", func: "INITVOLMODE", value: "On" },
      { subunit: "MAIN", func: "INITVOLLVL", value: "Mute" },
    ]);
  });

  test("a write before the sweep finds no proven function and puts nothing on the wire", () => {
    // The adapter routes writes only through a connected handle, which exists after start()
    // — so nothing ever answered here in production. The unfiltered static map that used to
    // stand in was a dead fallback (audit 2026-09-15); a write that beats the sweep is dropped
    // with the same line as any unproven one.
    const client = new FakeClient();
    const { deps, log } = makeDeps(client);
    const outcome = new YncaDeviceController("living", deps).handleWrite("power", true);
    expect(client.sent).toEqual([]);
    // Its own drop says so and lets the handle try another protocol (review 2026-10-05, A3).
    expect(outcome).toBe("unavailable");
    expect(log.debug).toHaveBeenCalledWith("living: power not written — this device did not report the function");
  });

  test("close closes the client", () => {
    const client = new FakeClient();
    const controller = new YncaDeviceController("living", makeDeps(client).deps);
    controller.close();
    expect(client.closed).toBe(true);
  });
});

/** The subunits the AVAIL probe asks — what a fresh snapshot records as asked. */
const PROBED = new Set(availGets(YNCA_CATALOG).map(get => get.subunit));

describe("YncaDeviceController two-pass sweep", () => {
  test("probes AVAIL first, then sweeps only the answering subunits plus SYS", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN", "TUN"];
    client.capabilities = { model: "RX", subunits: { MAIN: { PWR: "On" }, TUN: { BAND: "FM" } } };
    await new YncaDeviceController("living", makeDeps(client).deps).start();
    // Request 0 is the identity read (model + firmware) that keys every cached layer
    // and doubles as the fast path's liveness proof; then the probe, then the bundle GETs
    // of every present subunit (BASIC, SCENENAME, SIGINFO, RDSINFO, METAINFO), then the sweep.
    expect(client.requests).toHaveLength(4);
    expect(client.requests[0].map(get => get.func)).toEqual(["MODELNAME", "MODELNAME", "VERSION"]);
    expect(client.requests[1].every(get => get.func === "AVAIL")).toBe(true);
    // SYS answers no AVAIL and must never be probed…
    expect(client.requests[1].some(get => get.subunit === "SYS")).toBe(false);
    expect(client.requests[2].map(get => `${get.subunit}:${get.func}`)).toEqual([
      "MAIN:BASIC",
      "MAIN:SCENENAME",
      "TUN:SIGINFO",
      "TUN:RDSINFO",
    ]);
    // …but is always part of the sweep; absent subunits (ZONE2, player sources) are not.
    const sweptSubunits = new Set(client.requests[3].map(get => get.subunit));
    expect(sweptSubunits.has("SYS")).toBe(true);
    expect(sweptSubunits.has("MAIN")).toBe(true);
    expect(sweptSubunits.has("TUN")).toBe(true);
    expect(sweptSubunits.has("ZONE2")).toBe(false);
    expect(sweptSubunits.has("SPOTIFY")).toBe(false);
  });

  test("a device that ignores AVAIL falls back to the full blind sweep (no feature loss)", async () => {
    const client = new FakeClient();
    client.availableSubunits = [];
    // The device answers the probe's closing marker like every receiver — before the fix (review 2026-10-05, A1)
    // that `@SYS:VERSION=` counted as an answer, and only SYS was swept.
    client.capabilities = { model: "RX", subunits: { SYS: { MODELNAME: "RX", VERSION: "1.0" }, MAIN: { PWR: "On" } } };
    const { created, deps } = makeDeps(client);
    const persisted: unknown[] = [];
    deps.subunitCache = createSubunitCache(undefined, snapshot => persisted.push(snapshot));
    await new YncaDeviceController("living", deps).start();
    const sweptSubunits = new Set(client.requests[2].map(get => get.subunit));
    // The blind sweep covers everything the catalog knows.
    expect(sweptSubunits.has("MAIN")).toBe(true);
    expect(sweptSubunits.has("ZONE2")).toBe(true);
    expect(sweptSubunits.has("SPOTIFY")).toBe(true);
    expect(created).toContain("living.power");
    // A probe nobody answered is no probe: no snapshot is kept.
    expect(persisted).toEqual([]);
  });

  test("a valid cached probe result skips the AVAIL phase entirely", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN"];
    client.capabilities = {
      model: "RX-V6A",
      subunits: { SYS: { MODELNAME: "RX-V6A", VERSION: "1.80" }, MAIN: { PWR: "On" } },
    };
    const persisted: unknown[] = [];
    const cache = createSubunitCache(
      { schema: DISCOVERY_SCHEMA, subunits: ["MAIN"], probed: [...PROBED], model: "RX-V6A", firmware: "1.80" },
      s => persisted.push(s),
    );
    const { deps } = makeDeps(client);
    await new YncaDeviceController("living", { ...deps, subunitCache: cache }).start();
    // Three requests: the cheap identity check (model + firmware, three reads, ~0.3 s), the bundle
    // GETs of the cached subunits, then the targeted sweep. No AVAIL probe, no cache rewrite. Checking
    // identity FIRST is what keeps a stale cache from costing a wasted full sweep before the
    // mismatch shows.
    expect(client.requests).toHaveLength(3);
    expect(client.requests[0].map(get => get.func)).toEqual(["MODELNAME", "MODELNAME", "VERSION"]);
    expect(
      client.requests
        .slice(1)
        .flat()
        .every(get => get.func !== "AVAIL"),
    ).toBe(true);
    expect(persisted).toEqual([]);
  });

  test("a stale cache (model/firmware changed) re-probes and stores the fresh result", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN", "ZONE2"];
    client.capabilities = {
      model: "RX-A4A",
      subunits: { SYS: { MODELNAME: "RX-A4A", VERSION: "2.10" }, MAIN: { PWR: "On" } },
    };
    const persisted: unknown[] = [];
    const cache = createSubunitCache(
      { schema: DISCOVERY_SCHEMA, subunits: ["MAIN"], model: "RX-V6A", firmware: "1.80" },
      s => persisted.push(s),
    );
    const { deps } = makeDeps(client);
    await new YncaDeviceController("living", { ...deps, subunitCache: cache }).start();
    // Identity (mismatch → cache cleared), probe, bundle GETs, fresh targeted sweep.
    expect(client.requests).toHaveLength(4);
    expect(client.requests[1].every(get => get.func === "AVAIL")).toBe(true);
    // clear() persisted undefined, then set() persisted the fresh snapshot.
    expect(persisted).toEqual([
      undefined,
      { schema: DISCOVERY_SCHEMA, subunits: ["MAIN", "ZONE2"], probed: [...PROBED], model: "RX-A4A", firmware: "2.10" },
    ]);
  });

  // A subunit the catalog gained after the snapshot was never asked; judged "silent" it fell out of
  // the input dropdown for good (audit 2026-09-24, B11). A snapshot from before 2.13.0 lists nothing
  // as asked and is probed once in full.
  test("a snapshot without the asked list is probed once and stored with it", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN", "SPOTIFY"];
    client.capabilities = {
      model: "RX-V6A",
      subunits: { SYS: { MODELNAME: "RX-V6A", VERSION: "1.80" }, MAIN: { PWR: "On" } },
    };
    const persisted: Array<{ subunits: string[]; probed?: string[] } | undefined> = [];
    const cache = createSubunitCache(
      { schema: DISCOVERY_SCHEMA, subunits: ["MAIN"], model: "RX-V6A", firmware: "1.80" },
      s => persisted.push(s),
    );
    const { deps } = makeDeps(client);
    await new YncaDeviceController("living", { ...deps, subunitCache: cache }).start();
    expect(client.requests[1].every(get => get.func === "AVAIL")).toBe(true);
    expect(persisted.at(-1)?.subunits).toEqual(["MAIN", "SPOTIFY"]);
    expect(persisted.at(-1)?.probed).toEqual([...PROBED]);
  });

  // A receiver that takes the connection and answers nothing is not reachable — a state, never a log line above debug
  // (inventory run 2026-10-08: one such device logged a warning while every counterpart hung).
  test("a receiver that answered nothing creates no objects and logs no warning", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "", subunits: {} };
    const { deps, log } = makeDeps(client);
    expect(await new YncaDeviceController("silent", deps).start()).toBe(false);
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith("silent: answered nothing — creating no objects");
  });

  test("a receiver that answers but reports no capability warns, once over its connections", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "", subunits: { XYZ: { ABC: "1" } } };
    const { deps, log } = makeDeps(client);
    const once = logOnceOn(deps.log);
    for (let i = 0; i < 2; i++) {
      expect(await new YncaDeviceController("odd", { ...deps, once }).start()).toBe(false);
    }
    expect(log.warn.mock.calls).toEqual([["odd: no capabilities reported over YNCA — creating no objects"]]);
  });

  // The receiver loses the first command after its power-save state (ynca-python); an empty model
  // was taken for "another device" and every remembered YNCA answer dropped (audit 2026-09-24, B1).
  test("an empty identity answer drops no memory and clears no AVAIL cache", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN"];
    client.capabilities = { model: "", subunits: { MAIN: { PWR: "On" } } };
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA, yncaObserved: { MAIN: { INP: ["HDMI1"] } } });
    const persisted: unknown[] = [];
    const cache = createSubunitCache(
      { schema: DISCOVERY_SCHEMA, subunits: ["MAIN"], probed: [...PROBED], model: "RX-V6A", firmware: "1.80" },
      s => persisted.push(s),
    );
    const { deps } = makeDeps(client);
    await new YncaDeviceController("living", { ...deps, subunitCache: cache, probeMemory: memory }).start();
    expect(memory.remembered("yncaObserved")).toBeDefined();
    expect(persisted).not.toContain(undefined);
  });

  test("a disabled datapoint group is excluded from the sweep AND the objects", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN", "SPOTIFY"];
    client.capabilities = {
      model: "RX",
      subunits: { MAIN: { PWR: "On" }, SPOTIFY: { PLAYBACKINFO: "Stop" } },
    };
    const { created, deps } = makeDeps(client);
    await new YncaDeviceController("living", {
      ...deps,
      isEntryEnabled: id => !id.startsWith("player."),
    }).start();
    // SPOTIFY answered AVAIL, but with the player group off none of its functions are fetched…
    // (request 0 = identity, 1 = AVAIL probe, 2 = the bundle GETs, 3 = the sweep)
    const sweptSubunits = new Set(client.requests[3].map(get => get.subunit));
    expect(sweptSubunits.has("SPOTIFY")).toBe(false);
    // …and no player object is created.
    expect(created.some(id => id.includes("player"))).toBe(false);
    expect(created).toContain("living.power");
  });
});

describe("YncaDeviceController browse surface (#613)", () => {
  const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

  test("creates the browse tree when a browsable subunit answered and routes its writes", async () => {
    const client = new FakeClient();
    client.capabilities = {
      model: "RX",
      subunits: { MAIN: { PWR: "On" }, NETRADIO: { PLAYBACKINFO: "Stop" } },
    };
    client.listSubunits = ["NETRADIO"];
    const { created, deps } = makeDeps(client);
    deps.gate = testGate();
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    expect(created).toContain("living.player.browse");
    expect(created).toContain("living.player.browse.line1");
    expect(created).toContain("living.player.browse.path");
    // A browse write reaches the driver, not the catalog: opening the source
    // switches the input and reads the list.
    void controller.handleWrite("player.browse.source", "netRadio");
    // The driver paces itself through the gate now, so give the queue a few turns.
    for (let i = 0; i < 6; i++) {
      await flush();
    }
    expect(client.sent).toContainEqual({ subunit: "MAIN", func: "INP", value: "NET RADIO" });
    expect(client.gets).toContainEqual({ subunit: "NETRADIO", func: "LISTINFO" });
  });

  test("creates the on-screen remote and puts a cursor key on MAIN", async () => {
    // The end-to-end path that matters: the pad is NOT a catalog entry (LISTCURSOR is
    // write-only and answers no sweep, so a catalog entry would never be "present" on a
    // real device). It is created by the browsing surface, and `left` — the key the 2012
    // generation needs to step back (#613) — has to leave on the MAIN subunit, the only
    // one whose LISTCURSOR declares Left and Right.
    const client = new FakeClient();
    client.capabilities = {
      model: "RX",
      subunits: { MAIN: { PWR: "On" }, NETRADIO: { PLAYBACKINFO: "Stop" } },
    };
    client.listSubunits = ["NETRADIO"];
    const { created, deps } = makeDeps(client);
    deps.gate = testGate();
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    expect(created).toContain("living.remote.cursor");
    expect(created).toContain("living.remote.menu");
    client.sent.length = 0;
    void controller.handleWrite("remote.cursor", "left");
    void controller.handleWrite("remote.menu", "top_menu");
    for (let i = 0; i < 6; i++) {
      await flush();
    }
    expect(client.sent).toContainEqual({ subunit: "MAIN", func: "LISTCURSOR", value: "Left" });
    expect(client.sent).toContainEqual({ subunit: "MAIN", func: "LISTMENU", value: "Top Menu" });
  });

  test("no browsable subunit means no remote pad either", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "RX", subunits: { MAIN: { PWR: "On" } } };
    client.listSubunits = [];
    const { created, deps } = makeDeps(client);
    deps.gate = testGate();
    await new YncaDeviceController("living", deps).start();
    expect(created.some(id => id.includes("remote"))).toBe(false);
  });

  test("creates no browse tree without a browsable subunit", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "RX", subunits: { MAIN: { PWR: "On" } } };
    const { created, deps } = makeDeps(client);
    deps.gate = testGate();
    await new YncaDeviceController("living", deps).start();
    expect(created.some(id => id.includes("player.browse"))).toBe(false);
  });

  test("creates no browse tree when the playback group is switched off", async () => {
    const client = new FakeClient();
    client.capabilities = {
      model: "RX",
      subunits: { MAIN: { PWR: "On" }, NETRADIO: { PLAYBACKINFO: "Stop" } },
    };
    client.listSubunits = ["NETRADIO"];
    const { created, deps } = makeDeps(client);
    deps.gate = testGate();
    deps.isEntryEnabled = (id: string): boolean => !id.startsWith("player.");
    await new YncaDeviceController("living", deps).start();
    expect(created.some(id => id.includes("player.browse"))).toBe(false);
  });

  test("claims no menus when the sources carry no lists — the RX-V473 case (#613)", async () => {
    const client = new FakeClient();
    client.capabilities = {
      model: "RX-V473",
      subunits: { MAIN: { PWR: "On" }, NETRADIO: { PLAYBACKINFO: "Stop" }, SERVER: { PLAYBACKINFO: "Stop" } },
    };
    client.listSubunits = []; // the device answers @UNDEFINED to every LISTINFO
    listInfoUndefined(client);
    const { created, deps } = makeDeps(client);
    deps.gate = testGate();
    await new YncaDeviceController("living", deps).start();
    // No states at all — that is what lets the XML transport, which PROVED it can browse,
    // own the menus instead of being displaced by a higher-ranked but empty YNCA claim.
    expect(created.some(id => id.includes("player.browse"))).toBe(false);
    expect(client.requests.some(gets => gets.every(get => get.func === "LISTINFO"))).toBe(true);
  });

  test("offers only the sources that answered, not every source the device carries", async () => {
    const client = new FakeClient();
    client.capabilities = {
      model: "RX-A810",
      subunits: { MAIN: { PWR: "On" }, NETRADIO: { PLAYBACKINFO: "Stop" }, SERVER: { PLAYBACKINFO: "Stop" } },
    };
    // Exactly what the RX-A810 reference log shows: NETRADIO serves menus, SERVER does not.
    client.listSubunits = ["NETRADIO"];
    const { created, objects, deps } = makeDeps(client);
    deps.gate = testGate();
    await new YncaDeviceController("living", deps).start();
    expect(created).toContain("living.player.browse.source");
    const source = objects.find(o => o.id === "living.player.browse.source");
    expect(Object.keys(source?.def.common?.states ?? {})).toEqual(["netRadio"]);
  });

  test("keeps the menus while the receiver sleeps instead of probing a standby device", async () => {
    const client = new FakeClient();
    client.capabilities = {
      model: "RX",
      subunits: { MAIN: { PWR: "Standby" }, NETRADIO: { PLAYBACKINFO: "Stop" } },
    };
    client.listSubunits = []; // a sleeping receiver answers @RESTRICTED, not list data
    const { created, deps } = makeDeps(client);
    deps.gate = testGate();
    await new YncaDeviceController("living", deps).start();
    // Probing a standby device would read "cannot browse" into a refusal that only means
    // "not right now", and strip the menus off a device that serves them once it is on.
    expect(created).toContain("living.player.browse.source");
    expect(client.requests.some(gets => gets.every(get => get.func === "LISTINFO"))).toBe(false);
  });

  test("a REMEMBERED standby does not skip the proof — the power is read live (#613 via the cache)", async () => {
    // The persisted layer holds the LAST run's values, and a receiver stands in standby
    // most of the time. Deciding the menu claim on that made YNCA claim player.browse.*
    // unproven on the first restart after the user switched the receiver on — displacing
    // the XML driver that does probe. That is #613, brought back in through the cache.
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      yncaCapabilities: {
        model: "RX-V473",
        firmware: "1.0",
        subunits: { MAIN: { PWR: "Standby" }, NETRADIO: { PLAYBACKINFO: "Stop" } },
      },
    });
    const client = new FakeClient();
    client.capabilities = {
      model: "RX-V473",
      // The device is ON now — and it cannot serve YNCA menus (the RX-V473 case).
      subunits: { SYS: { MODELNAME: "RX-V473", VERSION: "1.0" }, MAIN: { PWR: "On", INP: "NET RADIO" } },
    };
    client.listSubunits = [];
    listInfoUndefined(client);
    const { created, deps } = makeDeps(client);
    deps.gate = testGate();
    await new YncaDeviceController("living", { ...deps, probeMemory: memory }).start();
    // The probe ran (the live power said "On") and found nothing — so no claim, and the
    // XML transport keeps the menus it can actually serve.
    expect(client.requests.some(gets => gets.every(get => get.func === "LISTINFO"))).toBe(true);
    expect(created.some(id => id.includes("player.browse"))).toBe(false);
  });
});

describe("YncaDeviceController fast restart (persisted capability layer)", () => {
  const flushAsync = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

  test("a playback time is published as seconds AND as readable text", async () => {
    // Both forms come from the one device answer: the seconds fill the media-player slot
    // (the type detector takes nothing else), the text is what a visualisation shows.
    const client = new FakeClient();
    client.capabilities = {
      model: "RX",
      subunits: {
        SYS: { MODELNAME: "RX", VERSION: "1.0" },
        MAIN: { PWR: "On", INP: "SERVER" },
        SERVER: { PLAYBACKINFO: "Play", ELAPSEDTIME: "1:23", TOTALTIME: "1:02:03" },
      },
    };
    const { acked, deps } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    expect(acked).toContainEqual({ id: "living.player.elapsedTime", value: 83 });
    expect(acked).toContainEqual({ id: "living.player.elapsedTimeText", value: "1:23" });
    expect(acked).toContainEqual({ id: "living.player.totalTime", value: 3723 });
    expect(acked).toContainEqual({ id: "living.player.totalTimeText", value: "1:02:03" });
  });

  // `ELAPSEDTIME=` with nothing playing, `DABBITRATE=` between stations (CX-A5100/RX-V4A/RX-V6A
  // protocols): no value — the previous track's time and station's bit rate no longer stand (B12).
  test("an empty time or bit rate reads as no value, not as the last one", async () => {
    const client = new FakeClient();
    client.capabilities = {
      model: "RX",
      subunits: {
        MAIN: { PWR: "On", INP: "NET RADIO" },
        NETRADIO: { PLAYBACKINFO: "Play", ELAPSEDTIME: "1:23" },
        DAB: { BAND: "DAB", DABBITRATE: "128" },
      },
    };
    const { acked, deps } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    acked.length = 0;
    client.emit({ subunit: "NETRADIO", func: "ELAPSEDTIME", value: "" });
    client.emit({ subunit: "DAB", func: "DABBITRATE", value: "" });
    expect(acked).toEqual([
      { id: "living.player.elapsedTime", value: 0 },
      { id: "living.player.elapsedTimeText", value: "" },
      { id: "living.tuner.dab.bitRate", value: 0 },
    ]);
  });

  test("a scene renamed at the receiver reaches the running session", async () => {
    // Scene titles are no datapoints any more, so nothing but this refresh carries them
    // into a running session: the fast path built them from the memory, and a rename
    // stayed invisible until the next start — a write by the NEW title was dropped.
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      yncaCapabilities: {
        model: "RX",
        firmware: "1.0",
        subunits: { MAIN: { PWR: "On", SCENE1NAME: "Old name" }, SYS: { MODELNAME: "RX", VERSION: "1.0" } },
      },
    });
    const client = new FakeClient();
    client.capabilities = {
      model: "RX",
      subunits: { SYS: { MODELNAME: "RX", VERSION: "1.0" }, MAIN: { PWR: "On", SCENE1NAME: "Movie night" } },
    };
    const { acked, deps } = makeDeps(client);
    const controller = new YncaDeviceController("living", { ...deps, probeMemory: memory });
    await controller.start();
    await flushAsync();
    expect(acked.filter(a => a.id === "living.scene.list").pop()?.value).toBe(
      JSON.stringify([{ num: 1, title: "Movie night" }]),
    );
    // …and the write by title resolves against the FRESH list.
    client.sent.length = 0;
    void controller.handleWrite("scene.recall", "Movie night");
    expect(client.sent).toEqual([{ subunit: "MAIN", func: "SCENE", value: "Scene 1" }]);
  });

  test("a band-routed write follows the LIVE band, not the remembered one", async () => {
    // The remembered layer says AM (that is where the tuner stood when the adapter last
    // ran); the device is on FM now. Routing the frequency by the memory put AMFREQ on
    // the wire — a wrong command, not just a stale reading.
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      yncaCapabilities: {
        model: "RX",
        firmware: "1.0",
        subunits: { MAIN: { PWR: "On" }, TUN: { BAND: "AM", AMFREQ: "1080", FMFREQ: "100.90" } },
      },
    });
    const client = new FakeClient();
    client.capabilities = {
      model: "RX",
      subunits: { SYS: { MODELNAME: "RX", VERSION: "1.0" }, MAIN: { PWR: "On" }, TUN: { BAND: "FM" } },
    };
    const { deps } = makeDeps(client);
    const controller = new YncaDeviceController("living", { ...deps, probeMemory: memory });
    await controller.start();
    void controller.handleWrite("tuner.frequency", 100900);
    expect(client.sent).toEqual([{ subunit: "TUN", func: "FMFREQ", value: "100.90" }]);
  });

  test("a player button follows the zone's LIVE input, not the remembered one", async () => {
    // Same class: the transport buttons are routed by what the zone is listening to. A
    // remembered input sent play/pause to the source the zone listened to LAST run.
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      yncaCapabilities: {
        model: "RX",
        firmware: "1.0",
        subunits: {
          MAIN: { PWR: "On", INP: "NET RADIO" },
          NETRADIO: { PLAYBACKINFO: "Play" },
          SPOTIFY: { PLAYBACKINFO: "Play" },
        },
      },
    });
    const client = new FakeClient();
    client.capabilities = {
      model: "RX",
      subunits: { SYS: { MODELNAME: "RX", VERSION: "1.0" }, MAIN: { PWR: "On", INP: "Spotify" } },
    };
    const { deps } = makeDeps(client);
    const controller = new YncaDeviceController("living", { ...deps, probeMemory: memory });
    await controller.start();
    void controller.handleWrite("player.playback", 0);
    expect(client.sent).toEqual([{ subunit: "SPOTIFY", func: "PLAYBACK", value: "Pause" }]);
  });

  test("the second connect builds the tree from the memory and refreshes values behind the ready line", async () => {
    const client = new FakeClient();
    client.capabilities = {
      model: "RX",
      subunits: {
        SYS: { MODELNAME: "RX", VERSION: "1.0", INPNAMEHDMI1: "Kodi" },
        MAIN: { PWR: "On", SCENE1NAME: "Movie" },
      },
    };
    const memory = new ProbeMemory();
    const { deps } = makeDeps(client);
    await new YncaDeviceController("living", { ...deps, probeMemory: memory }).start();
    const firstSweep = client.requests[client.requests.length - 1];
    expect(firstSweep.some(get => get.func === "INPNAMEHDMI1")).toBe(true);

    // Second connect (same device, memory kept — a reconnect or, persisted, a restart):
    // start() itself asks only the identity (the liveness proof) and the few values it decides from. The tree stands from
    // the remembered shape; stale values are NOT seeded — the states hold them anyway.
    client.requests.length = 0;
    const { created, acked, deps: deps2 } = makeDeps(client);
    await new YncaDeviceController("living", { ...deps2, probeMemory: memory }).start();
    // The only request the READY LINE waited for is the identity read plus the handful of
    // values the start DECIDES from; no AVAIL probe, no blocking sweep before it.
    expect(client.requests[0].map(get => get.func)).toEqual(["MODELNAME", "MODELNAME", "VERSION"]);
    expect(client.requests.slice(0, 2).some(gets => gets.every(get => get.func === "AVAIL"))).toBe(false);
    // The remembered layer is a SHAPE — its values are the last run's. Power, the zone
    // inputs and the tuner band decide something (menu claim, write routing), so they are
    // read live before use instead of taken from the memory.
    expect(client.requests[1].map(get => `${get.subunit}:${get.func}`)).toEqual(["MAIN:PWR", "MAIN:INP"]);
    // The input names label the input dropdown and are no datapoints (Y-25, review 2026-10-05, C2).
    expect(created.filter(id => id.includes("inputName"))).toEqual([]);
    expect(created).toContain("living.power");
    // Stale values are not seeded — the states hold last-known values anyway. The
    // scene list and its per-scene titles are the one deliberate exception: derived
    // presentation, not a stale device value.
    expect(acked.filter(a => !/^living\.scene\.(list|title\d+)$/.test(a.id))).toEqual([]);
    // The full question round then runs BEHIND the ready line as a value refresh —
    // statics included, so a rename at the device heals in seconds, not on a restart. This device kept no AVAIL
    // snapshot (it ignored the probe), so the refresh asks first what no snapshot ever asked (review 2026-10-05, A25).
    await flushAsync();
    expect(client.requests).toHaveLength(4);
    expect(client.requests[2].every(get => get.func === "AVAIL")).toBe(true);
    const background = client.requests[3];
    expect(background.some(get => get.func === "PWR")).toBe(true);
    expect(background.some(get => get.func === "INPNAMEHDMI1")).toBe(true);
  });

  test("a different device behind the address voids the memory and sweeps fresh", async () => {
    const client = new FakeClient();
    client.capabilities = {
      model: "RX-A",
      subunits: { SYS: { MODELNAME: "RX-A", VERSION: "1.0" }, MAIN: { PWR: "On" } },
    };
    const memory = new ProbeMemory();
    const { deps } = makeDeps(client);
    await new YncaDeviceController("living", { ...deps, probeMemory: memory }).start();

    // The device at this IP is swapped (different model): the cached layer must not build
    // the OLD device's tree — the identity mismatch forces the full sweep.
    client.capabilities = {
      model: "RX-B",
      subunits: { SYS: { MODELNAME: "RX-B", VERSION: "2.0" }, MAIN: { PWR: "On" } },
    };
    client.requests.length = 0;
    const { deps: deps2 } = makeDeps(client);
    await new YncaDeviceController("living", { ...deps2, probeMemory: memory }).start();
    // More than the identity request ran: the sweep went to the device again.
    expect(client.requests.length).toBeGreaterThan(1);
    const stored = memory.remembered<{ model: string }>("yncaCapabilities");
    expect(stored?.model).toBe("RX-B");
  });
});

describe("YncaDeviceController write gating + refusal logging (#615 class)", () => {
  test("a write only goes out with a function THIS device reported (dialect choice)", async () => {
    const client = new FakeClient();
    // A classic receiver: bass reported under SPBASS.
    client.capabilities = { model: "RX-V473", subunits: { MAIN: { PWR: "On", SPBASS: "3.0" } } };
    const { deps } = makeDeps(client);
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    client.sent.length = 0;
    void controller.handleWrite("sound.bass", 2);
    expect(client.sent).toEqual([{ subunit: "MAIN", func: "SPBASS", value: "2.0" }]);
    // A state whose function the device never reported is not written at all.
    client.sent.length = 0;
    void controller.handleWrite("sound.treble", 1);
    expect(client.sent).toEqual([]);
  });

  // The warning is the handle's, once no protocol took the command (#662): a refused GET or a fallback is none.
  test("a device refusal leaves its trace at debug with the refused command", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "RX-V473", subunits: { MAIN: { PWR: "On" } } };
    const { deps } = makeDeps(client);
    const debugs: string[] = [];
    const warnings: string[] = [];
    deps.log = { debug: (m: string) => debugs.push(m), info() {}, warn: (m: string) => warnings.push(m) };
    let refuse: ((command: string, verdict: "restricted" | "undefined") => void) | undefined;
    client.onRefusal = (handler): void => {
      refuse = handler;
    };
    await new YncaDeviceController("living", deps).start();
    refuse?.("@MAIN:SCENE=Scene 1", "restricted");
    expect(debugs).toContain('living: device refused "@MAIN:SCENE=Scene 1" (@RESTRICTED)');
    expect(warnings).toEqual([]);
  });
});

describe("YncaDeviceController scenes v2.0.0 (titles in the dropdown, one list, title writes)", () => {
  function sceneSetup(): {
    controller: YncaDeviceController;
    client: FakeClient;
    objects: Array<{ id: string; def: ObjectDef }>;
    acked: Array<{ id: string; value: unknown }>;
  } {
    const client = new FakeClient();
    client.capabilities = {
      model: "RX-V473",
      subunits: { MAIN: { PWR: "On", SCENE1NAME: "BD/DVD", SCENE2NAME: "TV" } },
    };
    const { objects, acked, deps } = makeDeps(client);
    const controller = new YncaDeviceController("living", deps);
    return { controller, client, objects, acked };
  }

  test("the recall dropdown carries the device's scene names; scene.list holds them as JSON", async () => {
    const s = sceneSetup();
    await s.controller.start();
    const recall = s.objects.find(o => o.id === "living.scene.recall");
    expect(recall?.def.common.states).toEqual({ 1: "BD/DVD", 2: "TV" });
    const list = s.acked.find(a => a.id === "living.scene.list");
    expect(JSON.parse(String(list?.value))).toEqual([
      { num: 1, title: "BD/DVD" },
      { num: 2, title: "TV" },
    ]);
    // The per-name datapoints are gone.
    expect(s.objects.some(o => o.id.startsWith("living.scene.name"))).toBe(false);
  });

  test("writing a scene TITLE recalls its number; an unknown title sends nothing", async () => {
    const s = sceneSetup();
    await s.controller.start();
    s.client.sent.length = 0;
    void s.controller.handleWrite("scene.recall", "tv");
    expect(s.client.sent).toEqual([{ subunit: "MAIN", func: "SCENE", value: "Scene 2" }]);
    s.client.sent.length = 0;
    void s.controller.handleWrite("scene.recall", "Gaming");
    expect(s.client.sent).toEqual([]);
  });
});

describe("YncaDeviceController unified tuner v2.0.0 (band-routed writes)", () => {
  async function tunerSetup(
    subunits: YncaCapabilities["subunits"],
  ): Promise<{ controller: YncaDeviceController; client: FakeClient }> {
    const client = new FakeClient();
    client.capabilities = { model: "RX-V473", subunits };
    const { deps } = makeDeps(client);
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    client.sent.length = 0;
    return { controller, client };
  }

  test("a frequency write goes to the active band's wire function on a classic TUN device", async () => {
    const s = await tunerSetup({ MAIN: { PWR: "On" }, TUN: { BAND: "AM", AMFREQ: "1440", FMFREQ: "98.10" } });
    // AM: whole kHz on AMFREQ.
    void s.controller.handleWrite("tuner.frequency", 1440);
    expect(s.client.sent).toEqual([{ subunit: "TUN", func: "AMFREQ", value: "1440" }]);
    // The device switches to FM (pushed BAND update) — the SAME state now writes
    // FMFREQ in the MHz wire form with two decimals (#612 format rule).
    s.client.emit({ subunit: "TUN", func: "BAND", value: "FM" });
    s.client.sent.length = 0;
    void s.controller.handleWrite("tuner.frequency", 98100);
    expect(s.client.sent).toEqual([{ subunit: "TUN", func: "FMFREQ", value: "98.10" }]);
  });

  test("on a DAB device the FM frequency writes DAB:FMFREQ; in DAB band the write is dropped", async () => {
    const s = await tunerSetup({ MAIN: { PWR: "On" }, DAB: { BAND: "FM", FMFREQ: "98.10" } });
    void s.controller.handleWrite("tuner.frequency", 98100);
    expect(s.client.sent).toEqual([{ subunit: "DAB", func: "FMFREQ", value: "98.10" }]);
    // DAB tunes by service — there is no frequency command to send.
    s.client.emit({ subunit: "DAB", func: "BAND", value: "DAB" });
    s.client.sent.length = 0;
    void s.controller.handleWrite("tuner.frequency", 227360);
    expect(s.client.sent).toEqual([]);
  });

  test("the band a script just wrote decides its next frequency write, before the device reports it (A20)", async () => {
    const s = await tunerSetup({ MAIN: { PWR: "On" }, DAB: { BAND: "DAB", FMFREQ: "98.10" } });
    void s.controller.handleWrite("tuner.band", "FM");
    // No BAND line from the device yet — the frequency right after still goes out on FM.
    void s.controller.handleWrite("tuner.frequency", 98500);
    expect(s.client.sent).toEqual([
      { subunit: "DAB", func: "BAND", value: "FM" },
      { subunit: "DAB", func: "FMFREQ", value: "98.50" },
    ]);
  });

  test("a band write goes to the subunit that owns that band", async () => {
    const classic = await tunerSetup({ MAIN: { PWR: "On" }, TUN: { BAND: "AM", AMFREQ: "1440" } });
    void classic.controller.handleWrite("tuner.band", "AM");
    expect(classic.client.sent).toEqual([{ subunit: "TUN", func: "BAND", value: "AM" }]);
    classic.client.sent.length = 0;
    void classic.controller.handleWrite("tuner.band", "FM");
    expect(classic.client.sent).toEqual([{ subunit: "TUN", func: "BAND", value: "FM" }]);

    // On a DAB device the FM half lives on DAB — that is where its FM frequency and presets are.
    const dab = await tunerSetup({ MAIN: { PWR: "On" }, DAB: { BAND: "DAB", FMFREQ: "98.10" } });
    void dab.controller.handleWrite("tuner.band", "FM");
    expect(dab.client.sent).toEqual([{ subunit: "DAB", func: "BAND", value: "FM" }]);
    dab.client.sent.length = 0;
    // A band this device does not have is dropped instead of going onto the wire.
    void dab.controller.handleWrite("tuner.band", "AM");
    expect(dab.client.sent).toEqual([]);
  });

  test("a device answering BOTH tuner subunits keeps all three bands and routes each correctly", async () => {
    // No reference log shows a device answering TUN and DAB at once; if one ever does, the
    // object tree used to keep whichever definition was written last and AM disappeared.
    const s = await tunerSetup({
      MAIN: { PWR: "On" },
      TUN: { BAND: "AM", AMFREQ: "1440" },
      DAB: { BAND: "DAB", FMFREQ: "98.10" },
    });
    void s.controller.handleWrite("tuner.band", "AM");
    expect(s.client.sent).toEqual([{ subunit: "TUN", func: "BAND", value: "AM" }]);
    s.client.sent.length = 0;
    void s.controller.handleWrite("tuner.band", "DAB");
    expect(s.client.sent).toEqual([{ subunit: "DAB", func: "BAND", value: "DAB" }]);
  });

  test("on a DAB device the preset recall picks DABPRESET or FMPRESET by the active band", async () => {
    const s = await tunerSetup({
      MAIN: { PWR: "On" },
      DAB: { BAND: "DAB", DABPRESET: "No Preset", FMPRESET: "No Preset" },
    });
    void s.controller.handleWrite("tuner.preset", 5);
    expect(s.client.sent).toEqual([{ subunit: "DAB", func: "DABPRESET", value: "5" }]);
    s.client.emit({ subunit: "DAB", func: "BAND", value: "FM" });
    s.client.sent.length = 0;
    void s.controller.handleWrite("tuner.preset", 4);
    expect(s.client.sent).toEqual([{ subunit: "DAB", func: "FMPRESET", value: "4" }]);
  });

  // The preset keys follow the preset: DAB stores through `@DAB:MEM`, HD Radio steps its own bank, and a
  // TUN-only receiver keeps TUN (audit 2026-09-29, B9).
  test("the preset store and step keys go to the subunit that holds the presets", async () => {
    const dab = await tunerSetup({
      MAIN: { PWR: "On" },
      TUN: { BAND: "AM", PRESET: "No Preset" },
      DAB: { BAND: "DAB", DABPRESET: "No Preset", FMPRESET: "No Preset" },
    });
    void dab.controller.handleWrite("tuner.presetSave", 0);
    void dab.controller.handleWrite("tuner.presetUp", true);
    expect(dab.client.sent).toEqual([
      { subunit: "DAB", func: "MEM", value: "Auto" },
      { subunit: "TUN", func: "PRESET", value: "Up" },
    ]);
    const hd = await tunerSetup({
      MAIN: { PWR: "On" },
      TUN: { BAND: "AM", PRESET: "No Preset" },
      HDRADIO: { BAND: "FM", PRESET: "No Preset" },
    });
    void hd.controller.handleWrite("tuner.presetSave", 7);
    void hd.controller.handleWrite("tuner.presetDown", true);
    expect(hd.client.sent).toEqual([
      { subunit: "HDRADIO", func: "MEM", value: "7" },
      { subunit: "HDRADIO", func: "PRESET", value: "Down" },
    ]);
    const tun = await tunerSetup({ MAIN: { PWR: "On" }, TUN: { BAND: "FM", PRESET: "3" } });
    void tun.controller.handleWrite("tuner.presetSave", 12);
    void tun.controller.handleWrite("tuner.preset", 0);
    expect(tun.client.sent).toEqual([{ subunit: "TUN", func: "MEM", value: "12" }]);
  });

  // A switch widget bound to a tuner datapoint by mistake: Number(true) is 1 — preset 1 recalled,
  // FMFREQ=0.00 sent (audit 2026-09-24, B17).
  test("a tuner write takes only a number — true recalls no preset and tunes no frequency", async () => {
    const dab = await tunerSetup({ MAIN: { PWR: "On" }, DAB: { BAND: "DAB", DABPRESET: "No Preset" } });
    void dab.controller.handleWrite("tuner.preset", true);
    void dab.controller.handleWrite("tuner.preset", "0x2");
    expect(dab.client.sent).toEqual([]);
    const tun = await tunerSetup({ MAIN: { PWR: "On" }, TUN: { BAND: "FM", FMFREQ: "98.10" } });
    void tun.controller.handleWrite("tuner.frequency", true);
    expect(tun.client.sent).toEqual([]);
  });

  // The device declares its grid (@SYS:FREQSTEP) — a write between two channels lands on the
  // declared one instead of whatever the firmware rounds to (audit 2026-09-24, B15).
  test("a frequency write snaps to the grid the device declares, and stays as written without one", async () => {
    const stepped = await tunerSetup({
      MAIN: { PWR: "On" },
      SYS: { FREQSTEP: "FM200/AM10" },
      TUN: { BAND: "FM", FMFREQ: "98.10", AMFREQ: "1000" },
    });
    void stepped.controller.handleWrite("tuner.frequency", 98130);
    expect(stepped.client.sent).toEqual([{ subunit: "TUN", func: "FMFREQ", value: "98.10" }]);
    stepped.client.emit({ subunit: "TUN", func: "BAND", value: "AM" });
    stepped.client.sent.length = 0;
    void stepped.controller.handleWrite("tuner.frequency", 1004);
    expect(stepped.client.sent).toEqual([{ subunit: "TUN", func: "AMFREQ", value: "1000" }]);
    const plain = await tunerSetup({ MAIN: { PWR: "On" }, TUN: { BAND: "FM", FMFREQ: "98.10" } });
    void plain.controller.handleWrite("tuner.frequency", 98130);
    expect(plain.client.sent).toEqual([{ subunit: "TUN", func: "FMFREQ", value: "98.13" }]);
  });
});

describe("YncaDeviceController unified player v2.0.0 (input-routed block)", () => {
  async function playerSetup(subunits: YncaCapabilities["subunits"]): Promise<{
    controller: YncaDeviceController;
    client: FakeClient;
    objects: Array<{ id: string; def: ObjectDef }>;
    acked: Array<{ id: string; value: unknown }>;
  }> {
    const client = new FakeClient();
    client.capabilities = { model: "RX-A810", subunits };
    const { objects, acked, deps } = makeDeps(client);
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    return { controller, client, objects, acked };
  }

  test("a source's values land in the block of the zone LISTENING to it — and only there", async () => {
    const s = await playerSetup({
      MAIN: { PWR: "On", INP: "NET RADIO" },
      NETRADIO: { PLAYBACKINFO: "Play", STATION: "Radio X" },
      USB: { PLAYBACKINFO: "Stop", SONG: "Old Song" },
    });
    // The seed routed only the LISTENING source's values into the flat block.
    expect(s.acked).toContainEqual({ id: "living.player.station", value: "Radio X" });
    expect(s.acked).not.toContainEqual({ id: "living.player.track", value: "Old Song" });
    // A live push from the idle source is dropped; from the active one it lands.
    s.acked.length = 0;
    s.client.emit({ subunit: "USB", func: "SONG", value: "Other" });
    s.client.emit({ subunit: "NETRADIO", func: "STATION", value: "Radio Y" });
    expect(s.acked).toEqual([{ id: "living.player.station", value: "Radio Y" }]);
  });

  test("an input switch clears the block, shows the source and asks the new source for its state", async () => {
    const s = await playerSetup({
      MAIN: { PWR: "On", INP: "NET RADIO" },
      NETRADIO: { PLAYBACKINFO: "Play", STATION: "Radio X" },
      USB: { PLAYBACKINFO: "Stop", SONG: "Old Song" },
    });
    s.acked.length = 0;
    s.client.gets.length = 0;
    s.client.emit({ subunit: "MAIN", func: "INP", value: "USB" });
    expect(s.acked).toContainEqual({ id: "living.player.station", value: "" });
    expect(s.acked).toContainEqual({ id: "living.player.source", value: "USB" });
    expect(s.client.gets).toContainEqual({ subunit: "USB", func: "PLAYBACKINFO" });
    // Switching to a non-player input clears again and empties the source display.
    s.acked.length = 0;
    s.client.emit({ subunit: "MAIN", func: "INP", value: "HDMI1" });
    expect(s.acked).toContainEqual({ id: "living.player.playback", value: 2 });
    expect(s.acked).toContainEqual({ id: "living.player.source", value: "" });
  });

  // The 2010/2011 lists say `Single`, the iPod sources and every list from 2012 on say `One`; the
  // adapter sent `Single` everywhere and a newer receiver refused it (audit 2026-09-24, B6).
  test("repeat-one goes out in the word the device speaks", async () => {
    const write = async (subunits: YncaCapabilities["subunits"]): Promise<unknown[]> => {
      const s = await playerSetup(subunits);
      s.client.sent.length = 0;
      void s.controller.handleWrite("player.repeat", 1);
      return s.client.sent;
    };
    const usb = { PLAYBACKINFO: "Play", REPEAT: "Off" };
    // 2012 generation (SERVER source) → One; 2010/2011 generation (PC source) → Single.
    expect(await write({ MAIN: { PWR: "On", INP: "USB" }, USB: usb, SERVER: { PLAYBACKINFO: "Stop" } })).toEqual([
      { subunit: "USB", func: "REPEAT", value: "One" },
    ]);
    expect(await write({ MAIN: { PWR: "On", INP: "USB" }, USB: usb, PC: { PLAYBACKINFO: "Stop" } })).toEqual([
      { subunit: "USB", func: "REPEAT", value: "Single" },
    ]);
    // The word the device reported beats the generation guess.
    expect(
      await write({ MAIN: { PWR: "On", INP: "USB" }, USB: { PLAYBACKINFO: "Play", REPEAT: "One" }, PC: {} }),
    ).toEqual([{ subunit: "USB", func: "REPEAT", value: "One" }]);
    // An iPod says One in every list, next to a PC source too.
    expect(
      await write({ MAIN: { PWR: "On", INP: "iPod" }, IPOD: { PLAYBACKINFO: "Play", REPEAT: "Off" }, PC: {} }),
    ).toEqual([{ subunit: "IPOD", func: "REPEAT", value: "One" }]);
  });

  test("a transport write goes to the subunit the zone is listening to — claim with proof", async () => {
    const s = await playerSetup({
      MAIN: { PWR: "On", INP: "USB" },
      USB: { PLAYBACKINFO: "Play" },
    });
    s.client.sent.length = 0;
    void s.controller.handleWrite("player.playback", 0);
    void s.controller.handleWrite("player.next", true);
    expect(s.client.sent).toEqual([
      { subunit: "USB", func: "PLAYBACK", value: "Pause" },
      { subunit: "USB", func: "PLAYBACK", value: "Skip Fwd" },
    ]);
    // Not listening to a player source → the write is dropped, nothing goes on the wire.
    s.client.emit({ subunit: "MAIN", func: "INP", value: "HDMI1" });
    s.client.sent.length = 0;
    void s.controller.handleWrite("player.playback", 0);
    expect(s.client.sent).toEqual([]);
  });

  test("a present zone gets its own player mirror and its own input routing", async () => {
    const s = await playerSetup({
      MAIN: { PWR: "On", INP: "HDMI1" },
      ZONE2: { PWR: "On", INP: "NET RADIO" },
      NETRADIO: { PLAYBACKINFO: "Play", STATION: "Radio X" },
    });
    // The zone mirror exists; a zone-less device would not get one.
    expect(s.objects.some(o => o.id === "living.multiroom.zone2.player.playback")).toBe(true);
    // The value went to zone2's block, NOT to main (main listens to HDMI).
    expect(s.acked).toContainEqual({ id: "living.multiroom.zone2.player.station", value: "Radio X" });
    expect(s.acked).not.toContainEqual({ id: "living.player.station", value: "Radio X" });
    // A zone-prefixed transport write routes over zone2's source.
    s.client.sent.length = 0;
    void s.controller.handleWrite("multiroom.zone2.player.playback", 2);
    expect(s.client.sent).toEqual([{ subunit: "NETRADIO", func: "PLAYBACK", value: "Stop" }]);
  });
});

describe("YncaDeviceController player review fixes (2.0.0 pre-release audit)", () => {
  async function auditSetup(subunits: YncaCapabilities["subunits"]): Promise<{
    controller: YncaDeviceController;
    client: FakeClient;
    acked: Array<{ id: string; value: unknown }>;
  }> {
    const client = new FakeClient();
    client.capabilities = { model: "RX-A810", subunits };
    const { acked, deps } = makeDeps(client);
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    return { controller, client, acked };
  }

  test("bluetooth STATUS states are device-global — they land even while no zone plays that source", async () => {
    const s = await auditSetup({
      MAIN: { PWR: "On", INP: "HDMI1" },
      BT: { PLAYBACKINFO: "Stop", CONNECTINFO: "Disconnected", DEVICENAME: "" },
    });
    s.acked.length = 0;
    // A phone pairs in the background while the receiver plays HDMI — the pairing
    // status must not be dropped by the zone routing (it is not a block value).
    s.client.emit({ subunit: "BT", func: "CONNECTINFO", value: "Connected" });
    s.client.emit({ subunit: "BT", func: "DEVICENAME", value: "Pixel" });
    expect(s.acked).toContainEqual({ id: "living.player.bluetooth.connected", value: true });
    expect(s.acked).toContainEqual({ id: "living.player.bluetooth.deviceName", value: "Pixel" });
  });

  // Y-01, the rule of MusicCast's clearIdle (fleet suite D6/C26b, 2026-10-22): an input not known is no "plays nothing".
  test("a zone whose input did not answer keeps its block until the input comes, then it is seeded", async () => {
    const s = await auditSetup({
      MAIN: { PWR: "On", INP: "NET RADIO" },
      ZONE2: { PWR: "On" },
      NETRADIO: { PLAYBACKINFO: "Play" },
    });
    expect(s.acked.some(ack => ack.id.startsWith("living.multiroom.zone2.player."))).toBe(false);
    s.client.emit({ subunit: "ZONE2", func: "INP", value: "HDMI1" });
    expect(s.acked).toContainEqual({ id: "living.multiroom.zone2.player.source", value: "" });
    expect(s.acked).toContainEqual({ id: "living.multiroom.zone2.player.playback", value: 2 });
  });

  test("the source display is seeded at start — a device already playing must not show it empty", async () => {
    const s = await auditSetup({
      MAIN: { PWR: "On", INP: "NET RADIO" },
      ZONE2: { PWR: "On", INP: "HDMI1" },
      NETRADIO: { PLAYBACKINFO: "Play" },
    });
    expect(s.acked).toContainEqual({ id: "living.player.source", value: "NET RADIO" });
    expect(s.acked).toContainEqual({ id: "living.multiroom.zone2.player.source", value: "" });
    // The idle zone's block is seeded with its cleared shape (only the states the
    // device has), while the playing zone keeps its routed values.
    expect(s.acked).toContainEqual({ id: "living.multiroom.zone2.player.playback", value: 2 });
    expect(s.acked).not.toContainEqual({ id: "living.player.playback", value: 2 });
  });
});

describe("YncaDeviceController test-audit hardening (2.0.1)", () => {
  test("a frequency write on a device WITHOUT a tuner sends nothing (claim with proof)", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "WXA-50", subunits: { MAIN: { PWR: "On", INP: "HDMI1" } } };
    const { deps } = makeDeps(client);
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    client.sent.length = 0;
    void controller.handleWrite("tuner.frequency", 98100);
    void controller.handleWrite("tuner.preset", 3);
    expect(client.sent).toEqual([]);
  });

  const INPUT_CASES: Array<[string, string]> = [
    ["NET RADIO", "NETRADIO"],
    ["Bluetooth", "BT"],
    ["AirPlay", "AIRPLAY"],
    ["iPod (USB)", "IPODUSB"],
    ["Spotify", "SPOTIFY"],
    ["SERVER", "SERVER"],
  ];

  test.each(INPUT_CASES)("the INP value %s routes the player block to subunit %s", async (input, subunit) => {
    // The normalization (uppercase, strip non-alphanumerics) exists exactly for the
    // hard names — a regex regression must fail here, not only on trivial inputs.
    const client = new FakeClient();
    client.capabilities = {
      model: "RX-A810",
      subunits: { MAIN: { PWR: "On", INP: "HDMI1" }, [subunit]: { PLAYBACKINFO: "Stop" } },
    };
    const { acked, deps } = makeDeps(client);
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    acked.length = 0;
    client.emit({ subunit: "MAIN", func: "INP", value: input });
    client.emit({ subunit, func: "PLAYBACKINFO", value: "Play" });
    expect(acked).toContainEqual({ id: "living.player.source", value: input });
    expect(acked).toContainEqual({ id: "living.player.playback", value: 1 });
  });
});

describe("YncaDeviceController capability persistence (standby must not shrink it)", () => {
  test("a background refresh while the device stands by keeps every proven ability in the memory", async () => {
    const richSubunits = {
      SYS: { MODELNAME: "RX", VERSION: "1.0" },
      MAIN: { PWR: "On", VOL: "-30.0" },
      NETRADIO: { PLAYBACKINFO: "Play", STATION: "Radio X" },
    };
    let stored: Record<string, unknown> = {};
    const memory = new ProbeMemory(
      { __schema: DISCOVERY_SCHEMA, yncaCapabilities: { model: "RX", firmware: "1.0", subunits: richSubunits } },
      entries => {
        stored = entries;
      },
    );
    const client = new FakeClient();
    // The live identity matches the memory (fast path) — but the refresh runs while
    // the device stands by: the media subunit answers nothing at all.
    client.capabilities = {
      model: "RX",
      subunits: { SYS: { MODELNAME: "RX", VERSION: "1.0" }, MAIN: { PWR: "Standby", VOL: "-50.5" } },
    };
    const { deps } = makeDeps(client);
    (deps as { probeMemory?: ProbeMemory }).probeMemory = memory;
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    await new Promise(resolve => setImmediate(resolve));
    const caps = stored.yncaCapabilities as { subunits: Record<string, Record<string, string>> };
    // The proven media ability survives the standby refresh; fresh values win.
    expect(caps.subunits.NETRADIO).toEqual({ PLAYBACKINFO: "Play", STATION: "Radio X" });
    expect(caps.subunits.MAIN.PWR).toBe("Standby");
  });
});

describe("YncaDeviceController — the standby menu claim is marked unproven (audit 2026-09-06)", () => {
  test("a receiver in standby claims the menus, but not as a proof", async () => {
    // A receiver answers @RESTRICTED for its media subunits while it sleeps, which cannot be
    // told apart from "cannot browse" — so the claim is kept rather than stripping the menus
    // off a device that serves them once it is on. It must NOT outrank a transport that
    // proved it, or #613 comes back through the standby door.
    const client = new FakeClient();
    client.capabilities = {
      model: "RX-V473",
      subunits: { MAIN: { PWR: "Standby" }, NETRADIO: { PLAYBACKINFO: "Stop" } },
    };
    const { objects, deps } = makeDeps(client);
    await new YncaDeviceController("living", { ...deps, gate: testGate() }).start();

    const browse = objects.filter(entry => entry.id.startsWith("living.player.browse."));
    expect(browse.length).toBeGreaterThan(0);
    expect(browse.every(entry => entry.def.unproven === true)).toBe(true);
  });

  test("an awake receiver that answers the list probe claims it as proven", async () => {
    const client = new FakeClient();
    client.capabilities = {
      model: "RX-A810",
      subunits: { MAIN: { PWR: "On" }, NETRADIO: { PLAYBACKINFO: "Play" } },
    };
    client.listSubunits = ["NETRADIO"];
    const { objects, deps } = makeDeps(client);
    await new YncaDeviceController("living", { ...deps, gate: testGate() }).start();

    const browse = objects.filter(entry => entry.id.startsWith("living.player.browse."));
    expect(browse.length).toBeGreaterThan(0);
    expect(browse.some(entry => entry.def.unproven)).toBe(false);
  });
});

describe("YNCA dropdowns from proof — inputs narrowed by evidence, observed values, BASIC (2026-09-09)", () => {
  const identity = { MODELNAME: "RX-V473", VERSION: "1.0" };
  const statesOf = (objects: Array<{ id: string; def: ObjectDef }>, id: string): Record<string, string> =>
    objects.find(o => o.id === id)?.def.common.states ?? {};

  test("the input dropdown per zone follows the probe: absent sources gone, Main Zone Sync on the zone only", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN", "ZONE2", "NETRADIO", "TUN"];
    client.capabilities = {
      model: "RX-V473",
      subunits: {
        SYS: identity,
        MAIN: { PWR: "On", INP: "HDMI1" },
        ZONE2: { PWR: "On", INP: "Main Zone Sync" },
        NETRADIO: { AVAIL: "Ready" },
        TUN: { AVAIL: "Ready" },
      },
    };
    const { objects, deps } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    expect(statesOf(objects, "living.input")).not.toHaveProperty("Spotify");
    expect(statesOf(objects, "living.input")).toHaveProperty("NET RADIO");
    expect(statesOf(objects, "living.input")).toHaveProperty("HDMI1");
    expect(statesOf(objects, "living.input")).not.toHaveProperty("Main Zone Sync");
    expect(statesOf(objects, "living.multiroom.zone2.input")).toHaveProperty("Main Zone Sync");
  });

  test("a blind sweep (no AVAIL answer) narrows nothing", async () => {
    const client = new FakeClient();
    client.availableSubunits = []; // the device ignores AVAIL — the probe answers nothing
    client.capabilities = {
      model: "RX-V473",
      subunits: { SYS: identity, MAIN: { PWR: "On", INP: "HDMI1" }, NETRADIO: { AVAIL: "Ready" } },
    };
    const { objects, deps } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    expect(statesOf(objects, "living.input")).toHaveProperty("Spotify");
  });

  test("the XML declaration the device remembered judges a source absent and adds its input names", async () => {
    const client = new FakeClient();
    client.capabilities = {
      model: "RX-V6A",
      subunits: { SYS: { MODELNAME: "RX-V6A", VERSION: "1.0" }, MAIN: { PWR: "On", INP: "HDMI1" } },
    };
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      [MEMORY_KEY.xmlConfig]: { features: { Spotify: false }, inputNames: { HDMI1: "TV", AV7: "Plattenspieler" } },
    });
    const { objects, deps } = makeDeps(client);
    await new YncaDeviceController("living", { ...deps, probeMemory: memory }).start();
    const inputs = statesOf(objects, "living.input");
    expect(inputs).not.toHaveProperty("Spotify");
    expect(inputs).toHaveProperty("AV7");
  });

  test("a remembered subunit snapshot of another firmware is not used for narrowing", async () => {
    const client = new FakeClient();
    client.capabilities = {
      model: "RX-V473",
      subunits: { SYS: { MODELNAME: "RX-V473", VERSION: "2.0" }, MAIN: { PWR: "On", INP: "HDMI1" } },
    };
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      yncaCapabilities: { model: "RX-V473", firmware: "2.0", subunits: client.capabilities.subunits },
    });
    // A snapshot as one is kept today: it ASKED Spotify and found only MAIN — so Spotify would be judged absent.
    const cache = createSubunitCache(
      { schema: DISCOVERY_SCHEMA, subunits: ["MAIN"], probed: ["MAIN", "SPOTIFY"], model: "RX-V473", firmware: "1.0" },
      () => {},
    );
    const { objects, deps } = makeDeps(client);
    await new YncaDeviceController("living", { ...deps, probeMemory: memory, subunitCache: cache }).start();
    // The stale snapshot says "MAIN only" — trusting it would strip every source. It is ignored.
    expect(statesOf(objects, "living.input")).toHaveProperty("Spotify");
  });

  test("a value the device reports joins the persisted observed list, and the next start's dropdown", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN"];
    client.capabilities = {
      model: "RX-A700",
      subunits: { SYS: { MODELNAME: "RX-A700", VERSION: "1.0" }, MAIN: { PWR: "On", HDMIOUT: "OUT" } },
    };
    const memory = new ProbeMemory();
    const first = makeDeps(client);
    await new YncaDeviceController("living", { ...first.deps, probeMemory: memory }).start();
    // The sweep value is offered at once …
    expect(statesOf(first.objects, "living.hdmi.output")).toHaveProperty("OUT");
    // … a value pushed later is remembered for the next start.
    client.emit({ subunit: "MAIN", func: "HDMIOUT", value: "OUT1 + 2" });
    const observed = memory.remembered<Record<string, Record<string, string[]>>>("yncaObserved");
    expect(observed?.MAIN?.HDMIOUT).toEqual(expect.arrayContaining(["OUT", "OUT1 + 2"]));
  });

  test("BASIC is asked once per present zone before the sweep, and its answers count as proof", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN", "ZONE2"];
    client.capabilities = {
      model: "X",
      subunits: { SYS: { MODELNAME: "X", VERSION: "1" }, MAIN: { PWR: "On" }, ZONE2: { PWR: "On" } },
    };
    const { deps, created } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    expect(client.bundlesAsked.filter(pair => pair.endsWith(":BASIC"))).toEqual(["MAIN:BASIC", "ZONE2:BASIC"]);
    expect(created).toContain("living.multiroom.zone2.power");
    // A function BASIC answered is not asked again individually.
    const individual = client.requests.flat().filter(get => get.subunit === "ZONE2" && get.func === "PWR");
    expect(individual).toHaveLength(0);
  });

  test("the trigger zone list is derived from the zones the device has", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN", "ZONE2", "ZONE3"];
    client.capabilities = {
      model: "RX-A2000",
      subunits: {
        SYS: { MODELNAME: "RX-A2000", VERSION: "1", TRIG1ZONE: "All" },
        MAIN: { PWR: "On" },
        ZONE2: { PWR: "On" },
        ZONE3: { PWR: "On" },
      },
    };
    const { objects, deps } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    expect(Object.keys(statesOf(objects, "living.advanced.trigger1Zone"))).toEqual([
      "Main Zone",
      "Zone2",
      "Zone3",
      "All",
    ]);
  });

  test("an enum with no candidates and no observation is a plain string, not an empty dropdown", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN"];
    client.capabilities = {
      model: "X",
      subunits: { SYS: { MODELNAME: "X", VERSION: "1", SPPATTERN1AMP: "" }, MAIN: { PWR: "On" } },
    };
    const { objects, deps } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    expect(objects.find(o => o.id === "living.advanced.speakers.pattern1Amp")?.def.common.states).toBeUndefined();
  });
});

describe("the completed command lists in the controller (coverage audit 2026-09-09)", () => {
  test("every bundle of a present subunit is asked before the sweep, in one request list", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN", "TUN", "NETRADIO"];
    client.capabilities = {
      model: "RX-V671",
      subunits: {
        SYS: { MODELNAME: "RX-V671", VERSION: "1" },
        MAIN: { PWR: "On" },
        TUN: { BAND: "FM" },
        NETRADIO: { PLAYBACKINFO: "Play" },
      },
    };
    const { deps } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    expect(client.bundlesAsked).toEqual(
      expect.arrayContaining(["MAIN:BASIC", "MAIN:SCENENAME", "TUN:SIGINFO", "TUN:RDSINFO", "NETRADIO:METAINFO"]),
    );
    expect(client.bundlesAsked.some(pair => pair.startsWith("ZONE2:"))).toBe(false);
    // One request list carried them all (identity, probe, bundles, sweep) — the fifth is the menu probe.
    expect(client.requests).toHaveLength(5);
    expect(client.requests[4].every(get => get.func === "LISTINFO")).toBe(true);
  });

  test("a zone's scenes get their titles on the dropdown and a list of their own", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN", "ZONE2"];
    client.capabilities = {
      model: "RX-A2020",
      subunits: {
        SYS: { MODELNAME: "RX-A2020", VERSION: "1" },
        MAIN: { PWR: "On", SCENE1NAME: "BD/DVD" },
        ZONE2: { PWR: "On", SCENE1NAME: "Radio", SCENE2NAME: "Net", SCENE4NAME: "Party" },
      },
    };
    const { objects, deps, acked } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    expect(objects.find(o => o.id === "living.multiroom.zone2.scene.recall")?.def.common.states).toEqual({
      1: "Radio",
      2: "Net",
      4: "Party",
    });
    expect(acked).toContainEqual({
      id: "living.multiroom.zone2.scene.list",
      value: JSON.stringify([
        { num: 1, title: "Radio" },
        { num: 2, title: "Net" },
        { num: 4, title: "Party" },
      ]),
    });
    // The main zone keeps its own list untouched by the zone's.
    expect(acked).toContainEqual({ id: "living.scene.list", value: JSON.stringify([{ num: 1, title: "BD/DVD" }]) });
  });

  test("trigger output 2's zone list is derived from the zones the device has, like trigger 1's", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN", "ZONE2"];
    client.capabilities = {
      model: "RX-A3020",
      subunits: {
        SYS: { MODELNAME: "RX-A3020", VERSION: "1", TRIG2ZONE: "Zone2" },
        MAIN: { PWR: "On" },
        ZONE2: { PWR: "On" },
      },
    };
    const { objects, deps } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    expect(Object.keys(objects.find(o => o.id === "living.advanced.trigger2Zone")?.def.common.states ?? {})).toEqual([
      "Main Zone",
      "Zone2",
      "All",
    ]);
  });
});

describe("HD Radio in the tuner router (coverage audit 2026-09-09)", () => {
  async function hdSetup(
    subunits: YncaCapabilities["subunits"],
  ): Promise<{ controller: YncaDeviceController; client: FakeClient }> {
    const client = new FakeClient();
    client.availableSubunits = Object.keys(subunits).filter(subunit => subunit !== "SYS");
    client.capabilities = { model: "RX-A3020", subunits };
    const { deps } = makeDeps(client);
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    client.sent.length = 0;
    return { controller, client };
  }

  test("on a receiver whose tuner is HD Radio, frequency, band and preset writes go to HDRADIO", async () => {
    const s = await hdSetup({
      SYS: { MODELNAME: "RX-A3020", VERSION: "1" },
      MAIN: { PWR: "On" },
      HDRADIO: { BAND: "FM", FMFREQ: "98.10", AMFREQ: "1440", PRESET: "3", SEARCHMODE: "Preset", PRGSEL: "HD1" },
    });
    void s.controller.handleWrite("tuner.frequency", 101300);
    expect(s.client.sent).toEqual([{ subunit: "HDRADIO", func: "FMFREQ", value: "101.30" }]);
    s.client.sent.length = 0;
    void s.controller.handleWrite("tuner.band", "AM");
    expect(s.client.sent).toEqual([{ subunit: "HDRADIO", func: "BAND", value: "AM" }]);
    s.client.emit({ subunit: "HDRADIO", func: "BAND", value: "AM" });
    s.client.sent.length = 0;
    void s.controller.handleWrite("tuner.frequency", 1440);
    expect(s.client.sent).toEqual([{ subunit: "HDRADIO", func: "AMFREQ", value: "1440" }]);
    s.client.sent.length = 0;
    void s.controller.handleWrite("tuner.preset", 7);
    expect(s.client.sent).toEqual([{ subunit: "HDRADIO", func: "PRESET", value: "7" }]);
    s.client.sent.length = 0;
    void s.controller.handleWrite("tuner.hdRadio.program", "HD2");
    expect(s.client.sent).toEqual([{ subunit: "HDRADIO", func: "PRGSEL", value: "HD2" }]);
  });

  test("with TUN and HDRADIO both present the HD-capable subunit gets the writes", async () => {
    const s = await hdSetup({
      SYS: { MODELNAME: "RX-A3020", VERSION: "1" },
      MAIN: { PWR: "On" },
      TUN: { BAND: "FM", FMFREQ: "98.10" },
      HDRADIO: { BAND: "FM", FMFREQ: "98.10", PRESET: "3" },
    });
    void s.controller.handleWrite("tuner.frequency", 101300);
    expect(s.client.sent).toEqual([{ subunit: "HDRADIO", func: "FMFREQ", value: "101.30" }]);
    s.client.sent.length = 0;
    void s.controller.handleWrite("tuner.preset", 2);
    expect(s.client.sent).toEqual([{ subunit: "HDRADIO", func: "PRESET", value: "2" }]);
  });
});

describe("the YNCA pad dialect of the 2015 generation (RX-A850: @MAIN:CURSOR/MENU instead of LISTCURSOR/LISTMENU)", () => {
  const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
  async function padSetup(
    memory?: ProbeMemory,
    probe?: Record<string, "known" | "undefined" | "unclear">,
  ): Promise<{
    client: FakeClient;
    refuse: (command: string, verdict: "restricted" | "undefined") => void;
    controller: YncaDeviceController;
    probes: string[][];
  }> {
    const client = new FakeClient();
    const probes: string[][] = [];
    client.probeKnown = (_subunit: string, funcs: readonly string[]) => {
      probes.push([...funcs]);
      return Promise.resolve(probe ?? {});
    };
    client.availableSubunits = ["MAIN", "NETRADIO"];
    client.listSubunits = ["NETRADIO"];
    client.capabilities = {
      model: "RX-A850",
      subunits: {
        SYS: { MODELNAME: "RX-A850", VERSION: "1" },
        MAIN: { PWR: "On", INP: "NET RADIO" },
        NETRADIO: { PLAYBACKINFO: "Play" },
      },
    };
    const { deps } = makeDeps(client);
    deps.gate = testGate();
    if (memory) {
      deps.probeMemory = memory;
    }
    let refuse: ((command: string, verdict: "restricted" | "undefined") => void) | undefined;
    client.onRefusal = (handler): void => {
      refuse = handler;
    };
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    client.sent.length = 0;
    return { client, refuse: refuse!, controller, probes };
  }

  // The dialect comes from a side-effect-free, bracketed probe — never from a key press: 2.12.0 took
  // a background read's refusal for the verdict on a pad key and switched a 2012 receiver's pad to
  // CURSOR for good (audit 2026-09-24, B3).
  test("the dialect is set by the bracketed probe and remembered as proven", async () => {
    const zone = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const s = await padSetup(zone, { LISTCURSOR: "undefined", CURSOR: "known" });
    expect(s.probes).toEqual([["LISTCURSOR", "CURSOR"]]);
    expect(zone.remembered("yncaPadDialect")).toEqual({ dialect: "zone", proven: true });
    void s.controller.handleWrite("remote.cursor", "return");
    expect(s.client.sent).toEqual([{ subunit: "MAIN", func: "CURSOR", value: "Return" }]);
    const list = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const t = await padSetup(list, { LISTCURSOR: "known", CURSOR: "undefined" });
    expect(list.remembered("yncaPadDialect")).toEqual({ dialect: "list", proven: true });
    void t.controller.handleWrite("remote.cursor", "up");
    expect(t.client.sent).toEqual([{ subunit: "MAIN", func: "LISTCURSOR", value: "Up" }]);
  });

  test("a proven dialect in the memory is used without asking again", async () => {
    for (const dialect of ["list", "zone"] as const) {
      const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA, yncaPadDialect: { dialect, proven: true } });
      const s = await padSetup(memory, { LISTCURSOR: "known", CURSOR: "known" });
      expect(s.probes).toEqual([]);
      void s.controller.handleWrite("remote.cursor", "up");
      expect(s.client.sent).toEqual([
        { subunit: "MAIN", func: dialect === "list" ? "LISTCURSOR" : "CURSOR", value: "Up" },
      ]);
    }
  });

  test("an unclear probe keeps the list dialect and remembers nothing; a 2.12.0 string is not trusted", async () => {
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA, yncaPadDialect: "zone" });
    const s = await padSetup(memory, { LISTCURSOR: "unclear", CURSOR: "unclear" });
    expect(s.probes).toHaveLength(1);
    expect(memory.remembered("yncaPadDialect")).toBe("zone");
    void s.controller.handleWrite("remote.cursor", "up");
    expect(s.client.sent).toEqual([{ subunit: "MAIN", func: "LISTCURSOR", value: "Up" }]);
  });

  test("a single refused key never persists a dialect by itself — it only triggers one re-probe", async () => {
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const s = await padSetup(memory, { LISTCURSOR: "known", CURSOR: "known" });
    void s.controller.handleWrite("remote.cursor", "up");
    s.refuse("@MAIN:LISTCURSOR=Up", "restricted");
    s.refuse("@MAIN:LISTCURSOR=Up", "undefined");
    await flush();
    expect(s.probes).toHaveLength(2); // the start probe and the one re-probe
    expect(memory.remembered("yncaPadDialect")).toEqual({ dialect: "list", proven: true });
    s.refuse("@MAIN:LISTCURSOR=Up", "undefined");
    await flush();
    expect(s.probes).toHaveLength(2); // once per session
    expect(s.client.sent).toEqual([{ subunit: "MAIN", func: "LISTCURSOR", value: "Up" }]);
  });

  test("a re-probe that proves the other dialect switches and sends the refused key once more", async () => {
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const s = await padSetup(memory, { LISTCURSOR: "unclear", CURSOR: "unclear" });
    s.client.probeKnown = () => Promise.resolve({ LISTCURSOR: "undefined", CURSOR: "known" });
    void s.controller.handleWrite("remote.cursor", "up");
    s.refuse("@MAIN:LISTCURSOR=Up", "undefined");
    await flush();
    expect(s.client.sent).toEqual([
      { subunit: "MAIN", func: "LISTCURSOR", value: "Up" },
      { subunit: "MAIN", func: "CURSOR", value: "Up" },
    ]);
    expect(memory.remembered("yncaPadDialect")).toEqual({ dialect: "zone", proven: true });
  });

  // A re-probe that comes back unclear proves nothing — the dialect proven before stays remembered (2026-10-02) AND
  // in use: the fallback word of an unproven start switched a proven ZONE pad to LIST for the rest of the session,
  // and every later key went out in the wrong dialect (review 2026-10-05, A38).
  test("an unclear re-probe keeps the dialect proven before — remembered and in use", async () => {
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA, yncaPadDialect: { dialect: "zone", proven: true } });
    const s = await padSetup(memory, {});
    s.client.probeKnown = () => Promise.resolve({ LISTCURSOR: "unclear", CURSOR: "unclear" });
    void s.controller.handleWrite("remote.cursor", "up");
    s.refuse("@MAIN:CURSOR=Up", "undefined");
    await flush();
    await flush();
    expect(memory.remembered("yncaPadDialect")).toEqual({ dialect: "zone", proven: true });
    void s.controller.handleWrite("remote.cursor", "down");
    expect(s.client.sent).toEqual([
      { subunit: "MAIN", func: "CURSOR", value: "Up" },
      { subunit: "MAIN", func: "CURSOR", value: "Down" },
    ]);
  });

  test("a re-probe that finds no pad at all takes the keys away instead of sending them in the list words", async () => {
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA, yncaPadDialect: { dialect: "zone", proven: true } });
    const s = await padSetup(memory, {});
    s.client.probeKnown = () => Promise.resolve({ LISTCURSOR: "undefined", CURSOR: "undefined" });
    void s.controller.handleWrite("remote.cursor", "up");
    s.refuse("@MAIN:CURSOR=Up", "undefined");
    for (let i = 0; i < 10; i++) {
      await flush();
    }
    expect(memory.remembered("yncaPadDialect")).toEqual({ dialect: "none", proven: true });
    s.client.sent.length = 0;
    void s.controller.handleWrite("remote.cursor", "down");
    await flush();
    expect(s.client.sent.filter(m => /CURSOR/.test(m.func))).toEqual([]);
  });
});

describe("the observed-values store is bounded", () => {
  test("a misbehaving device cannot grow one function's observed list past the ceiling", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN"];
    client.capabilities = {
      model: "RX-A700",
      subunits: { SYS: { MODELNAME: "RX-A700", VERSION: "1.0" }, MAIN: { PWR: "On", HDMIOUT: "OUT" } },
    };
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const { deps } = makeDeps(client);
    await new YncaDeviceController("living", { ...deps, probeMemory: memory }).start();
    for (let i = 0; i < MAX_OBSERVED_VALUES + 20; i++) {
      client.emit({ subunit: "MAIN", func: "HDMIOUT", value: `Value ${i}` });
    }
    const observed = memory.remembered<Record<string, Record<string, string[]>>>("yncaObserved");
    expect(observed?.MAIN?.HDMIOUT).toHaveLength(MAX_OBSERVED_VALUES);
  });
});

describe("YncaDeviceController sweep plan (2.7.0 — zone table, SYS families, absent sources)", () => {
  const asked = (client: FakeClient): string[] =>
    client.requests
      .filter(list => !list.every(get => get.func === "AVAIL") && !list.every(get => BUNDLE_FUNCS.has(get.func)))
      .flatMap(list => list.map(get => `${get.subunit}:${get.func}`));

  test("the skip is invisible: BASIC answered ZONE4:VOL, its object exists, the individual GET was never sent", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN", "ZONE4"];
    // A zone 4 that — against every list and capture — carries a volume: its BASIC says so.
    client.capabilities = {
      model: "RX",
      subunits: { MAIN: { PWR: "On" }, ZONE4: { PWR: "On", INP: "AUDIO1", SLEEP: "Off", VOL: "-40.0", MUTE: "Off" } },
    };
    const { objects, deps } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    const volume = objects.find(o => o.id === "living.multiroom.zone4.volume");
    expect(volume?.def.common).toMatchObject({ type: "number", min: -80.5, max: 16.5 });
    expect(objects.some(o => o.id === "living.multiroom.zone4.mute")).toBe(true);
    expect(client.bundlesAsked).toContain("ZONE4:BASIC");
    const gets = asked(client);
    expect(gets).not.toContain("ZONE4:VOL");
    expect(gets).not.toContain("ZONE4:MUTE");
    expect(gets).not.toContain("ZONE4:MAXVOL");
    expect(gets).toContain("ZONE4:ZONENAME");
  });

  test("a zone is asked only what the evidence ever showed there; the main zone everything", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN", "ZONE2"];
    client.capabilities = { model: "RX", subunits: { MAIN: { PWR: "On" }, ZONE2: { PWR: "On" } } };
    await new YncaDeviceController("living", makeDeps(client).deps).start();
    const gets = asked(client);
    expect(gets).not.toContain("ZONE2:SOUNDPRG");
    expect(gets).not.toContain("ZONE2:PUREDIRMODE");
    expect(gets).not.toContain("ZONE2:HDMIOUT");
    expect(gets).toContain("ZONE2:ENHANCER");
    expect(gets).toContain("ZONE2:MAXVOL");
    expect(gets).toContain("MAIN:SOUNDPRG");
    expect(gets).toContain("MAIN:PUREDIRMODE");
  });

  test("a SYS family is asked in a second pass only when its head answered", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN"];
    client.capabilities = {
      model: "RX-A3020",
      subunits: { SYS: { MODELNAME: "RX-A3020", TRIG2ZONE: "Main Zone" }, MAIN: { PWR: "On" } },
    };
    await new YncaDeviceController("living", makeDeps(client).deps).start();
    // identity, AVAIL, bundles, first pass, second pass
    expect(client.requests).toHaveLength(5);
    const first = client.requests[3].map(get => `${get.subunit}:${get.func}`);
    const second = client.requests[4].map(get => `${get.subunit}:${get.func}`);
    expect(first).toContain("SYS:TRIG2ZONE");
    expect(first).toContain("SYS:SPPATTERN2AMP");
    expect(first).not.toContain("SYS:TRIG2MANUAL");
    expect(first).not.toContain("SYS:SPPATTERN2CENTCNFG");
    expect(second).toContain("SYS:TRIG2MANUAL");
    expect(second).toContain("SYS:TRIG2INPHDMI1");
    // The second speaker pattern's head did not answer — its family is not asked at all.
    expect(second.every(key => key.startsWith("SYS:TRIG2"))).toBe(true);
  });

  test("no family head answered → no second pass", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN"];
    client.capabilities = { model: "RX-V473", subunits: { SYS: { MODELNAME: "RX-V473" }, MAIN: { PWR: "On" } } };
    await new YncaDeviceController("living", makeDeps(client).deps).start();
    expect(client.requests).toHaveLength(4);
    expect(asked(client).some(key => key.startsWith("SYS:TRIG2") && key !== "SYS:TRIG2ZONE")).toBe(false);
  });

  test("per-input functions of a source proved absent are not asked; physical inputs always are", async () => {
    const client = new FakeClient();
    // AIRPLAY and USB answered the probe; SPOTIFY and BT were probed and stayed silent — proof
    // of absence (a subunit never probed would keep its source: silence is no proof).
    client.availableSubunits = ["MAIN", "AIRPLAY", "USB"];
    client.capabilities = {
      model: "RX",
      subunits: { MAIN: { PWR: "On" }, AIRPLAY: { AVAIL: "Ready" }, USB: { AVAIL: "Ready" } },
    };
    await new YncaDeviceController("living", makeDeps(client).deps).start();
    const gets = asked(client);
    expect(gets).toContain("SYS:TRIG1INPAIRPLAY");
    expect(gets).toContain("SYS:INPNAMEUSB");
    expect(gets).toContain("SYS:TRIG1INPHDMI1");
    expect(gets).toContain("SYS:INPNAMEAUDIO1");
    expect(gets).not.toContain("SYS:TRIG1INPSPOTIFY");
    expect(gets).not.toContain("SYS:INPNAMEBT");
    expect(gets).not.toContain("SYS:TRIG1INPBT");
  });

  test("the blind sweep (device ignores AVAIL) is not filtered — it loses speed, never features", async () => {
    const client = new FakeClient();
    // An empty AVAIL answer (only the closing marker answers): the device ignored the probe → blind sweep.
    client.availableSubunits = [];
    client.capabilities = { model: "RX", subunits: { SYS: { MODELNAME: "RX", VERSION: "1.0" }, MAIN: { PWR: "On" } } };
    await new YncaDeviceController("living", makeDeps(client).deps).start();
    const gets = asked(client);
    expect(gets).toContain("ZONE4:VOL");
    expect(gets).toContain("ZONE2:SOUNDPRG");
    expect(gets).toContain("SYS:TRIG1INPSPOTIFY");
    expect(gets).toContain("SYS:TRIG2MANUAL");
  });
});

describe("YncaDeviceController sweep plan on the fast path", () => {
  const flushAsync = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

  test("the background refresh follows the same plan — and the union keeps what a fuller sweep proved", async () => {
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      yncaCapabilities: {
        model: "RX",
        firmware: "1.0",
        // A shape a fuller (blind) sweep once proved: zone 2 answered a program — the table
        // would never ask it, the union must keep it anyway.
        subunits: {
          SYS: { MODELNAME: "RX", VERSION: "1.0" },
          MAIN: { PWR: "On" },
          ZONE2: { PWR: "On", SOUNDPRG: "Standard" },
        },
      },
    });
    const client = new FakeClient();
    client.capabilities = {
      model: "RX",
      subunits: { SYS: { MODELNAME: "RX", VERSION: "1.0" }, MAIN: { PWR: "On" }, ZONE2: { PWR: "Standby" } },
    };
    const { deps } = makeDeps(client);
    await new YncaDeviceController("living", { ...deps, probeMemory: memory }).start();
    await flushAsync();
    const background = client.requests[client.requests.length - 1].map(get => `${get.subunit}:${get.func}`);
    expect(background).toContain("MAIN:SOUNDPRG");
    expect(background).toContain("ZONE2:ENHANCER");
    expect(background).not.toContain("ZONE2:SOUNDPRG");
    expect(background).not.toContain("ZONE4:VOL");
    expect(background).not.toContain("SYS:TRIG2MANUAL");
    expect(background).toContain("SYS:TRIG2ZONE");
    const stored = memory.remembered<{ subunits: Record<string, Record<string, string>> }>("yncaCapabilities");
    expect(stored?.subunits.ZONE2.SOUNDPRG).toBe("Standard");
  });
});

describe("YncaDeviceController — the tree follows the device within the session (2.7.0)", () => {
  const flushAsync = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

  test("a value the device reports for the first time grows its dropdown in the SAME session", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "RX", subunits: { MAIN: { PWR: "On", SOUNDPRG: "Standard" } } };
    const { objects, deps } = makeDeps(client);
    await new YncaDeviceController("living", deps).start();
    const before = objects.filter(o => o.id === "living.soundProgram").pop();
    expect(before?.def.common.states).not.toHaveProperty("Enhanced");
    objects.length = 0;
    // The receiver reports a program the catalog's candidate list does not carry.
    client.emit({ subunit: "MAIN", func: "SOUNDPRG", value: "Enhanced" });
    await flushAsync();
    const after = objects.filter(o => o.id === "living.soundProgram").pop();
    expect(after?.def.common.states).toHaveProperty("Enhanced");
    // Only what changed is re-upserted — not the whole tree.
    expect(objects.some(o => o.id === "living.power")).toBe(false);
  });

  test("a function the background refresh answers for the first time becomes an object in the SAME session", async () => {
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      yncaCapabilities: {
        model: "RX",
        firmware: "1.0",
        subunits: { SYS: { MODELNAME: "RX", VERSION: "1.0" }, MAIN: { PWR: "On" } },
      },
    });
    const client = new FakeClient();
    // The device now answers a function the remembered shape does not carry.
    client.capabilities = {
      model: "RX",
      subunits: { SYS: { MODELNAME: "RX", VERSION: "1.0" }, MAIN: { PWR: "On", MUTE: "Off" } },
    };
    const { objects, deps } = makeDeps(client);
    await new YncaDeviceController("living", { ...deps, probeMemory: memory }).start();
    expect(objects.some(o => o.id === "living.mute")).toBe(false);
    await flushAsync();
    await flushAsync();
    expect(objects.some(o => o.id === "living.mute")).toBe(true);
  });

  test("a refresh that finds nothing new upserts nothing", async () => {
    const shape = {
      model: "RX",
      firmware: "1.0",
      subunits: { SYS: { MODELNAME: "RX", VERSION: "1.0" }, MAIN: { PWR: "On", MUTE: "Off" } },
    };
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA, yncaCapabilities: shape });
    const client = new FakeClient();
    client.capabilities = { model: "RX", subunits: shape.subunits };
    const { objects, deps } = makeDeps(client);
    await new YncaDeviceController("living", { ...deps, probeMemory: memory }).start();
    objects.length = 0;
    await flushAsync();
    await flushAsync();
    expect(objects).toEqual([]);
  });
});

describe("the pad of zones 2 and 3 (@ZONE2/@ZONE3:LISTCURSOR/LISTMENU — audit 2026-09-29, B9)", () => {
  /**
   * A 2012 Aventage (RX-A2020 list: SERVER, zones 2 and 3) whose zones answer the probe as given.
   *
   * @param verdicts the probe verdict per zone subunit
   * @param memory the device's memory
   */
  async function zoneSetup(
    verdicts: Record<string, "known" | "undefined" | "unclear">,
    memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA }),
  ): Promise<{ client: FakeClient; controller: YncaDeviceController; objects: string[]; probed: string[] }> {
    const client = new FakeClient();
    const probed: string[] = [];
    client.probeKnown = (subunit: string, funcs: readonly string[]) => {
      probed.push(`${subunit}:${funcs.join(",")}`);
      const answer: Record<string, "known" | "undefined" | "unclear"> =
        subunit === "MAIN" ? {} : { LISTCURSOR: verdicts[subunit] ?? "unclear" };
      return Promise.resolve(answer);
    };
    client.availableSubunits = ["MAIN", "ZONE2", "ZONE3", "SERVER"];
    client.capabilities = {
      model: "RX-A2020",
      subunits: {
        SYS: { MODELNAME: "RX-A2020", VERSION: "1" },
        MAIN: { PWR: "On", INP: "HDMI1" },
        ZONE2: { PWR: "On", INP: "TUNER" },
        ZONE3: { PWR: "On", INP: "TUNER" },
        SERVER: { PLAYBACKINFO: "Stop" },
      },
    };
    const { deps, created } = makeDeps(client);
    deps.gate = testGate();
    deps.probeMemory = memory;
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    client.sent.length = 0;
    return { client, controller, objects: created, probed };
  }

  test("a zone whose pad the probe proves gets it, in the generation's words, sent to the zone", async () => {
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const s = await zoneSetup({ ZONE2: "known", ZONE3: "undefined" }, memory);
    expect(s.objects).toContain("living.multiroom.zone2.remote.cursor");
    expect(s.objects).toContain("living.multiroom.zone2.remote.menu");
    expect(s.objects).not.toContain("living.multiroom.zone3.remote.cursor");
    expect(memory.remembered("yncaZonePads")).toEqual({ zone2: true, zone3: false });
    void s.controller.handleWrite("multiroom.zone2.remote.cursor", "return");
    void s.controller.handleWrite("multiroom.zone2.remote.menu", "display");
    expect(s.client.sent).toEqual([
      { subunit: "ZONE2", func: "LISTCURSOR", value: "Return" },
      { subunit: "ZONE2", func: "LISTMENU", value: "Display" },
    ]);
  });

  test("a remembered verdict is not probed again; an unclear one decides nothing", async () => {
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA, yncaZonePads: { zone2: true, zone3: false } });
    const s = await zoneSetup({}, memory);
    expect(s.probed.filter(probe => probe.startsWith("ZONE"))).toEqual([]);
    expect(s.objects).toContain("living.multiroom.zone2.remote.cursor");
    const fresh = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const t = await zoneSetup({ ZONE2: "unclear", ZONE3: "unclear" }, fresh);
    expect(t.objects).not.toContain("living.multiroom.zone2.remote.cursor");
    expect(fresh.remembered("yncaZonePads")).toBeUndefined();
  });

  test("another device behind the address voids the remembered verdicts and probes again", async () => {
    // The memory of an RX-V6A said zone 2 has no pad; the RX-A2020 now answering there has one.
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      yncaCapabilities: { model: "RX-V6A", firmware: "1.80", subunits: { SYS: { MODELNAME: "RX-V6A" } } },
      yncaZonePads: { zone2: false, zone3: false },
    });
    const s = await zoneSetup({ ZONE2: "known", ZONE3: "undefined" }, memory);
    expect(s.probed.filter(probe => probe.startsWith("ZONE"))).toEqual(["ZONE2:LISTCURSOR", "ZONE3:LISTCURSOR"]);
    expect(s.objects).toContain("living.multiroom.zone2.remote.cursor");
    expect(memory.remembered("yncaZonePads")).toEqual({ zone2: true, zone3: false });
  });
});

/**
 * The waits of the menu-proof catch-up after `PWR=On` — without the one wait of the read that completes a standby
 * read-in (30 s, beside the proofs), which a power-on also starts.
 *
 * @param waits every gate wait the controller made
 * @returns the proof waits
 */
function proofWaits(waits: readonly number[]): number[] {
  return waits.filter(ms => ms >= 5000 && ms !== 30_000);
}

describe("YncaDeviceController — what the receiver proved stays proven, and a standby connect catches up (forum 85413)", () => {
  /** Lets the queued catch-up steps and their (instant) waits run out. */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 60; i++) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  };

  /**
   * A 2012 receiver (SERVER present) with net radio and a zone 2, as the test asks.
   *
   * @param options how the device stands and what it remembers
   * @param options.power the main zone's power at connect
   * @param options.memory the device's memory
   * @param options.lists the sources that answer LISTINFO with a list
   * @param options.noMenus the others answer `@UNDEFINED` (no menus) instead of `@RESTRICTED` (not ready)
   * @param options.model the model the device reports
   * @param options.zone3 whether the receiver has a zone 3 too
   */
  async function proofSetup(options: {
    power: "On" | "Standby";
    memory?: ProbeMemory;
    lists?: string[];
    noMenus?: boolean;
    model?: string;
    zone3?: boolean;
  }): Promise<{
    client: FakeClient;
    controller: YncaDeviceController;
    objects: Array<{ id: string; def: ObjectDef }>;
    memory: ProbeMemory;
    waits: number[];
    listProbes: () => number;
  }> {
    const model = options.model ?? "RX-V475";
    const client = new FakeClient();
    client.listSubunits = options.lists ?? [];
    if (options.noMenus) {
      listInfoUndefined(client);
    }
    client.capabilities = {
      model,
      subunits: {
        SYS: { MODELNAME: model, VERSION: "1.0" },
        MAIN: { PWR: options.power, INP: "HDMI1" },
        ZONE2: { PWR: "Standby", INP: "TUNER" },
        ...(options.zone3 ? { ZONE3: { PWR: "Standby", INP: "TUNER" } } : {}),
        NETRADIO: { PLAYBACKINFO: "Stop" },
        SERVER: { PLAYBACKINFO: "Stop" },
      },
    };
    const waits: number[] = [];
    const memory = options.memory ?? new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const { deps, objects } = makeDeps(client);
    deps.gate = new CommandGate({
      minSpacingMs: 0,
      timers: {
        schedule: (h, ms) => {
          if (ms > 0) {
            waits.push(ms);
          }
          return setTimeout(h, 0);
        },
        cancel: t => clearTimeout(t as ReturnType<typeof setTimeout>),
      },
    });
    deps.probeMemory = memory;
    const controller = new YncaDeviceController("living", deps);
    await controller.start();
    const listProbes = (): number => client.requests.filter(gets => gets.every(get => get.func === "LISTINFO")).length;
    return { client, controller, objects, memory, waits, listProbes };
  }

  /**
   * The definition last written for an object.
   *
   * @param objects every upsert, in order
   * @param id the full object id
   * @returns the last definition, if any
   */
  const lastDef = (objects: Array<{ id: string; def: ObjectDef }>, id: string): ObjectDef | undefined =>
    objects.filter(entry => entry.id === id).at(-1)?.def;

  // 2026-10-02: a receiver in standby refuses many functions — a read then is incomplete. Switched on, the
  // functions are asked again and ADDED (never one taken away), and the read becomes complete.
  test("a standby read-in is completed after PWR=On: what standby refused is added, and the read says complete", async () => {
    const s = await proofSetup({ power: "Standby" });
    expect(s.controller.readComplete()).toBe(false);
    let completed = 0;
    s.controller.onReadComplete(() => completed++);
    // Switched on, the receiver answers what standby refused.
    s.client.capabilities = {
      model: "RX-V475",
      subunits: {
        ...s.client.capabilities.subunits,
        MAIN: { PWR: "On", INP: "HDMI1", VOL: "-40.0", MUTE: "Off" },
      },
    };
    s.client.emit({ subunit: "MAIN", func: "PWR", value: "On" });
    await settle();
    expect(s.controller.readComplete()).toBe(true);
    expect(completed).toBe(1);
    expect(s.objects.map(entry => entry.id)).toContain("living.volume");
    const caps = s.memory.remembered<{ awake?: boolean; subunits: Record<string, Record<string, string>> }>(
      "yncaCapabilities",
    );
    expect(caps?.awake).toBe(true);
    expect(caps?.subunits.NETRADIO).toBeDefined();
  });

  /**
   * How many full reads of the main zone the controller made (a sweep or a refresh asks MAIN:VOL).
   *
   * @param client the fake client
   * @returns the number of requests that asked MAIN:VOL
   */
  const reads = (client: FakeClient): number =>
    client.requests.filter(gets => gets.some(get => get.subunit === "MAIN" && get.func === "VOL")).length;

  test("two PWR=On lines in a row start one read, not two", async () => {
    const s = await proofSetup({ power: "Standby" });
    const before = reads(s.client);
    s.client.capabilities = {
      model: "RX-V475",
      subunits: { ...s.client.capabilities.subunits, MAIN: { PWR: "On", INP: "HDMI1", VOL: "-40.0" } },
    };
    // The receiver answers slowly, as a real one does: the first read is still running when the second line's
    // wait has passed.
    let release = (): void => {};
    const held = new Promise<void>(resolve => (release = resolve));
    const real = s.client.readCapabilities.bind(s.client);
    s.client.readCapabilities = gets => {
      const answer = real(gets);
      return held.then(() => answer);
    };
    s.client.emit({ subunit: "MAIN", func: "PWR", value: "On" });
    s.client.emit({ subunit: "MAIN", func: "PWR", value: "On" });
    await settle();
    release();
    await settle();
    expect(reads(s.client) - before).toBe(1);
  });

  test("a read that became complete in the meantime is not read again after PWR=On", async () => {
    const s = await proofSetup({ power: "Standby" });
    s.client.capabilities = {
      model: "RX-V475",
      subunits: { ...s.client.capabilities.subunits, MAIN: { PWR: "On", INP: "HDMI1", VOL: "-40.0" } },
    };
    s.client.emit({ subunit: "MAIN", func: "PWR", value: "On" });
    await settle();
    expect(s.controller.readComplete()).toBe(true);
    const before = reads(s.client);
    // Complete now: another power-on asks nothing again.
    (s.controller as unknown as { awakeReadQueued: boolean }).awakeReadQueued = false;
    (s.controller as unknown as { queueAwakeRead(): void }).queueAwakeRead();
    await settle();
    expect(reads(s.client)).toBe(before);
  });

  test("an AVAIL probe of the same receiver adds to the subunits it remembered, never replaces them", async () => {
    const client = new FakeClient();
    client.availableSubunits = ["MAIN"];
    client.capabilities = {
      model: "RX-V475",
      subunits: { SYS: { MODELNAME: "RX-V475", VERSION: "1.0" }, MAIN: { PWR: "Standby", INP: "HDMI1" } },
    };
    const real = client.readCapabilities.bind(client);
    let first = true;
    client.readCapabilities = gets => {
      if (first) {
        first = false;
        client.requests.push(gets);
        return Promise.resolve({ model: "", subunits: {} });
      }
      return real(gets);
    };
    const { deps } = makeDeps(client);
    deps.subunitCache = createSubunitCache(
      {
        schema: DISCOVERY_SCHEMA,
        subunits: ["MAIN", "TUN"],
        probed: ["MAIN", "TUN"],
        model: "RX-V475",
        firmware: "1.0",
      },
      () => undefined,
    );
    await new YncaDeviceController("living", deps).start();
    expect(deps.subunitCache.get()?.subunits).toEqual(expect.arrayContaining(["MAIN", "TUN"]));
  });

  test("a read-in with the receiver switched on is complete at once", async () => {
    const s = await proofSetup({ power: "On" });
    expect(s.controller.readComplete()).toBe(true);
    expect(s.controller.firmware()).toBe("1.0");
  });

  // The identity read lost its first answer (an empty model), so the fast path did not run and the receiver was
  // swept again — in standby. What it proved before stays; until 3.1.3 the smaller sweep replaced it.
  test("a sweep of the same receiver adds to what it proved before, never replaces it", async () => {
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      yncaCapabilities: {
        model: "RX-V475",
        firmware: "1.0",
        subunits: { SYS: { MODELNAME: "RX-V475" }, MAIN: { PWR: "On" }, TUN: { BAND: "FM" } },
        awake: true,
      },
    });
    const client = new FakeClient();
    client.capabilities = {
      model: "RX-V475",
      subunits: { SYS: { MODELNAME: "RX-V475", VERSION: "1.0" }, MAIN: { PWR: "Standby", INP: "HDMI1" } },
    };
    const real = client.readCapabilities.bind(client);
    let first = true;
    client.readCapabilities = gets => {
      if (first) {
        first = false;
        client.requests.push(gets);
        return Promise.resolve({ model: "", subunits: {} });
      }
      return real(gets);
    };
    const { deps } = makeDeps(client);
    deps.probeMemory = memory;
    await new YncaDeviceController("living", deps).start();
    const caps = memory.remembered<{ awake?: boolean; subunits: Record<string, Record<string, string>> }>(
      "yncaCapabilities",
    );
    expect(caps?.subunits.TUN).toEqual({ BAND: "FM" });
    expect(caps?.awake).toBe(true);
  });

  test("a write says what the device made of it — taken, refused, or not sendable", async () => {
    const s = await proofSetup({ power: "On" });
    const verdicts: Array<"ok" | "restricted" | "undefined" | "unclear" | "skipped"> = ["ok", "restricted"];
    (s.client as unknown as { send: () => Promise<string> }).send = () => Promise.resolve(verdicts.shift()!);
    expect(await s.controller.handleWrite("power", true)).toBe("sent");
    expect(await s.controller.handleWrite("power", false)).toEqual({ refused: "@RESTRICTED" });
    expect(await s.controller.handleWrite("no.such.state", 1)).toBe("unavailable");
  });

  test("a remembered proof stands in standby: not asked again, claimed as proven", async () => {
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      yncaBrowseSources: { subunits: ["NETRADIO"], proven: true },
    });
    const s = await proofSetup({ power: "Standby", memory });
    expect(s.listProbes()).toBe(0);
    const source = lastDef(s.objects, "living.player.browse.source");
    expect(source?.unproven).toBeUndefined();
    expect(Object.keys(source?.common.states ?? {})).toEqual(["netRadio"]);
  });

  test("a garbled memory is no proof", async () => {
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      yncaBrowseSources: { subunits: ["NETRADIO", 7, "NOSUCH"], proven: "yes" },
    });
    const s = await proofSetup({ power: "Standby", memory });
    expect(lastDef(s.objects, "living.player.browse.source")?.unproven).toBe(true);
  });

  test("an awake receiver's proof is remembered", async () => {
    const s = await proofSetup({ power: "On", lists: ["NETRADIO"] });
    expect(s.memory.remembered("yncaBrowseSources")).toEqual({ subunits: ["NETRADIO"], proven: true });
  });

  test("no list answer is remembered as nothing — the next awake connect asks again", async () => {
    const s = await proofSetup({ power: "On", lists: [], noMenus: true });
    expect(s.memory.remembered("yncaBrowseSources")).toBeUndefined();
    expect(s.objects.some(entry => entry.id.includes("player.browse"))).toBe(false);
  });

  test("switched on with the network module not ready (@RESTRICTED), the menus stay claimed, unproven", async () => {
    // A batch read cannot tell the two refusals apart; claimed as absent, a read-in completing in this session would
    // remove the menus of a receiver that has them (upgrade suite 2026-10-06).
    const s = await proofSetup({ power: "On", lists: [] });
    expect(s.memory.remembered("yncaBrowseSources")).toBeUndefined();
    expect(lastDef(s.objects, "living.player.browse.source")?.unproven).toBe(true);
  });

  test("a source proven once stays offered when it refuses now", async () => {
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      yncaBrowseSources: { subunits: ["NETRADIO", "SERVER"], proven: true },
    });
    const s = await proofSetup({ power: "On", lists: ["NETRADIO"], memory });
    expect(s.listProbes()).toBe(1);
    const source = lastDef(s.objects, "living.player.browse.source");
    expect(Object.keys(source?.common.states ?? {}).sort()).toEqual(["netRadio", "server"]);
  });

  test("another device behind the address voids the remembered proof", async () => {
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      yncaCapabilities: { model: "RX-V6A", firmware: "1.80", subunits: { SYS: { MODELNAME: "RX-V6A" } } },
      yncaBrowseSources: { subunits: ["NETRADIO"], proven: true },
    });
    const s = await proofSetup({ power: "Standby", memory });
    expect(s.memory.remembered("yncaBrowseSources")).toBeUndefined();
    expect(lastDef(s.objects, "living.player.browse.source")?.unproven).toBe(true);
  });

  test("switched on, the receiver proves its menus: remembered, re-published as proven, and they work", async () => {
    const s = await proofSetup({ power: "Standby" });
    expect(lastDef(s.objects, "living.player.browse.source")?.unproven).toBe(true);
    s.client.listSubunits = ["NETRADIO"];
    s.client.emit({ subunit: "MAIN", func: "PWR", value: "On" });
    // A second power-on line while the catch-up waits adds no second one.
    s.client.emit({ subunit: "MAIN", func: "PWR", value: "On" });
    await settle();
    // One catch-up: proven at the first attempt; the pad dialect stays unclear (the fake's default), so
    // the attempts run out — once, not once per power-on line.
    expect(proofWaits(s.waits)).toEqual([5000, 10000, 15000]);
    expect(s.listProbes()).toBe(1);
    expect(s.memory.remembered("yncaBrowseSources")).toEqual({ subunits: ["NETRADIO"], proven: true });
    const source = lastDef(s.objects, "living.player.browse.source");
    expect(source?.unproven).toBeUndefined();
    expect(Object.keys(source?.common.states ?? {})).toEqual(["netRadio"]);
    // The rebuilt surface drives the menu.
    s.client.sent.length = 0;
    s.client.gets.length = 0;
    void s.controller.handleWrite("player.browse.source", "netRadio");
    await settle();
    expect(s.client.sent).toContainEqual({ subunit: "MAIN", func: "INP", value: "NET RADIO" });
    expect(s.client.gets).toContainEqual({ subunit: "NETRADIO", func: "LISTINFO" });
  });

  test("a list line the receiver sends on its own proves the source at once", async () => {
    const s = await proofSetup({ power: "Standby" });
    s.client.emit({ subunit: "NETRADIO", func: "LINE1TXT", value: "Bookmarks" });
    s.client.emit({ subunit: "NETRADIO", func: "LINE2TXT", value: "Countries" });
    await settle();
    expect(s.waits).not.toContain(5000);
    expect(s.listProbes()).toBe(0);
    expect(s.memory.remembered("yncaBrowseSources")).toEqual({ subunits: ["NETRADIO"], proven: true });
    expect(lastDef(s.objects, "living.player.browse.source")?.unproven).toBeUndefined();
  });

  test("a line of a source nobody claimed, or a line once proven, proves nothing more", async () => {
    const s = await proofSetup({ power: "Standby" });
    s.client.emit({ subunit: "TUN", func: "LINE1TXT", value: "x" });
    s.client.emit({ subunit: "NETRADIO", func: "PLAYBACKINFO", value: "Play" });
    await settle();
    expect(s.memory.remembered("yncaBrowseSources")).toBeUndefined();
  });

  test("a receiver that still proves nothing is asked three times, then left to the next power-on", async () => {
    const s = await proofSetup({ power: "Standby" });
    s.client.emit({ subunit: "MAIN", func: "PWR", value: "On" });
    await settle();
    expect(s.listProbes()).toBe(3);
    expect(proofWaits(s.waits)).toEqual([5000, 10000, 15000]);
    expect(s.memory.remembered("yncaBrowseSources")).toBeUndefined();
    expect(lastDef(s.objects, "living.player.browse.source")?.unproven).toBe(true);
    // The next power-on tries again.
    s.client.listSubunits = ["SERVER"];
    s.client.emit({ subunit: "MAIN", func: "PWR", value: "On" });
    await settle();
    expect(s.memory.remembered("yncaBrowseSources")).toEqual({ subunits: ["SERVER"], proven: true });
  });

  test("standby or a closed connection starts no catch-up", async () => {
    const s = await proofSetup({ power: "Standby" });
    s.client.emit({ subunit: "MAIN", func: "PWR", value: "Standby" });
    await settle();
    expect(s.listProbes()).toBe(0);
    const t = await proofSetup({ power: "Standby" });
    t.controller.close();
    t.client.listSubunits = ["NETRADIO"];
    t.client.emit({ subunit: "MAIN", func: "PWR", value: "On" });
    await settle();
    expect(t.listProbes()).toBe(0);
    expect(t.memory.remembered("yncaBrowseSources")).toBeUndefined();
  });

  test("the pad dialect and a zone pad, unclear in standby, are proven after the power-on", async () => {
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      yncaBrowseSources: { subunits: ["NETRADIO"], proven: true },
    });
    const s = await proofSetup({ power: "Standby", memory });
    // In standby the probes answer nothing definite (the fake's default): nothing remembered, no zone pad.
    expect(memory.remembered("yncaPadDialect")).toBeUndefined();
    expect(s.objects.some(entry => entry.id === "living.multiroom.zone2.remote.cursor")).toBe(false);
    s.client.probeKnown = (subunit: string, funcs: readonly string[]) =>
      Promise.resolve(
        Object.fromEntries(
          funcs.map(func => [
            func,
            subunit === "MAIN" && func === "CURSOR" ? ("undefined" as const) : ("known" as const),
          ]),
        ),
      );
    s.client.emit({ subunit: "MAIN", func: "PWR", value: "On" });
    await settle();
    expect(memory.remembered("yncaPadDialect")).toEqual({ dialect: "list", proven: true });
    expect(memory.remembered("yncaZonePads")).toEqual({ zone2: true });
    expect(s.objects.some(entry => entry.id === "living.multiroom.zone2.remote.cursor")).toBe(true);
    // Everything proven: the next power-on asks nothing.
    const probesBefore = s.listProbes();
    s.client.emit({ subunit: "MAIN", func: "PWR", value: "On" });
    await settle();
    expect(s.listProbes()).toBe(probesBefore);
    expect(proofWaits(s.waits)).toEqual([5000]);
  });
  test("a pad the power-on probe finds missing is taken away, not kept on the list words", async () => {
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      yncaBrowseSources: { subunits: ["NETRADIO"], proven: true },
    });
    const s = await proofSetup({ power: "Standby", memory });
    // Switched on, the device knows neither LISTCURSOR nor CURSOR on MAIN: no pad.
    s.client.probeKnown = (_subunit: string, funcs: readonly string[]) =>
      Promise.resolve(Object.fromEntries(funcs.map(func => [func, "undefined" as const])));
    s.client.emit({ subunit: "MAIN", func: "PWR", value: "On" });
    await settle();
    expect(memory.remembered("yncaPadDialect")).toEqual({ dialect: "none", proven: true });
    s.client.sent.length = 0;
    void s.controller.handleWrite("remote.cursor", "up");
    await settle();
    expect(s.client.sent.filter(m => /CURSOR/.test(m.func))).toEqual([]);
  });

  test("catching up one zone's pad keeps the pad of a zone proven before", async () => {
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      yncaBrowseSources: { subunits: ["NETRADIO"], proven: true },
      yncaPadDialect: { dialect: "list", proven: true },
      yncaZonePads: { zone3: true },
    });
    const s = await proofSetup({ power: "Standby", memory, zone3: true });
    s.client.probeKnown = (_subunit: string, funcs: readonly string[]) =>
      Promise.resolve(Object.fromEntries(funcs.map(func => [func, "known" as const])));
    s.client.emit({ subunit: "MAIN", func: "PWR", value: "On" });
    await settle();
    expect(memory.remembered("yncaZonePads")).toEqual({ zone3: true, zone2: true });
    s.client.sent.length = 0;
    void s.controller.handleWrite("multiroom.zone3.remote.cursor", "up");
    void s.controller.handleWrite("multiroom.zone2.remote.cursor", "up");
    expect(s.client.sent.map(m => m.subunit)).toEqual(["ZONE3", "ZONE2"]);
  });
});

describe("every YNCA write says what became of it (review 2026-10-05, A3/A26)", () => {
  async function connected(subunits: YncaCapabilities["subunits"]): Promise<{
    controller: YncaDeviceController;
    client: FakeClient;
    log: ReturnType<typeof makeDeps>["log"];
  }> {
    const client = new FakeClient();
    client.capabilities = { model: "RX-V475", subunits: { SYS: { MODELNAME: "RX-V475", VERSION: "1" }, ...subunits } };
    const { deps, log } = makeDeps(client);
    const controller = new YncaDeviceController("rx", deps);
    expect(await controller.start()).toBe(true);
    client.sent.length = 0;
    return { controller, client, log };
  }

  test("band-routed tuner and zone-routed player writes answer with the device's verdict, not with nothing", async () => {
    // Before: the tuner router and the player router sent and returned undefined — the handle read "unclear" and a
    // refusal never reached the next protocol (Y-04).
    const s = await connected({
      MAIN: { PWR: "On", INP: "NET RADIO", VOL: "-40.0" },
      TUN: { BAND: "FM", FMFREQ: "98.10", AMFREQ: "1080" },
      NETRADIO: { PLAYBACKINFO: "Play" },
    });
    s.client.sendVerdict = "restricted";
    expect(await s.controller.handleWrite("volume", -30)).toEqual({ refused: "@RESTRICTED" });
    expect(await s.controller.handleWrite("tuner.frequency", 98500)).toEqual({ refused: "@RESTRICTED" });
    expect(await s.controller.handleWrite("tuner.band", "AM")).toEqual({ refused: "@RESTRICTED" });
    expect(await s.controller.handleWrite("player.playback", 1)).toEqual({ refused: "@RESTRICTED" });
    s.client.sendVerdict = "ok";
    expect(await s.controller.handleWrite("player.playback", 1)).toBe("sent");
  });

  test("a write the controller drops itself is `unavailable` with one debug line naming device, datapoint and reason", async () => {
    const s = await connected({ MAIN: { PWR: "On", INP: "HDMI1" }, NETRADIO: { PLAYBACKINFO: "Play" } });
    // The zone plays HDMI — no media source to route playback to.
    expect(await s.controller.handleWrite("player.playback", 1)).toBe("unavailable");
    // NETRADIO never reported a shuffle function.
    s.client.emit({ subunit: "MAIN", func: "INP", value: "NET RADIO" });
    expect(await s.controller.handleWrite("player.shuffle", true)).toBe("unavailable");
    // No tuner at all.
    expect(await s.controller.handleWrite("tuner.frequency", 98500)).toBe("unavailable");
    expect(s.client.sent).toEqual([]);
    expect(s.log.debug).toHaveBeenCalledWith("rx: player.playback not written — main is not playing a media source");
    expect(s.log.debug).toHaveBeenCalledWith("rx: player.shuffle not written — NETRADIO did not report it");
  });

  test("the frequency picks its band from its magnitude — a band write followed at once by an FM frequency is FM", async () => {
    // Before: "band FM, then 98100" went out as AMFREQ=98100 while the BAND push was still on its way.
    const s = await connected({ MAIN: { PWR: "On" }, TUN: { BAND: "AM", AMFREQ: "1080", FMFREQ: "98.10" } });
    expect(await s.controller.handleWrite("tuner.band", "FM")).toBe("unclear");
    expect(await s.controller.handleWrite("tuner.frequency", 98100)).toBe("unclear");
    expect(s.client.sent).toEqual([
      { subunit: "TUN", func: "BAND", value: "FM" },
      { subunit: "TUN", func: "FMFREQ", value: "98.10" },
    ]);
  });

  test("the frequency snaps onto the device's grid like XML and MusicCast; a value below the band is not sent", async () => {
    const s = await connected({
      SYS: { MODELNAME: "RX-V475", VERSION: "1", FREQSTEP: "FM50/AM9" },
      MAIN: { PWR: "On" },
      TUN: { BAND: "FM", AMFREQ: "1080", FMFREQ: "98.10" },
    });
    void s.controller.handleWrite("tuner.frequency", 98120);
    void s.controller.handleWrite("tuner.frequency", 1085);
    expect(s.client.sent).toEqual([
      { subunit: "TUN", func: "FMFREQ", value: "98.10" },
      { subunit: "TUN", func: "AMFREQ", value: "1089" },
    ]);
    s.client.sent.length = 0;
    expect(await s.controller.handleWrite("tuner.frequency", 50000)).toBe("unavailable");
    expect(await s.controller.handleWrite("tuner.frequency", 300)).toBe("unavailable");
    expect(s.client.sent).toEqual([]);
  });

  test("a preset slot is a whole number — 2.5 is no slot and is not rounded onto one (shared slot rule, A26)", async () => {
    const s = await connected({ MAIN: { PWR: "On" }, TUN: { BAND: "FM", FMFREQ: "98.10", PRESET: "3" } });
    expect(await s.controller.handleWrite("tuner.preset", 2.5)).toBe("unavailable");
    expect(s.client.sent).toEqual([]);
    void s.controller.handleWrite("tuner.preset", 4);
    expect(s.client.sent).toEqual([{ subunit: "TUN", func: "PRESET", value: "4" }]);
  });
});

describe("the names the user gives in the receiver label the YNCA dropdowns (Y-25, review 2026-10-05, C2)", () => {
  const flushAsync = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
  const last = (objects: Array<{ id: string; def: ObjectDef }>, id: string): ObjectDef | undefined =>
    objects.filter(object => object.id === id).at(-1)?.def;

  test("the input dropdown carries the trimmed INPNAME names; the keys stay the codes; no inputNames datapoints", async () => {
    // Before: YNCA alone (RX-V473, R-N500) showed the raw codes, the names stood in 29 `advanced.inputNames.*`.
    const client = new FakeClient();
    client.capabilities = {
      model: "RX-V473",
      subunits: {
        SYS: {
          MODELNAME: "RX-V473",
          VERSION: "1",
          INPNAMEHDMI1: "Kodi     ",
          INPNAMEHDMI2: "   ",
          INPNAMEAV1: "Plattenspieler",
        },
        MAIN: { PWR: "On", INP: "HDMI1" },
        ZONE2: { PWR: "On", INP: "AV1" },
      },
    };
    const { objects, created, deps } = makeDeps(client);
    await new YncaDeviceController("rx", deps).start();
    const input = last(objects, "rx.input");
    expect(input?.common.states).toMatchObject({ HDMI1: "Kodi", HDMI2: "HDMI2", AV1: "Plattenspieler" });
    expect(input?.liveLabels).toBe(true);
    expect(last(objects, "rx.multiroom.zone2.input")?.common.states).toMatchObject({ AV1: "Plattenspieler" });
    expect(created.filter(id => id.includes("inputName"))).toEqual([]);
  });

  test("an input renamed at the receiver relabels the dropdown in the running session", async () => {
    const client = new FakeClient();
    client.capabilities = {
      model: "RX",
      subunits: { SYS: { MODELNAME: "RX", VERSION: "1", INPNAMEHDMI1: "Kodi" }, MAIN: { PWR: "On", INP: "HDMI1" } },
    };
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const { objects, acked, deps } = makeDeps(client);
    await new YncaDeviceController("rx", { ...deps, probeMemory: memory }).start();
    acked.length = 0;
    client.emit({ subunit: "SYS", func: "INPNAMEHDMI1", value: "Apple TV" });
    await flushAsync();
    expect(last(objects, "rx.input")?.common.states).toMatchObject({ HDMI1: "Apple TV" });
    // A name is no state value.
    expect(acked).toEqual([]);
    // The memory keeps the new name for the next connection's fallback.
    expect(memory.remembered(MEMORY_KEY.yncaStaticValues)).toMatchObject({ SYS: { INPNAMEHDMI1: "Apple TV" } });
  });

  test("the names are read on every connection; the memory only fills a name the read did not get", async () => {
    // Before: once remembered, the names were never asked again on the slow path — a rename stayed invisible.
    const client = new FakeClient();
    client.capabilities = {
      model: "RX",
      subunits: { SYS: { MODELNAME: "RX", VERSION: "1", INPNAMEHDMI1: "New" }, MAIN: { PWR: "On", INP: "HDMI1" } },
    };
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      [MEMORY_KEY.yncaStaticValues]: { SYS: { INPNAMEHDMI1: "Old", INPNAMEHDMI2: "Remembered" } },
    });
    const { objects, deps } = makeDeps(client);
    await new YncaDeviceController("rx", { ...deps, probeMemory: memory }).start();
    expect(client.requests.some(gets => gets.some(get => get.func === "INPNAMEHDMI1"))).toBe(true);
    expect(last(objects, "rx.input")?.common.states).toMatchObject({ HDMI1: "New", HDMI2: "Remembered" });
  });

  test("the scene recall dropdown carries the titles and follows a rename", async () => {
    const client = new FakeClient();
    client.capabilities = {
      model: "RX",
      subunits: {
        SYS: { MODELNAME: "RX", VERSION: "1" },
        MAIN: { PWR: "On", SCENE1NAME: "Movie" },
      },
    };
    const { objects, deps } = makeDeps(client);
    await new YncaDeviceController("rx", deps).start();
    const recall = last(objects, "rx.scene.recall");
    expect(recall?.common.states).toEqual({ 1: "Movie" });
    expect(recall?.liveLabels).toBe(true);
    client.emit({ subunit: "MAIN", func: "SCENE1NAME", value: "Cinema" });
    await flushAsync();
    expect(last(objects, "rx.scene.recall")?.common.states).toEqual({ 1: "Cinema" });
  });
});

describe("the YNCA player blocks (review 2026-10-05, A40/A41)", () => {
  const flushAsync = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
  const refresh = (controller: YncaDeviceController): Promise<void> =>
    (controller as unknown as { refreshInBackground(c: unknown): Promise<void> }).refreshInBackground(YNCA_CATALOG);

  test("a zone on Main Zone Sync shows the main zone's source and its player keys act on it", async () => {
    // Before: the zone mapped to no source — an empty block, and every player write dropped.
    const client = new FakeClient();
    client.capabilities = {
      model: "RX-V673",
      subunits: {
        SYS: { MODELNAME: "RX-V673", VERSION: "1" },
        MAIN: { PWR: "On", INP: "NET RADIO" },
        ZONE2: { PWR: "On", INP: "Main Zone Sync" },
        NETRADIO: { PLAYBACKINFO: "Play", STATION: "Radio X" },
        SERVER: { PLAYBACKINFO: "Stop", SONG: "Song" },
      },
    };
    const { deps, acked } = makeDeps(client);
    const controller = new YncaDeviceController("rx", deps);
    await controller.start();
    expect(acked).toContainEqual({ id: "rx.multiroom.zone2.player.source", value: "NET RADIO" });
    acked.length = 0;
    client.emit({ subunit: "NETRADIO", func: "STATION", value: "Radio Y" });
    expect(acked).toContainEqual({ id: "rx.multiroom.zone2.player.station", value: "Radio Y" });
    client.sent.length = 0;
    void controller.handleWrite("multiroom.zone2.player.playback", 2);
    expect(client.sent).toEqual([{ subunit: "NETRADIO", func: "PLAYBACK", value: "Stop" }]);
    // The main zone switches source: the following zone switches with it.
    acked.length = 0;
    client.emit({ subunit: "MAIN", func: "INP", value: "SERVER" });
    expect(acked).toContainEqual({ id: "rx.multiroom.zone2.player.source", value: "SERVER" });
    acked.length = 0;
    client.emit({ subunit: "SERVER", func: "SONG", value: "Other" });
    expect(acked).toContainEqual({ id: "rx.multiroom.zone2.player.track", value: "Other" });
  });

  test("player functions first answered by the background refresh get their zone blocks and their values", async () => {
    // Before: the zone blocks were built once at the start; a receiver started in standby never got them, and no
    // value was ever routed into the block the refresh created.
    const client = new FakeClient();
    client.availableSubunits = ["MAIN", "ZONE2", "NETRADIO"];
    client.capabilities = {
      model: "RX-V673",
      subunits: {
        SYS: { MODELNAME: "RX-V673", VERSION: "1" },
        MAIN: { PWR: "Standby", INP: "NET RADIO" },
        ZONE2: { PWR: "Standby", INP: "NET RADIO" },
      },
    };
    const { deps, acked, created } = makeDeps(client);
    const controller = new YncaDeviceController("rx", deps);
    await controller.start();
    client.capabilities.subunits.NETRADIO = { PLAYBACKINFO: "Play", STATION: "Radio X" };
    client.capabilities.subunits.MAIN.PWR = "On";
    client.gets.length = 0;
    await refresh(controller);
    await flushAsync();
    expect(created).toContain("rx.player.station");
    expect(created).toContain("rx.multiroom.zone2.player.station");
    // The new block asks its source — the refresh's answers went nowhere while it did not stand.
    expect(client.gets).toContainEqual({ subunit: "NETRADIO", func: "STATION" });
    acked.length = 0;
    client.emit({ subunit: "NETRADIO", func: "STATION", value: "Radio Y" });
    expect(acked).toContainEqual({ id: "rx.player.station", value: "Radio Y" });
    expect(acked).toContainEqual({ id: "rx.multiroom.zone2.player.station", value: "Radio Y" });
  });

  test("one background refresh at a time — a request while one runs is run once after it", async () => {
    const client = new FakeClient();
    client.capabilities = { model: "RX", subunits: { SYS: { MODELNAME: "RX", VERSION: "1" }, MAIN: { PWR: "On" } } };
    const { deps } = makeDeps(client);
    const controller = new YncaDeviceController("rx", deps);
    await controller.start();
    let running = 0;
    let overlapped = false;
    let runs = 0;
    const read = client.readCapabilities.bind(client);
    client.readCapabilities = async gets => {
      running++;
      overlapped ||= running > 1;
      runs++;
      await flushAsync();
      running--;
      return read(gets);
    };
    await Promise.all([refresh(controller), refresh(controller), refresh(controller)]);
    expect(overlapped).toBe(false);
    // The first refresh and ONE queued after it (each asks the AVAIL probe, then sweeps).
    const sweeps = runs;
    await refresh(controller);
    expect(runs - sweeps).toBe(sweeps / 2);
  });

  test("a scene renamed at the receiver reaches the recall dropdown with the refresh that read it", async () => {
    // Before: the refresh republished the objects BEFORE taking the new titles — the dropdown kept the old ones.
    const client = new FakeClient();
    client.capabilities = {
      model: "RX",
      subunits: { SYS: { MODELNAME: "RX", VERSION: "1" }, MAIN: { PWR: "On", SCENE1NAME: "Movie" } },
    };
    const { deps, objects } = makeDeps(client);
    const controller = new YncaDeviceController("rx", deps);
    await controller.start();
    client.capabilities.subunits.MAIN.SCENE1NAME = "Cinema";
    await refresh(controller);
    expect(objects.filter(o => o.id === "rx.scene.recall").at(-1)?.def.common.states).toEqual({ 1: "Cinema" });
  });
});
