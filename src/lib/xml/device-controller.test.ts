import { readFileSync } from "node:fs";
import { join } from "node:path";
import { XmlDeviceController } from "./device-controller";
import type { XmlClientLike } from "./controller-context";
import { XmlRefusalError, type BasicStatus, type XmlSystemConfig } from "./protocol";
import { HttpStatusError } from "../util";
import { CommandGate } from "../lifecycle/command-gate";
import { ProbeMemory } from "../lifecycle/probe-memory";
import { DISCOVERY_SCHEMA } from "../lifecycle/discovery-schema";
import { MEDIA_STATE } from "../catalog/media-state";

/** A real command gate for the controller under test (pacing has its own suite). */
const testGate = (): CommandGate =>
  new CommandGate({
    minSpacingMs: 0,
    timers: { schedule: (h, ms) => setTimeout(h, ms), cancel: t => clearTimeout(t as ReturnType<typeof setTimeout>) },
  });

const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
const silentLog = { debug: (): void => {}, info: (): void => {}, warn: (): void => {} };

class FakeClient implements XmlClientLike {
  public calls: Array<{ method: string; zone: string; inner?: string }> = [];
  /** Canned GET answers keyed `<element>|<inner>`; unmatched requests answer "" (declares none). */
  public xmlAnswers: Record<string, string> = {};
  /** Canned GET failures keyed like xmlAnswers — the probe sees a rejection (transient or a 400). */
  public xmlErrors: Record<string, Error> = {};
  public constructor(public statuses: Record<string, BasicStatus>) {}
  public getStatus(zone: string): Promise<BasicStatus> {
    this.calls.push({ method: "getStatus", zone });
    return Promise.resolve(this.statuses[zone] ?? {});
  }
  /** The device's own declaration of itself (System/Config); empty = the device answers nothing about itself. */
  public config: XmlSystemConfig = {};
  /** A rejection to answer the config read with instead (transient failure). */
  public configError: Error | undefined = undefined;
  public getSystemConfig(): Promise<XmlSystemConfig> {
    this.calls.push({ method: "getSystemConfig", zone: "" });
    return this.configError ? Promise.reject(this.configError) : Promise.resolve(this.config);
  }
  /** The raw device description; undefined = an empty body (declares none). */
  public descriptor: string | undefined = undefined;
  /** A rejection to answer the description read with (a 404, or a transient failure). */
  public descriptorError: Error | undefined = undefined;
  public getDescriptor(): Promise<string> {
    this.calls.push({ method: "getDescriptor", zone: "" });
    return this.descriptorError ? Promise.reject(this.descriptorError) : Promise.resolve(this.descriptor ?? "");
  }
  /** A rejection every send answers with — the device refusing, or not answering at all. */
  public sendError: Error | undefined = undefined;
  public send(zone: string, inner: string): Promise<void> {
    this.calls.push({ method: "send", zone, inner });
    return this.sendError ? Promise.reject(this.sendError) : Promise.resolve();
  }
  /**
   * Probes (browse List_Info, scenes, inputs, tuner) — an empty body means "declares none".
   *
   * @param zone Zone element the probe is wrapped in
   * @param inner Inner XML of the probe
   */
  public getXml(zone: string, inner: string): Promise<string> {
    this.calls.push({ method: "getXml", zone, inner });
    const failure = this.xmlErrors[`${zone}|${inner}`];
    if (failure) {
      return Promise.reject(failure);
    }
    return Promise.resolve(this.xmlAnswers[`${zone}|${inner}`] ?? "");
  }
}

/**
 * A device-style Scene_Sel_Item declaration (the RX-V6A capture shape).
 *
 * @param scenes Scene numbers and titles to declare
 */
const sceneDeclaration = (scenes: Array<{ num: number; title: string }>): string =>
  `<YAMAHA_AV rsp="GET" RC="0"><Scene><Scene_Sel_Item>${scenes
    .map(
      s =>
        `<Item_${s.num}><Param>Scene ${s.num}</Param><RW>W</RW><Title>${s.title}</Title><Icon><On>${s.num}</On></Icon></Item_${s.num}>`,
    )
    .join("")}</Scene_Sel_Item></Scene></YAMAHA_AV>`;

function setup(
  statuses: Record<string, BasicStatus>,
  pollIntervalMs?: number,
): {
  controller: XmlDeviceController;
  client: FakeClient;
  objects: string[];
  defs: Map<string, { common?: { name?: unknown } }>;
  acks: Array<{ id: string; value: unknown }>;
  fire: { keepalive?: () => void; keepaliveMs?: number };
  cancelled: () => boolean;
  /** Make every value write throw, to prove what a failing tree write may and may not cost. */
  breakAcks: { on: boolean };
  /** Every warn line the controller logged. */
  warnings: string[];
} {
  const client = new FakeClient(statuses);
  const objects: string[] = [];
  const defs = new Map<string, { common?: { name?: unknown } }>();
  const acks: Array<{ id: string; value: unknown }> = [];
  const fire: { keepalive?: () => void; keepaliveMs?: number } = {};
  const breakAcks = { on: false };
  const warnings: string[] = [];
  let cancelled = false;
  const controller = new XmlDeviceController(
    "living",
    {
      gate: testGate(),
      probeMemory: new ProbeMemory({ __schema: DISCOVERY_SCHEMA }),
      client,
      scheduleKeepalive: (handler, ms) => {
        fire.keepalive = handler;
        fire.keepaliveMs = ms;
        return () => {
          cancelled = true;
        };
      },
      upsertObject: (id, def) => {
        objects.push(id);
        defs.set(id, def);
        return Promise.resolve();
      },
      setStateAck: (id, value) => {
        if (breakAcks.on) {
          throw new Error("states db unreachable");
        }
        acks.push({ id, value });
      },
      log: {
        ...silentLog,
        warn: (line: string) => {
          warnings.push(line);
        },
      },
      host: "192.0.2.10",
    },
    pollIntervalMs,
  );
  return { controller, client, objects, defs, acks, fire, cancelled: () => cancelled, breakAcks, warnings };
}

describe("XmlDeviceController", () => {
  test("polls at the configured interval", async () => {
    const s = setup({ Main_Zone: { power: true } }, 15000);
    await s.controller.start();
    expect(s.fire.keepaliveMs).toBe(15000);
  });

  test("defaults to a 60 s poll interval", async () => {
    const s = setup({ Main_Zone: { power: true } });
    await s.controller.start();
    expect(s.fire.keepaliveMs).toBe(60000);
  });

  test("reports the model and the firmware from System/Config, each with its object", async () => {
    const s = setup({ Main_Zone: { power: true } });
    s.client.config = { model: "RX-V1900", version: "1.40" };
    await s.controller.start();
    // The adapter creates info.model for every device up front (ensureDeviceHeader, offline ones
    // included), but a value reaches the tree only through an object a transport built — so XML builds
    // both from the shared entries (review 2026-10-05, A5).
    expect(s.objects).toEqual(expect.arrayContaining(["living.info.model", "living.info.firmware"]));
    expect(s.acks).toContainEqual({ id: "living.info.model", value: "RX-V1900" });
    expect(s.acks).toContainEqual({ id: "living.info.firmware", value: "1.40" });
  });

  // One missed Basic_Status is no proof a zone is gone (2026-10-02): the zone the receiver answered on before
  // keeps its states; until 3.1.3 it was left out for the whole session.
  test("a zone answered before stays when its status fails once", async () => {
    const probeMemory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const first = setup({ Main_Zone: { power: true }, Zone_2: { power: true, volume: -40 } });
    (first.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = probeMemory;
    await first.controller.start();
    expect(first.objects).toContain("living.multiroom.zone2.power");
    const again = setup({ Main_Zone: { power: true } });
    (again.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = probeMemory;
    await again.controller.start();
    expect(again.objects).toContain("living.multiroom.zone2.power");
  });

  test("the configuration is laid over what the receiver declared before, never in its place", async () => {
    const probeMemory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const first = setup({ Main_Zone: { power: true } });
    (first.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = probeMemory;
    first.client.config = { model: "RX-V1900", version: "1.0", inputNames: { HDMI1: "TV" }, features: { Tuner: true } };
    await first.controller.start();
    expect(first.controller.firmware()).toBe("1.0");
    const again = setup({ Main_Zone: { power: true } });
    (again.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = probeMemory;
    again.client.config = { model: "RX-V1900", version: "1.0", inputNames: { AV1: "Blu-ray" } };
    await again.controller.start();
    expect(probeMemory.remembered("xmlConfig")).toEqual({
      model: "RX-V1900",
      version: "1.0",
      inputNames: { HDMI1: "TV", AV1: "Blu-ray" },
      features: { Tuner: true },
    });
  });

  test("a write says what the device made of it — taken, refused, or not sendable", async () => {
    const s = setup({ Main_Zone: { power: true, volume: -40 } });
    await s.controller.start();
    await expect(Promise.resolve(s.controller.handleWrite("power", false))).resolves.toBe("sent");
    s.client.sendError = new XmlRefusalError("<Main_Zone>", 3);
    await expect(Promise.resolve(s.controller.handleWrite("power", true))).resolves.toEqual({ refused: "RC=3" });
    // An HTTP answer outside 2xx is the device saying no as well (review 2026-10-05, E).
    s.client.sendError = new HttpStatusError("device refused the request (HTTP 400)", 400);
    await expect(Promise.resolve(s.controller.handleWrite("power", true))).resolves.toEqual({ refused: "HTTP 400" });
    // The reason goes up; the one warning is the handle's (#662).
    expect(s.warnings).toEqual([]);
    // The TYPE decides, not the words of the message: an error that merely reads like a refusal is no answer.
    s.client.sendError = new Error("device refused — but nothing answered");
    await expect(Promise.resolve(s.controller.handleWrite("power", true))).resolves.toBe("unavailable");
    s.client.sendError = new Error("ECONNRESET");
    await expect(Promise.resolve(s.controller.handleWrite("power", true))).resolves.toBe("unavailable");
    await expect(Promise.resolve(s.controller.handleWrite("no.such.state", 1))).resolves.toBe("unavailable");
  });

  describe("System/Config is the receiver's own declaration (2026-09-09)", () => {
    const withMemory = (s: ReturnType<typeof setup>, memory: ProbeMemory): void => {
      (s.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
    };

    test("zones the device declares absent are never probed (Feature_Existence)", async () => {
      const s = setup({ Main_Zone: { power: true }, Zone_2: { power: true } });
      s.client.config = { model: "HTR-4069", zones: { Main_Zone: true, Zone_2: false, Zone_3: false, Zone_4: false } };
      await s.controller.start();
      const probed = s.client.calls.filter(c => c.method === "getStatus").map(c => c.zone);
      expect(probed).toEqual(["Main_Zone"]);
      expect(s.objects.some(id => id.startsWith("living.multiroom.zone2"))).toBe(false);
    });

    test("the config is read BEFORE the zone probes — it decides which zones to ask", async () => {
      const s = setup({ Main_Zone: { power: true } });
      s.client.config = { model: "HTR-4069", zones: { Main_Zone: true, Zone_2: false, Zone_3: false, Zone_4: false } };
      await s.controller.start();
      expect(s.client.calls[0]?.method).toBe("getSystemConfig");
    });

    test("a block that flags the main zone 0 is not trusted — every zone is probed", async () => {
      const s = setup({ Main_Zone: { power: true } });
      s.client.config = { model: "X", zones: { Main_Zone: false, Zone_2: false, Zone_3: false, Zone_4: false } };
      await s.controller.start();
      expect(s.client.calls.filter(c => c.method === "getStatus")).toHaveLength(4);
    });

    test("without the block (2008 generation, or a failed config read) every zone is probed as before", async () => {
      const s = setup({ Main_Zone: { power: true }, Zone_2: { power: true } });
      s.client.config = { model: "RX-V3900" };
      await s.controller.start();
      expect(s.client.calls.filter(c => c.method === "getStatus").map(c => c.zone)).toEqual([
        "Main_Zone",
        "Zone_2",
        "Zone_3",
        "Zone_4",
      ]);
      const failing = setup({ Main_Zone: { power: true } });
      failing.client.configError = new Error("XML request timeout");
      expect(await failing.controller.start()).toBe(true);
      expect(failing.client.calls.filter(c => c.method === "getStatus")).toHaveLength(4);
    });

    test("a zone flagged 1 that does not answer is absent, nothing more", async () => {
      const s = setup({ Main_Zone: { power: true } }); // Zone_2 answers nothing
      s.client.config = { model: "X", zones: { Main_Zone: true, Zone_2: true, Zone_3: false, Zone_4: false } };
      await s.controller.start();
      expect(s.client.calls.filter(c => c.method === "getStatus").map(c => c.zone)).toEqual(["Main_Zone", "Zone_2"]);
      expect(s.objects.some(id => id.startsWith("living.multiroom.zone2"))).toBe(false);
    });

    test("the identity key is model + system id + version: a firmware update drops the XML memory", async () => {
      const memory = new ProbeMemory({
        __schema: DISCOVERY_SCHEMA,
        xmlIdentity: "RX-V6A|0A1B2C3D|1.79/3.14",
        "xmlInputs:main": "<Input_Sel_Item/>",
      });
      const s = setup({ Main_Zone: { power: true, input: "HDMI1" } });
      withMemory(s, memory);
      s.client.config = { model: "RX-V6A", systemId: "0A1B2C3D", version: "1.80/3.14" };
      await s.controller.start();
      expect(memory.remembered("xmlIdentity")).toBe("RX-V6A|0A1B2C3D|1.80/3.14");
      // The remembered input list was dropped and re-read (the probe went to the device).
      expect(s.client.calls.some(c => c.method === "getXml" && (c.inner ?? "").includes("Input_Sel_Item"))).toBe(true);
    });

    test("the same identity keeps the XML memory — no re-read of what the model declares", async () => {
      const memory = new ProbeMemory({
        __schema: DISCOVERY_SCHEMA,
        xmlIdentity: "RX-V6A|0A1B2C3D|1.80/3.14",
        "xmlDescriptor:v3": { programs: [], sleep: [], adaptiveDrc: [] },
        "xmlInputs:main": "<Input_Sel_Item/>",
      });
      const s = setup({ Main_Zone: { power: true, input: "HDMI1" } });
      withMemory(s, memory);
      s.client.config = { model: "RX-V6A", systemId: "0A1B2C3D", version: "1.80/3.14" };
      await s.controller.start();
      expect(s.client.calls.some(c => c.method === "getDescriptor")).toBe(false);
      // The input list carries the user's names for the inputs — asked on every connection (D8).
      expect(s.client.calls.some(c => c.method === "getXml" && (c.inner ?? "").includes("Input_Sel_Item"))).toBe(true);
    });

    test("the declaration is remembered for the other transports", async () => {
      const memory = new ProbeMemory();
      const s = setup({ Main_Zone: { power: true } });
      withMemory(s, memory);
      s.client.config = {
        model: "HTR-4069",
        features: { Spotify: true, JUKE: true },
        inputNames: { HDMI_1: "HDMI1", AUX: "AUX" },
      };
      await s.controller.start();
      expect(memory.remembered("xmlConfig")).toMatchObject({ features: { Spotify: true }, inputNames: { AUX: "AUX" } });
    });
  });

  test("builds the amp tree for the main zone and seeds its state", async () => {
    const s = setup({ Main_Zone: { power: true, volume: -30, mute: false, input: "HDMI1" } });
    expect(await s.controller.start()).toBe(true);
    expect(s.objects).toEqual(expect.arrayContaining(["living.power", "living.volume", "living.mute", "living.input"]));
    expect(s.acks).toContainEqual({ id: "living.power", value: true });
    expect(s.acks).toContainEqual({ id: "living.volume", value: -30 });
  });

  test("adds a further zone as a channel when it responds", async () => {
    const s = setup({ Main_Zone: { power: true }, Zone_2: { power: false } });
    await s.controller.start();
    expect(s.objects).toContain("living.multiroom.zone2");
    expect(s.objects).toContain("living.multiroom.zone2.power");
  });

  test("returns false and builds nothing when the main zone does not answer", async () => {
    const s = setup({});
    expect(await s.controller.start()).toBe(false);
    expect(s.objects).toEqual([]);
  });

  test("a user write becomes the matching XML command", async () => {
    const s = setup({ Main_Zone: { power: true } });
    await s.controller.start();
    s.client.calls.length = 0;
    void s.controller.handleWrite("power", true);
    await flush();
    expect(s.client.calls).toContainEqual({
      method: "send",
      zone: "Main_Zone",
      inner: "<Power_Control><Power>On</Power></Power_Control>",
    });
  });

  // A user write fires `applyCommand` WITHOUT awaiting it, and that command reads the zone back.
  // A throw anywhere in the read-back would therefore reject a promise nobody holds — and
  // js-controller answers an unhandled rejection by stopping the instance.
  test("a failing read-back after a user write is reported, not thrown at nobody", async () => {
    const s = setup({ Main_Zone: { power: true } });
    await s.controller.start();
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    try {
      s.client.statuses.Main_Zone = { power: false, volume: 12 };
      s.breakAcks.on = true;
      for (let i = 0; i < 2; i++) {
        void s.controller.handleWrite("power", true);
        await flush();
        await flush();
      }
    } finally {
      process.off("unhandledRejection", onRejection);
      s.breakAcks.on = false;
    }
    expect(rejections).toEqual([]);
    // Once for both: the poll meets the same failure every minute (#662).
    expect(s.warnings.filter(line => line.includes("could not apply the main status"))).toHaveLength(1);
  });

  test("keepalive polls the live zones", async () => {
    const s = setup({ Main_Zone: { power: true } });
    await s.controller.start();
    s.client.calls.length = 0;
    s.fire.keepalive?.();
    await flush();
    expect(s.client.calls).toContainEqual({ method: "getStatus", zone: "Main_Zone" });
  });

  test("close cancels the keepalive", async () => {
    const s = setup({ Main_Zone: { power: true } });
    await s.controller.start();
    s.controller.close();
    expect(s.cancelled()).toBe(true);
  });

  test("scenes come from the device's OWN declaration — per zone, with titles (#615)", async () => {
    const s = setup({ Main_Zone: { power: true }, Zone_2: { power: false } });
    s.client.xmlAnswers["Main_Zone|<Scene><Scene_Sel_Item>GetParam</Scene_Sel_Item></Scene>"] = sceneDeclaration([
      { num: 1, title: "Movie Viewing" },
      { num: 2, title: "Radio Listening" },
    ]);
    s.client.xmlAnswers["Zone_2|<Scene><Scene_Sel_Item>GetParam</Scene_Sel_Item></Scene>"] = sceneDeclaration([
      { num: 1, title: "Zone Scene" },
    ]);
    await s.controller.start();
    expect(s.objects).toContain("living.scene");
    expect(s.objects).toContain("living.scene.recall");
    // v2.0.0: ONE list state instead of a name datapoint per scene.
    expect(s.objects).toContain("living.scene.list");
    expect(s.objects).not.toContain("living.scene.name1");
    const list = s.acks.find(a => a.id === "living.scene.list");
    expect(JSON.parse(String(list?.value))).toEqual([
      { num: 1, title: "Movie Viewing" },
      { num: 2, title: "Radio Listening" },
    ]);
    // Zone 2 scenes are first-class — the device declares them (RX-V6A capture).
    expect(s.objects).toContain("living.multiroom.zone2.scene.recall");
    expect(s.objects).not.toContain("living.multiroom.zone2.hdmiOut1");
  });

  test("a device declaring no scenes gets no scene states at all", async () => {
    const s = setup({ Main_Zone: { power: true } });
    await s.controller.start();
    expect(s.objects).not.toContain("living.scene");
    expect(s.objects).not.toContain("living.scene.recall");
  });

  test("a scene write sends the DECLARED Scene_Sel element, never the predecessor's Scene_Load (#615)", async () => {
    const s = setup({ Main_Zone: { power: true } });
    s.client.xmlAnswers["Main_Zone|<Scene><Scene_Sel_Item>GetParam</Scene_Sel_Item></Scene>"] = sceneDeclaration([
      { num: 1, title: "Movie Viewing" },
      { num: 4, title: "NET Audio" },
    ]);
    await s.controller.start();
    s.client.calls.length = 0;
    void s.controller.handleWrite("scene.recall", 4);
    await flush();
    expect(s.client.calls).toContainEqual({
      method: "send",
      zone: "Main_Zone",
      inner: "<Scene><Scene_Sel>Scene 4</Scene_Sel></Scene>",
    });
    // A scene switches input and program: the zone is read back at once (audit 2026-09-24).
    expect(s.client.calls.at(-1)).toMatchObject({ method: "getStatus", zone: "Main_Zone" });
    // A number the device did not declare is not sent at all.
    s.client.calls.length = 0;
    void s.controller.handleWrite("scene.recall", 7);
    await flush();
    expect(s.client.calls).toEqual([]);
    // A switch bound here by mistake: Number(true) is 1 — it recalled Scene 1 (audit 2026-09-24, D20).
    void s.controller.handleWrite("scene.recall", true);
    await flush();
    expect(s.client.calls).toEqual([]);
  });

  test("the classic tuner surface appears only when <Tuner> answers, with the openHAB-verified preset write", async () => {
    const s = setup({ Main_Zone: { power: true } });
    s.client.xmlAnswers["Tuner|<Play_Info>GetParam</Play_Info>"] =
      `<YAMAHA_AV rsp="GET" RC="0"><Tuner><Play_Info><Preset><Preset_Sel>3</Preset_Sel></Preset>` +
      `<Tuning><Freq><Val>9810</Val><Exp>2</Exp><Unit>MHz</Unit></Freq></Tuning>` +
      `<Signal_Info><Tuned>Assert</Tuned><Stereo>Negate</Stereo></Signal_Info>` +
      `<Meta_Info><Program_Service>Radio X</Program_Service></Meta_Info></Play_Info></Tuner></YAMAHA_AV>`;
    await s.controller.start();
    expect(s.objects).toContain("living.tuner.preset");
    expect(s.acks).toContainEqual({ id: "living.tuner.preset", value: 3 });
    // The wire reports FM in MHz; the unified state is kHz (v2.0.0).
    expect(s.acks).toContainEqual({ id: "living.tuner.frequency", value: 98100 });
    expect(s.acks).toContainEqual({ id: "living.tuner.tuned", value: true });
    expect(s.acks).toContainEqual({ id: "living.tuner.rdsService", value: "Radio X" });
    s.client.calls.length = 0;
    void s.controller.handleWrite("tuner.preset", 5);
    await flush();
    expect(s.client.calls).toContainEqual({
      method: "send",
      zone: "Tuner",
      inner: "<Play_Control><Preset><Preset_Sel>5</Preset_Sel></Preset></Play_Control>",
    });
    // Read back at once, not a poll interval later (audit 2026-09-24).
    expect(s.client.calls.at(-1)).toEqual({
      method: "getXml",
      zone: "Tuner",
      inner: "<Play_Info>GetParam</Play_Info>",
    });
    // Number(true) is 1 — a switch bound here recalled preset 1 (audit 2026-09-24, D20).
    s.client.calls.length = 0;
    void s.controller.handleWrite("tuner.preset", true);
    await flush();
    expect(s.client.calls).toEqual([]);
  });

  // D2/D6 (audit 2026-09-29): the 2008 slots are bank codes the device declares, the band is read and
  // written, the frequency written on the declared grid in the device's own spelling.
  test("the 2008 tuner recalls by bank code, and band and frequency are written", async () => {
    const s = setup({ Main_Zone: { power: true } });
    s.client.xmlAnswers["Tuner|<Play_Info>GetParam</Play_Info>"] =
      `<YAMAHA_AV rsp="GET" RC="0"><Tuner><Play_Info><Tuning><Band>FM</Band>` +
      `<Freq><Val>9810</Val><Exp>2</Exp><Unit>MHz</Unit></Freq></Tuning><Preset>A3</Preset></Play_Info></Tuner></YAMAHA_AV>`;
    s.client.xmlAnswers[
      "Tuner|<Play_Control><Preset><Preset_Sel_Item>GetParam</Preset_Sel_Item></Preset></Play_Control>"
    ] =
      `<YAMAHA_AV rsp="GET" RC="0"><Tuner><Play_Control><Preset><Preset_Sel_Item>` +
      `<Item_1><Param>Not Used</Param><RW>R</RW><Title>Not Used</Title></Item_1>` +
      `<Item_2><Param>A3</Param><RW>RW</RW><Title>hr3</Title></Item_2>` +
      `<Item_3><Param>B1</Param><RW>RW</RW><Title>SWR3</Title></Item_3>` +
      `</Preset_Sel_Item></Preset></Play_Control></Tuner></YAMAHA_AV>`;
    s.client.descriptor = readFileSync(join(__dirname, "__fixtures__", "desc-rx-v473.xml"), "utf8");
    await s.controller.start();
    expect(s.acks).toContainEqual({ id: "living.tuner.preset", value: 3 });
    expect(s.acks).toContainEqual({ id: "living.tuner.band", value: "FM" });
    expect(s.defs.get("living.tuner.preset")?.common).toMatchObject({
      min: 0,
      max: 9,
      states: { 3: "hr3", 9: "SWR3" },
    });
    s.client.calls.length = 0;
    void s.controller.handleWrite("tuner.preset", 9);
    void s.controller.handleWrite("tuner.preset", 5); // not declared → not sent
    void s.controller.handleWrite("tuner.frequency", 98130); // → 98150 on the 50 kHz grid
    void s.controller.handleWrite("tuner.band", "AM");
    await flush();
    const sent = s.client.calls.filter(c => c.method === "send").map(c => c.inner);
    expect(sent).toEqual([
      "<Play_Control><Preset><Preset_Sel>B1</Preset_Sel></Preset></Play_Control>",
      "<Play_Control><Tuning><Freq><Val>9815</Val><Exp>2</Exp><Unit>MHz</Unit></Freq></Tuning></Play_Control>",
      "<Play_Control><Tuning><Band>AM</Band></Tuning></Play_Control>",
    ]);
  });

  // An RX-V675 declares no RDS block (desc.xml): three RDS datapoints stood there without a value, for
  // good — only what the device's Play_Info carries becomes a datapoint (audit 2026-09-24, D7).
  test("a tuner without RDS gets no RDS datapoints; one with both text lines gets both", async () => {
    const plain = setup({ Main_Zone: { power: true } });
    plain.client.xmlAnswers["Tuner|<Play_Info>GetParam</Play_Info>"] =
      `<YAMAHA_AV rsp="GET" RC="0"><Tuner><Play_Info><Preset><Preset_Sel>3</Preset_Sel></Preset>` +
      `<Tuning><Freq><Val>9810</Val><Exp>2</Exp><Unit>MHz</Unit></Freq></Tuning></Play_Info></Tuner></YAMAHA_AV>`;
    await plain.controller.start();
    expect(plain.objects).toEqual(expect.arrayContaining(["living.tuner.preset", "living.tuner.frequency"]));
    expect(plain.objects.filter(id => id.startsWith("living.tuner.rds"))).toEqual([]);
    const rds = setup({ Main_Zone: { power: true } });
    rds.client.xmlAnswers["Tuner|<Play_Info>GetParam</Play_Info>"] =
      `<YAMAHA_AV rsp="GET" RC="0"><Tuner><Play_Info><Meta_Info><Program_Service>R</Program_Service>` +
      `<Radio_Text_A>A</Radio_Text_A><Radio_Text_B>B</Radio_Text_B></Meta_Info></Play_Info></Tuner></YAMAHA_AV>`;
    await rds.controller.start();
    expect(rds.acks).toContainEqual({ id: "living.tuner.rdsText", value: "A" });
    expect(rds.acks).toContainEqual({ id: "living.tuner.rdsTextB", value: "B" });
  });

  test("the tuner values are read fresh, never replayed from the remembered probe", async () => {
    // The existence probe is remembered per device (a model property) — its BODY is a
    // snapshot of that moment. Seeding from it published the frequency and RDS text of an
    // earlier session as the CURRENT reading, until the first poll up to a whole interval later.
    const playInfo = (preset: number, val: number, station: string): string =>
      `<YAMAHA_AV rsp="GET" RC="0"><Tuner><Play_Info><Preset><Preset_Sel>${preset}</Preset_Sel></Preset>` +
      `<Tuning><Freq><Val>${val}</Val><Exp>2</Exp><Unit>MHz</Unit></Freq></Tuning>` +
      `<Meta_Info><Program_Service>${station}</Program_Service></Meta_Info></Play_Info></Tuner></YAMAHA_AV>`;

    const memory = new ProbeMemory();
    const first = setup({ Main_Zone: { power: true } });
    (first.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
    first.client.config = { model: "RX-V773" };
    first.client.xmlAnswers["Tuner|<Play_Info>GetParam</Play_Info>"] = playInfo(3, 9810, "Radio X");
    await first.controller.start();

    // Second connect, same device — but it plays a different station now.
    const second = setup({ Main_Zone: { power: true } });
    (second.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
    second.client.config = { model: "RX-V773" };
    second.client.xmlAnswers["Tuner|<Play_Info>GetParam</Play_Info>"] = playInfo(7, 10430, "Radio Y");
    await second.controller.start();
    expect(second.acks).toContainEqual({ id: "living.tuner.rdsService", value: "Radio Y" });
    expect(second.acks).toContainEqual({ id: "living.tuner.frequency", value: 104300 });
    // Nothing from the earlier session is published as the current reading.
    expect(second.acks.some(a => a.value === "Radio X")).toBe(false);
    expect(second.acks.some(a => a.id === "living.tuner.frequency" && a.value === 98100)).toBe(false);
  });

  test("a write to a datapoint this device never reported is dropped, not sent blind", async () => {
    // Object creation has been proof-gated since 2.0.1 — only fields the device's own
    // Basic_Status delivers. The write way was not: a datapoint an adapter version before
    // that created, and that once carried a value (so no sweep removes it), still put a
    // blind command on the wire that the receiver answers with a refusal.
    const s = setup({ Main_Zone: { power: true, volume: -30 } });
    await s.controller.start();
    expect(s.objects).toContain("living.volume");
    expect(s.objects).not.toContain("living.sound.bass");
    s.client.calls.length = 0;
    void s.controller.handleWrite("volume", -25);
    await flush();
    expect(s.client.calls.some(c => c.method === "send")).toBe(true);

    // …and the one the device never reported goes nowhere.
    s.client.calls.length = 0;
    void s.controller.handleWrite("sound.bass", 3);
    await flush();
    expect(s.client.calls).toEqual([]);
  });

  test("a device without <Tuner> gets no tuner states", async () => {
    const s = setup({ Main_Zone: { power: true } });
    await s.controller.start();
    expect(s.objects).not.toContain("living.tuner.preset");
  });

  test("the input state carries the device's own input list as its dropdown", async () => {
    const s = setup({ Main_Zone: { power: true, input: "HDMI1" } });
    s.client.xmlAnswers["Main_Zone|<Input><Input_Sel_Item>GetParam</Input_Sel_Item></Input>"] =
      `<YAMAHA_AV rsp="GET" RC="0"><Main_Zone><Input><Input_Sel_Item>` +
      `<Item_1><Param>HDMI1</Param><RW>RW</RW></Item_1><Item_2><Param>NET RADIO</Param><RW>RW</RW></Item_2>` +
      `</Input_Sel_Item></Input></Main_Zone></YAMAHA_AV>`;
    await s.controller.start();
    const input = s.defs.get("living.input") as
      { declaredStates?: boolean; common?: { states?: Record<string, string> } } | undefined;
    expect(input?.common?.states).toEqual({ HDMI1: "HDMI1", "NET RADIO": "NET RADIO" });
    // The list is the receiver's own declaration — the coordinator may put it on a YNCA-owned input.
    expect(input?.declaredStates).toBe(true);
  });

  // The receiver carries the name its owner gave a socket. Showing "HDMI1" where the device itself
  // says "Apple TV" makes the dropdown unreadable for exactly the sockets a user renamed; the
  // switching value stays the protocol's own (2026-09-09, krobi).
  test("an input the device has named shows that name, and still switches by its protocol value", async () => {
    const s = setup({ Main_Zone: { power: true, input: "HDMI1" } });
    s.client.xmlAnswers["Main_Zone|<Input><Input_Sel_Item>GetParam</Input_Sel_Item></Input>"] =
      `<YAMAHA_AV rsp="GET" RC="0"><Main_Zone><Input><Input_Sel_Item>` +
      `<Item_1><Param>HDMI1</Param><Title>Apple TV</Title></Item_1>` +
      `<Item_2><Param>NET RADIO</Param><Title>NET RADIO</Title></Item_2>` +
      `<Item_3><Param>PHONO</Param></Item_3>` +
      `</Input_Sel_Item></Input></Main_Zone></YAMAHA_AV>`;
    await s.controller.start();
    const input = s.defs.get("living.input") as
      { declaredStates?: boolean; common?: { states?: Record<string, string> } } | undefined;
    expect(input?.common?.states).toEqual({ HDMI1: "Apple TV", "NET RADIO": "NET RADIO", PHONO: "PHONO" });
    expect(input?.declaredStates).toBe(true);
  });

  // An input renamed at the device kept its old label for good — the list was remembered with `once`
  // (audit 2026-09-24, D8).
  test("an input renamed at the device shows its new name on the next connect", async () => {
    const request = "Main_Zone|<Input><Input_Sel_Item>GetParam</Input_Sel_Item></Input>";
    const list = (title: string): string =>
      `<YAMAHA_AV rsp="GET" RC="0"><Main_Zone><Input><Input_Sel_Item>` +
      `<Item_1><Param>HDMI1</Param><Title>${title}</Title></Item_1>` +
      `</Input_Sel_Item></Input></Main_Zone></YAMAHA_AV>`;
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA, "xmlInputs:main": list("Apple TV") });
    const s = setup({ Main_Zone: { power: true, input: "HDMI1" } });
    (s.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
    s.client.xmlAnswers[request] = list("Beamer");
    await s.controller.start();
    const input = s.defs.get("living.input") as { common?: { states?: Record<string, string> } } | undefined;
    expect(input?.common?.states).toEqual({ HDMI1: "Beamer" });
  });

  test("a zone that declares no inputs gets a plain input state, not a declared empty list", async () => {
    const s = setup({ Main_Zone: { power: true, input: "HDMI1" } });
    await s.controller.start();
    const input = s.defs.get("living.input") as { declaredStates?: boolean; common?: { states?: unknown } } | undefined;
    expect(input?.common?.states).toBeUndefined();
    expect(input?.declaredStates).toBeUndefined();
  });
});

describe("desc.xml — the classic generation's own enumerations (2026-09-09)", () => {
  const readFixture = (name: string): string => readFileSync(join(__dirname, "__fixtures__", name), "utf8");
  const withMemory = (s: ReturnType<typeof setup>, memory: ProbeMemory): void => {
    (s.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
  };
  type Def = { declaredStates?: boolean; common?: { states?: Record<string, string>; min?: number; max?: number } };

  test("program, sleep and Adaptive DRC dropdowns are the receiver's own desc.xml enumerations, declared", async () => {
    const memory = new ProbeMemory();
    const s = setup({ Main_Zone: { power: true, soundProgram: "Standard", sleep: "Off", adaptiveDrc: true } });
    withMemory(s, memory);
    s.client.descriptor = readFixture("desc-rx-v473.xml");
    await s.controller.start();
    const def = (id: string): Def | undefined => s.defs.get(id) as Def | undefined;
    expect(Object.keys(def("living.soundProgram")?.common?.states ?? {})).toHaveLength(19);
    expect(def("living.soundProgram")?.declaredStates).toBe(true);
    // The declared steps in the order every protocol shows them: Off first, then the minutes (Y-30).
    expect(Object.keys(def("living.sleep")?.common?.states ?? {})).toEqual([
      "Off",
      "30 min",
      "60 min",
      "90 min",
      "120 min",
    ]);
    expect(def("living.sleep")?.declaredStates).toBe(true);
    // Adaptive DRC is a switch on every protocol (krobi 2026-10-05) — a switch carries no word list.
    expect(def("living.sound.adaptiveDrc")?.common?.states).toBeUndefined();
    expect(memory.remembered("xmlDescriptor:v3")).toMatchObject({ programs: expect.any(Array) });
    // The description is read once per device, not once per zone.
    expect(s.client.calls.filter(c => c.method === "getDescriptor")).toHaveLength(1);
  });

  test("the dialogue level takes the range the description declares", async () => {
    const s = setup({ Main_Zone: { power: true, dialogueLevel: 1 } });
    s.client.descriptor = readFixture("desc-rx-a2060.xml");
    await s.controller.start();
    const def = s.defs.get("living.sound.dialogueLevel") as Def | undefined;
    expect(def?.common?.min).toBe(0);
    expect(def?.common?.max).toBe(3);
  });

  // desc.xml declares the dialogue level's write (`Main_Zone,Sound_Video,Dialogue_Adjust,Dialogue_Lvl`,
  // Put_2 Range 0,3,1) — it stood read-only (audit 2026-09-24, D19).
  test("the dialogue level is writable where the description declares it, and written as a bare number", async () => {
    const s = setup({ Main_Zone: { power: true, dialogueLevel: 1 } });
    s.client.descriptor = readFixture("desc-rx-v675.xml");
    await s.controller.start();
    const def = s.defs.get("living.sound.dialogueLevel") as Def | undefined;
    expect(def?.common).toMatchObject({ write: true, role: "level" });
    s.client.calls.length = 0;
    void s.controller.handleWrite("sound.dialogueLevel", 2);
    await flush();
    expect(s.client.calls).toContainEqual({
      method: "send",
      zone: "Main_Zone",
      inner: "<Sound_Video><Dialogue_Adjust><Dialogue_Lvl>2</Dialogue_Lvl></Dialogue_Adjust></Sound_Video>",
    });
  });

  test("without that declaration the dialogue level stays read-only and a write is not sent", async () => {
    const s = setup({ Main_Zone: { power: true, dialogueLevel: 1 } });
    s.client.descriptor = readFixture("desc-rx-v473.xml");
    await s.controller.start();
    const def = s.defs.get("living.sound.dialogueLevel") as Def | undefined;
    expect(def?.common).toMatchObject({ write: false, role: "value" });
    s.client.calls.length = 0;
    void s.controller.handleWrite("sound.dialogueLevel", 2);
    await flush();
    expect(s.client.calls.filter(c => c.method === "send")).toEqual([]);
  });

  test("a receiver without desc.xml keeps plain states, and the 404 is remembered as definite", async () => {
    const memory = new ProbeMemory();
    const s = setup({ Main_Zone: { power: true, soundProgram: "Standard" } });
    withMemory(s, memory);
    s.client.descriptorError = new HttpStatusError("device refused the request (HTTP 404)", 404);
    await s.controller.start();
    expect((s.defs.get("living.soundProgram") as Def | undefined)?.common?.states).toBeUndefined();
    expect(memory.remembered("xmlDescriptor:v3")).toEqual({ programs: [], sleep: [], adaptiveDrc: [] });
  });

  test("a transient descriptor failure is not remembered — the next connect asks again", async () => {
    const memory = new ProbeMemory();
    const s = setup({ Main_Zone: { power: true } });
    withMemory(s, memory);
    s.client.descriptorError = new Error("XML request timeout");
    await s.controller.start();
    expect(memory.remembered("xmlDescriptor:v3")).toBeUndefined();
  });

  test("a remembered description is not read again", async () => {
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      "xmlDescriptor:v3": { programs: ["Standard"], sleep: [], adaptiveDrc: [] },
    });
    const s = setup({ Main_Zone: { power: true, soundProgram: "Standard" } });
    withMemory(s, memory);
    await s.controller.start();
    expect(s.client.calls.filter(c => c.method === "getDescriptor")).toHaveLength(0);
    expect((s.defs.get("living.soundProgram") as Def | undefined)?.common?.states).toEqual({ Standard: "Standard" });
  });
});

describe("XmlDeviceController object tree and drop handling", () => {
  test("creates the parent channels of a nested datapoint, each exactly once", async () => {
    const s = setup({ Main_Zone: { power: true }, Zone_2: { power: false }, Zone_3: { power: false } });
    await s.controller.start();
    // A datapoint whose parent channel does not exist shows up unnamed in the admin
    // tree (and js-controller warns per write).
    expect(s.objects).toContain("living.multiroom");
    expect(s.objects).toContain("living.multiroom.zone2");
    expect(s.objects).toContain("living.multiroom.zone3");
    // Rewriting the shared parent for every zone churns the object DB on each start.
    expect(s.objects.filter(id => id === "living.multiroom")).toHaveLength(1);
    // The zone channel carries its readable name from the shared CHANNEL_NAME_KEYS table.
    // Channel names are translation objects — the English half is what this test cares about.
    expect((s.defs.get("living.multiroom.zone2")?.common?.name as { en?: string }).en).toBe("Zone 2");
  });

  test("verifyAlive asks the first zone once: no answer is a drop right away, an answer is nothing", async () => {
    // Called by the multi-transport handle when ANOTHER transport of the device dropped: a run
    // of three missed minute-polls is the right bar for a busy receiver, not for one whose YNCA
    // socket just went silent.
    const s = setup({ Main_Zone: { power: true } });
    await s.controller.start();
    const drops: Array<Error | undefined> = [];
    s.controller.onDrop(reason => drops.push(reason));
    expect(await s.controller.verifyAlive()).toBe(true);
    expect(drops).toHaveLength(0);
    let asked = 0;
    s.client.getStatus = (): Promise<BasicStatus> => {
      asked++;
      return Promise.reject(new Error("EHOSTUNREACH"));
    };
    await Promise.all([s.controller.verifyAlive(), s.controller.verifyAlive()]); // two askers, one question
    expect(asked).toBe(1);
    expect(drops).toHaveLength(1);
  });

  test("reports the device gone only after a RUN of failed polls, and only once", async () => {
    const s = setup({ Main_Zone: { power: true } });
    await s.controller.start();
    const drops: Array<Error | undefined> = [];
    s.controller.onDrop(reason => drops.push(reason));

    const fail = (): void => {
      s.client.getStatus = (): Promise<BasicStatus> => Promise.reject(new Error("ECONNREFUSED"));
    };
    const ok = (): void => {
      s.client.getStatus = (): Promise<BasicStatus> => Promise.resolve({ power: true });
    };

    fail();
    s.fire.keepalive?.();
    await flush();
    // XML has no socket event — a single missed poll on a busy receiver is normal.
    // Dropping on it would restart the whole transport set every few minutes.
    expect(drops).toHaveLength(0);

    ok();
    s.fire.keepalive?.();
    await flush();
    fail();
    // The counter must have been reset by the good poll, so this run starts over.
    s.fire.keepalive?.();
    await flush();
    expect(drops).toHaveLength(0);

    for (let i = 0; i < 5; i++) {
      s.fire.keepalive?.();
      await flush();
    }
    expect(drops).toHaveLength(1);
    expect(drops[0]?.message).toMatch(/polls failed/);

    // A second report would make the supervisor reconnect a handle it already replaced.
    for (let i = 0; i < 3; i++) {
      s.fire.keepalive?.();
      await flush();
    }
    expect(drops).toHaveLength(1);
  });
});

describe("XmlDeviceController browse surface (#613)", () => {
  const listBody =
    '<YAMAHA_AV rsp="GET" RC="0"><NET_RADIO><List_Info><Menu_Status>Ready</Menu_Status>' +
    "<Menu_Layer>1</Menu_Layer><Menu_Name>NET RADIO</Menu_Name><Current_List>" +
    "<Line_1><Txt>Bookmarks</Txt><Attribute>Container</Attribute></Line_1></Current_List>" +
    "<Cursor_Position><Current_Line>1</Current_Line><Max_Line>1</Max_Line></Cursor_Position>" +
    "</List_Info></NET_RADIO></YAMAHA_AV>";

  function browseSetup(answers: Record<string, string>): {
    controller: XmlDeviceController;
    client: FakeClient;
    objects: string[];
  } {
    const client = new FakeClient({ Main_Zone: { power: true } });
    client.getXml = (element: string, inner: string): Promise<string> => {
      client.calls.push({ method: "getXml", zone: element, inner });
      if (element in answers) {
        return Promise.resolve(answers[element]);
      }
      // What a real receiver answers for a source without a menu: a bodyless HTTP 400
      // (captured RX-V6A: tuner-list-info, bluetooth-list-info) — the model's own verdict.
      return Promise.reject(new HttpStatusError("device refused the request (HTTP 400)", 400));
    };
    const objects: string[] = [];
    const controller = new XmlDeviceController("living", {
      probeMemory: new ProbeMemory({ __schema: DISCOVERY_SCHEMA }),
      client,
      scheduleKeepalive: () => () => {},
      upsertObject: id => {
        objects.push(id);
        return Promise.resolve();
      },
      setStateAck: () => {},
      log: silentLog,
      gate: testGate(),
    });
    return { controller, client, objects };
  }

  it("creates the browse tree for the sources whose List_Info probe answered", async () => {
    const { controller, objects } = browseSetup({ NET_RADIO: listBody });
    await controller.start();
    expect(objects).toContain("living.player.browse");
    expect(objects).toContain("living.player.browse.home");
  });

  it("creates no browse tree when no source answers the probe", async () => {
    const { controller, objects } = browseSetup({});
    await controller.start();
    expect(objects.some(id => id.includes("player.browse"))).toBe(false);
  });

  it("routes a browse write to the driver (input switch + List_Info read)", async () => {
    const { controller, client } = browseSetup({ NET_RADIO: listBody });
    await controller.start();
    client.calls.length = 0;
    void controller.handleWrite("player.browse.source", "netRadio");
    await flush();
    expect(client.calls).toContainEqual({
      method: "send",
      zone: "Main_Zone",
      inner: "<Input><Input_Sel>NET RADIO</Input_Sel></Input>",
    });
    // Switching the input without fetching the menu is exactly the #613 symptom class
    // (empty menu) — the List_Info read must go out too.
    expect(
      client.calls.some(
        call => call.method === "getXml" && call.zone === "NET_RADIO" && call.inner?.includes("List_Info"),
      ),
    ).toBe(true);
  });
});

describe("XmlDeviceController freshness guard (persisted memory)", () => {
  const sceneRequest = "Main_Zone|<Scene><Scene_Sel_Item>GetParam</Scene_Sel_Item></Scene>";

  test("a matching model keeps the remembered declarations; a different one re-probes", async () => {
    const memory = new ProbeMemory();
    const first = setup({ Main_Zone: { power: true } });
    (first.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
    first.client.config = { model: "RX-V773" };
    first.client.xmlAnswers[sceneRequest] = sceneDeclaration([{ num: 1, title: "Movie" }]);
    await first.controller.start();

    // Same model again: the scene titles are the user's, so they are asked again (D8) — and when the
    // device does not answer this time, the remembered declaration stands in.
    const second = setup({ Main_Zone: { power: true } });
    (second.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
    second.client.config = { model: "RX-V773" };
    second.client.xmlErrors[sceneRequest] = new Error("XML request timeout");
    await second.controller.start();
    expect(second.client.calls.some(c => c.inner?.includes("Scene_Sel_Item"))).toBe(true);
    expect(second.objects).toContain("living.scene.recall");

    // A different model behind the address: the old declarations are void — re-asked.
    const third = setup({ Main_Zone: { power: true } });
    (third.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
    third.client.config = { model: "RX-V575" };
    await third.controller.start();
    expect(third.client.calls.some(c => c.inner?.includes("Scene_Sel_Item"))).toBe(true);
    // The new device declared no scenes — none appear.
    expect(third.objects).not.toContain("living.scene.recall");
  });
});

describe("XmlDeviceController claim-with-proof creation (2.0.1)", () => {
  test("only states whose Basic_Status field the device delivers are created", async () => {
    // A MusicCast-era status: pureDirect/straight delivered, direct/hdmiOut2 never —
    // a blind full-catalog rollout left those standing as valueless objects.
    const s = setup({
      Main_Zone: {
        power: true,
        volume: -40,
        mute: false,
        input: "HDMI1",
        pureDirect: false,
        straight: true,
        hdmiOut1: true,
      },
    });
    await s.controller.start();
    expect(s.objects).toContain("living.sound.pureDirect");
    expect(s.objects).toContain("living.sound.straight");
    expect(s.objects).toContain("living.hdmiOut1");
    expect(s.objects).not.toContain("living.sound.direct");
    expect(s.objects).not.toContain("living.hdmiOut2");
  });

  test("a field remembered from an earlier run keeps its state on a leaner (standby) start", async () => {
    const memory = new ProbeMemory();
    memory.set("xmlStatusFields:main", ["power", "volume", "soundProgram"]);
    const s = setup({ Main_Zone: { power: false } });
    (s.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
    await s.controller.start();
    expect(s.objects).toContain("living.soundProgram");
    // What the device never delivered anywhere stays absent even so.
    expect(s.objects).not.toContain("living.sound.direct");
  });
});

describe("XmlDeviceController proof edge cases (2.0.1 hardening)", () => {
  test("each zone proves its OWN fields — main's straight does not leak a zone2 state", async () => {
    const s = setup({
      Main_Zone: { power: true, input: "HDMI1", straight: true },
      Zone_2: { power: false, input: "AUDIO1" },
    });
    await s.controller.start();
    expect(s.objects).toContain("living.sound.straight");
    expect(s.objects).not.toContain("living.multiroom.zone2.sound.straight");
    expect(s.objects).toContain("living.multiroom.zone2.input");
  });

  test("a field first delivered mid-run gets its object AND its value in the same session, and is remembered", async () => {
    // Until 2.6.0 the field was only remembered and the write skipped (no state without an
    // object); since 2.7.0 the object is created at once and the value follows it.
    const memory = new ProbeMemory();
    const s = setup({ Main_Zone: { power: true } });
    (s.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
    await s.controller.start();
    expect(s.objects).not.toContain("living.soundProgram");
    // The device (now powered on) starts delivering soundProgram in the poll.
    s.client.statuses = { Main_Zone: { power: true, soundProgram: "Standard" } };
    s.fire.keepalive?.();
    await flush();
    expect(s.objects).toContain("living.soundProgram");
    expect(s.acks).toContainEqual({ id: "living.soundProgram", value: "Standard" });
    expect(memory.remembered<string[]>("xmlStatusFields:main")).toContain("soundProgram");
    // The next start (same device memory) has it from the remembered field set.
    const second = setup({ Main_Zone: { power: true, soundProgram: "Standard" } });
    (second.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
    await second.controller.start();
    expect(second.objects).toContain("living.soundProgram");
    expect(second.acks).toContainEqual({ id: "living.soundProgram", value: "Standard" });
  });
});

describe("XmlDeviceController probe memory verdicts (audit 2026-09-02)", () => {
  const sceneRequest = "Main_Zone|<Scene><Scene_Sel_Item>GetParam</Scene_Sel_Item></Scene>";
  const withMemory = (s: ReturnType<typeof setup>, memory: ProbeMemory): void => {
    (s.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
  };

  test("a transient failure during the scene probe is NOT remembered — the next connect asks again", async () => {
    const memory = new ProbeMemory();
    const first = setup({ Main_Zone: { power: true } });
    withMemory(first, memory);
    first.client.config = { model: "RX-V773" };
    // A busy receiver: the scene probe times out while the zone status answered fine.
    first.client.xmlErrors[sceneRequest] = new Error("XML request timeout");
    expect(await first.controller.start()).toBe(true);
    expect(first.objects).not.toContain("living.scene.recall");
    // Before this fix the timeout was remembered as "declares no scenes" — until the model changed.
    expect(memory.remembered("xmlScenes:main")).toBeUndefined();

    const second = setup({ Main_Zone: { power: true } });
    withMemory(second, memory);
    second.client.config = { model: "RX-V773" };
    second.client.xmlAnswers[sceneRequest] = sceneDeclaration([{ num: 1, title: "Movie" }]);
    await second.controller.start();
    expect(second.client.calls.some(c => c.inner?.includes("Scene_Sel_Item"))).toBe(true);
    expect(second.objects).toContain("living.scene.recall");
  });

  test("a bodyless HTTP 400 IS remembered as 'declares none' — the model's own verdict", async () => {
    const memory = new ProbeMemory();
    const first = setup({ Main_Zone: { power: true } });
    withMemory(first, memory);
    first.client.config = { model: "RX-V773" };
    first.client.xmlErrors[sceneRequest] = new HttpStatusError("device refused the request (HTTP 400)", 400);
    await first.controller.start();
    expect(memory.remembered("xmlScenes:main")).toBe("");

    const second = setup({ Main_Zone: { power: true } });
    withMemory(second, memory);
    second.client.config = { model: "RX-V773" };
    await second.controller.start();
    expect(second.client.calls.some(c => c.inner?.includes("Scene_Sel_Item"))).toBe(false);
  });

  test("return code 2 is definite, a state-dependent refusal (RC 3/4) is not", async () => {
    const memory = new ProbeMemory();
    const rc2 = setup({ Main_Zone: { power: true } });
    withMemory(rc2, memory);
    rc2.client.config = { model: "RX-V773" };
    rc2.client.xmlAnswers[sceneRequest] = '<YAMAHA_AV rsp="GET" RC="2"><Main_Zone></Main_Zone></YAMAHA_AV>';
    await rc2.controller.start();
    expect(memory.remembered("xmlScenes:main")).toBe("");

    const memory2 = new ProbeMemory();
    const rc3 = setup({ Main_Zone: { power: true } });
    withMemory(rc3, memory2);
    rc3.client.config = { model: "RX-V773" };
    rc3.client.xmlAnswers[sceneRequest] = '<YAMAHA_AV rsp="GET" RC="3"><Main_Zone></Main_Zone></YAMAHA_AV>';
    await rc3.controller.start();
    expect(rc3.objects).not.toContain("living.scene.recall");
    expect(memory2.remembered("xmlScenes:main")).toBeUndefined();
  });

  // A receiver in standby or busy answers the menu probe with RC 3/4 — "not now". The probe read only
  // the body, stored "no menu" for good, and the device never offered its menus again (D4).
  test("an RC 3/4 answer to the menu probe is not remembered as 'no menu'", async () => {
    for (const rc of ["3", "4"]) {
      const memory = new ProbeMemory();
      const client = new FakeClient({ Main_Zone: { power: true } });
      client.getXml = (element: string, inner: string): Promise<string> => {
        client.calls.push({ method: "getXml", zone: element, inner });
        return Promise.resolve(
          inner.includes("List_Info") ? `<YAMAHA_AV rsp="GET" RC="${rc}"><${element}></${element}></YAMAHA_AV>` : "",
        );
      };
      const controller = new XmlDeviceController("living", {
        client,
        scheduleKeepalive: () => () => {},
        upsertObject: () => Promise.resolve(),
        setStateAck: () => {},
        log: silentLog,
        gate: testGate(),
        probeMemory: memory,
      });
      await controller.start();
      expect(memory.remembered("xmlBrowseSources:v2"), `RC ${rc}`).toBeUndefined();
    }
  });

  // The 2008 generation's menus are List_Info_2 on NET_USB and iPod (RX-V3900 desc.xml); the probe
  // asked only List_Info, and that generation had no menu at all (D5).
  test("a 2008 receiver's NET_USB and iPod menus are found by their List_Info_2", async () => {
    const memory = new ProbeMemory();
    const client = new FakeClient({ Main_Zone: { power: true } });
    client.getXml = (element: string, inner: string): Promise<string> => {
      client.calls.push({ method: "getXml", zone: element, inner });
      if ((element === "NET_USB" || element === "iPod") && inner.includes("List_Info_2")) {
        return Promise.resolve(
          `<YAMAHA_AV rsp="GET" RC="0"><${element}><List_Info_2><Menu_Layer>1</Menu_Layer></List_Info_2></${element}></YAMAHA_AV>`,
        );
      }
      return Promise.reject(new HttpStatusError("device refused the request (HTTP 400)", 400));
    };
    const objects: string[] = [];
    const controller = new XmlDeviceController("living", {
      client,
      scheduleKeepalive: () => () => {},
      upsertObject: id => {
        objects.push(id);
        return Promise.resolve();
      },
      setStateAck: () => {},
      log: silentLog,
      gate: testGate(),
      probeMemory: memory,
    });
    await controller.start();
    // One verdict per source (review 2026-10-05, A21): the proven menus and the ones the model does not have.
    expect(memory.remembered("xmlBrowseSources:v2")).toEqual({
      proven: ["NET_USB/NET RADIO", "NET_USB/PC/MCX", "NET_USB/USB", "iPod"],
      absent: ["NET_RADIO", "SERVER", "USB", "iPod_USB", "JUKE", "Napster", "Pandora", "Rhapsody", "SiriusXM"],
    });
    expect(objects).toContain("living.player.browse.source");
    // One probe per menu element — the three network inputs share NET_USB.
    expect(client.calls.filter(c => c.zone === "NET_USB")).toHaveLength(1);
  });

  test("an RC 2 answer (the model has no such menu) is remembered as none", async () => {
    const memory = new ProbeMemory();
    const client = new FakeClient({ Main_Zone: { power: true } });
    client.getXml = (element: string, inner: string): Promise<string> =>
      Promise.resolve(
        inner.includes("List_Info") ? `<YAMAHA_AV rsp="GET" RC="2"><${element}></${element}></YAMAHA_AV>` : "",
      );
    const controller = new XmlDeviceController("living", {
      client,
      scheduleKeepalive: () => () => {},
      upsertObject: () => Promise.resolve(),
      setStateAck: () => {},
      log: silentLog,
      gate: testGate(),
      probeMemory: memory,
    });
    await controller.start();
    expect(memory.remembered("xmlBrowseSources:v2")).toEqual({
      proven: [],
      absent: [
        "NET_RADIO",
        "SERVER",
        "USB",
        "NET_USB/NET RADIO",
        "NET_USB/PC/MCX",
        "NET_USB/USB",
        "iPod",
        "iPod_USB",
        "JUKE",
        "Napster",
        "Pandora",
        "Rhapsody",
        "SiriusXM",
      ],
    });
  });

  // Review 2026-10-05, A21: one verdict per source — the timed-out menu stays undecided and is asked again, the
  // definite answers of the others are remembered (they were thrown away with it before).
  test("a transient failure during the menu probe leaves that menu undecided, not 'none' for good", async () => {
    const memory = new ProbeMemory();
    const client = new FakeClient({ Main_Zone: { power: true } });
    client.getXml = (element: string, inner: string): Promise<string> => {
      client.calls.push({ method: "getXml", zone: element, inner });
      if (inner.includes("List_Info")) {
        return element === "NET_RADIO"
          ? Promise.reject(new Error("XML request timeout"))
          : Promise.reject(new HttpStatusError("device refused the request (HTTP 400)", 400));
      }
      return Promise.resolve("");
    };
    const objects: string[] = [];
    const controller = new XmlDeviceController("living", {
      client,
      scheduleKeepalive: () => () => {},
      upsertObject: id => {
        objects.push(id);
        return Promise.resolve();
      },
      setStateAck: () => {},
      log: silentLog,
      gate: testGate(),
      probeMemory: memory,
    });
    await controller.start();
    expect(objects.some(id => id.includes("player.browse"))).toBe(false);
    // The NET_RADIO menu could not be asked — it is in neither list, so the next connect asks it again,
    // instead of "this device has no menus" standing for good.
    const verdicts = memory.remembered<{ proven: string[]; absent: string[] }>("xmlBrowseSources:v2");
    expect(verdicts?.proven).toEqual([]);
    expect(verdicts?.absent).not.toContain("NET_RADIO");
    expect(verdicts?.absent).toContain("SERVER");
  });
});

describe("the 2008 dialect drives every write and is remembered (RX-V3900)", () => {
  const withMemory = (s: ReturnType<typeof setup>, memory: ProbeMemory): void => {
    (s.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
  };
  const legacyMain: BasicStatus = {
    power: true,
    volume: -46,
    mute: false,
    input: "TV",
    soundProgram: "2ch Stereo",
    straight: false,
    sleep: "Off",
    dialect: "legacy",
  };

  test("a write is read back from the zone at once — the datapoint is confirmed before the next poll", async () => {
    // Older receivers report nothing by themselves; until 2.10.0 a written value stayed
    // unacknowledged for up to a whole poll interval (60 s by default).
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const s = setup({ Main_Zone: legacyMain, Zone_2: { power: true, volume: -30 } });
    withMemory(s, memory);
    await s.controller.start();
    s.client.calls.length = 0;
    s.acks.length = 0;
    s.client.statuses.Zone_2 = { power: true, volume: -25 };
    void s.controller.handleWrite("multiroom.zone2.volume", -25);
    await new Promise(resolve => setImmediate(resolve));
    const order = s.client.calls.map(c => `${c.method}:${c.zone}`);
    expect(order.indexOf("send:Zone_2")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("getStatus:Zone_2")).toBeGreaterThan(order.indexOf("send:Zone_2"));
    expect(order).not.toContain("getStatus:Main_Zone");
    expect(s.acks).toContainEqual({ id: "living.multiroom.zone2.volume", value: -25 });
  });

  // A refused value stood unacknowledged until the next poll, up to a minute: nothing changed on the
  // device, so only a read-back puts its own value back (audit 2026-09-24; YNCA B4, MusicCast C28).
  test("a write the device refuses is read back at once — the datapoint shows the device's value again", async () => {
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const s = setup({ Main_Zone: legacyMain });
    withMemory(s, memory);
    await s.controller.start();
    s.client.calls.length = 0;
    s.acks.length = 0;
    s.client.sendError = new XmlRefusalError("<Main_Zone>", 3);
    void s.controller.handleWrite("volume", -40);
    await new Promise(resolve => setImmediate(resolve));
    expect(s.client.calls.map(c => `${c.method}:${c.zone}`)).toEqual(["send:Main_Zone", "getStatus:Main_Zone"]);
    expect(s.acks).toContainEqual({ id: "living.volume", value: legacyMain.volume });
  });

  test("a volume write after a legacy status goes out as Vol, a program write as Surr>Pgm_Sel", async () => {
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const s = setup({ Main_Zone: legacyMain });
    withMemory(s, memory);
    await s.controller.start();
    void s.controller.handleWrite("volume", -40);
    void s.controller.handleWrite("soundProgram", "Standard");
    await new Promise(resolve => setImmediate(resolve));
    const sent = s.client.calls.filter(c => c.method === "send").map(c => c.inner);
    expect(sent).toContain("<Vol><Lvl><Val>-400</Val><Exp>1</Exp><Unit>dB</Unit></Lvl></Vol>");
    expect(sent).toContain("<Surr><Pgm_Sel><Straight>Off</Straight><Pgm>Standard</Pgm></Pgm_Sel></Surr>");
    // The dialect is a property of the model — remembered for the next start.
    expect(memory.remembered("xmlDialect")).toBe("legacy");
  });

  test("a remembered legacy dialect drives the writes even before the first status carries one", async () => {
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA, xmlDialect: "legacy" });
    // The zone answers power only this time (standby, say) — no dialect in the status.
    const s = setup({ Main_Zone: { power: false, mute: false } });
    withMemory(s, memory);
    await s.controller.start();
    void s.controller.handleWrite("mute", true);
    await new Promise(resolve => setImmediate(resolve));
    expect(s.client.calls.filter(c => c.method === "send").map(c => c.inner)).toContain("<Vol><Mute>On</Mute></Vol>");
  });

  test("a classic receiver keeps the classic elements — nothing is remembered as legacy", async () => {
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const s = setup({ Main_Zone: { power: true, volume: -30, mute: false, dialect: "classic" } });
    withMemory(s, memory);
    await s.controller.start();
    void s.controller.handleWrite("volume", -25);
    await new Promise(resolve => setImmediate(resolve));
    expect(s.client.calls.filter(c => c.method === "send").map(c => c.inner)).toContain(
      "<Volume><Lvl><Val>-250</Val><Exp>1</Exp><Unit>dB</Unit></Lvl></Volume>",
    );
    expect(memory.remembered("xmlDialect")).toBe("classic");
  });
});

describe("the zone commands desc.xml declares: pads, transport keys, zone names (coverage audit 2026-09-09)", () => {
  const DECLARES = `<Unit><Menu><Cmd_List>
    <Define ID="P18">Main_Zone,Cursor_Control,Cursor</Define>
    <Define ID="P19">Main_Zone,Cursor_Control,Menu_Control</Define>
    <Define ID="P24">Main_Zone,Play_Control,Playback</Define>
    <Define ID="P18">Zone_2,Cursor_Control,Cursor</Define>
    <Define ID="P24">Zone_2,Play_Control,Playback</Define>
    <Define ID="P20">Zone_2,Volume,Output</Define>
  </Cmd_List></Menu></Unit>`;
  const statuses = { Main_Zone: { power: true, volume: -30 }, Zone_2: { power: true, volume: -20 } };
  const sent = (s: ReturnType<typeof setup>): Array<{ zone: string; inner?: string }> =>
    s.client.calls.filter(c => c.method === "send").map(c => ({ zone: c.zone, inner: c.inner }));
  const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

  test("a zone with the zone-wide cursor gets a pad under the zone; a key press goes to the zone element", async () => {
    const s = setup(statuses);
    s.client.descriptor = DECLARES;
    await s.controller.start();
    const pad = s.defs.get("living.multiroom.zone2.remote.cursor") as { common?: { states?: Record<string, string> } };
    expect(Object.keys(pad?.common?.states ?? {})).toEqual(["up", "down", "left", "right", "select", "return", "home"]);
    // Zone 2 declares no Menu_Control — no menu key there; the main zone has both.
    expect(s.defs.has("living.multiroom.zone2.remote.menu")).toBe(false);
    expect(s.defs.has("living.remote.cursor")).toBe(true);
    const menu = s.defs.get("living.remote.menu") as { common?: { states?: Record<string, string> } };
    expect(Object.keys(menu?.common?.states ?? {})).toEqual(["on_screen", "top_menu", "menu", "option", "display"]);
    void s.controller.handleWrite("multiroom.zone2.remote.cursor", "up");
    void s.controller.handleWrite("remote.menu", "on_screen");
    void s.controller.handleWrite("remote.cursor", "sideways"); // no such key
    await tick();
    expect(sent(s)).toEqual([
      { zone: "Zone_2", inner: "<Cursor_Control><Cursor>Up</Cursor></Cursor_Control>" },
      { zone: "Main_Zone", inner: "<Cursor_Control><Menu_Control>On Screen</Menu_Control></Cursor_Control>" },
    ]);
  });

  test("with a menu source and the zone-wide pad declared, a main-zone key press goes zone-wide even with no menu open", async () => {
    const s = setup(statuses);
    s.client.descriptor = DECLARES;
    s.client.xmlAnswers["NET_RADIO|<List_Info>GetParam</List_Info>"] =
      '<YAMAHA_AV rsp="GET" RC="0"><NET_RADIO><List_Info><Menu_Status>Ready</Menu_Status><Menu_Layer>1</Menu_Layer><Menu_Name>NET RADIO</Menu_Name><Current_List><Line_1><Txt>Bookmarks</Txt><Attribute>Container</Attribute></Line_1></Current_List><Cursor_Position><Current_Line>1</Current_Line><Max_Line>1</Max_Line></Cursor_Position></List_Info></NET_RADIO></YAMAHA_AV>';
    await s.controller.start();
    expect(s.defs.has("living.player.browse.source")).toBe(true);
    expect(s.defs.has("living.remote.menu")).toBe(true);
    void s.controller.handleWrite("remote.cursor", "up");
    await tick();
    expect(sent(s)).toEqual([{ zone: "Main_Zone", inner: "<Cursor_Control><Cursor>Up</Cursor></Cursor_Control>" }]);
  });

  test("a receiver without the declaration keeps the menu-bound pad and no zone pads", async () => {
    const s = setup(statuses);
    await s.controller.start();
    expect(s.defs.has("living.remote.cursor")).toBe(false);
    expect(s.defs.has("living.multiroom.zone2.remote.cursor")).toBe(false);
    expect(s.defs.has("living.player.play")).toBe(false);
  });

  test("transport keys exist per declared zone and write the declared Playback words", async () => {
    const s = setup(statuses);
    s.client.descriptor = DECLARES;
    await s.controller.start();
    for (const key of ["play", "pause", "stop", "next", "prev"]) {
      expect(s.defs.has(`living.player.${key}`), key).toBe(true);
      expect(s.defs.has(`living.multiroom.zone2.player.${key}`), key).toBe(true);
    }
    void s.controller.handleWrite("multiroom.zone2.player.next", true);
    void s.controller.handleWrite("player.pause", true);
    await tick();
    expect(sent(s)).toEqual([
      { zone: "Zone_2", inner: "<Play_Control><Playback>Skip Fwd</Playback></Play_Control>" },
      { zone: "Main_Zone", inner: "<Play_Control><Playback>Pause</Playback></Play_Control>" },
    ]);
  });

  test("the zone names come from each zone's Config, are remembered, and a write renames the zone on the device", async () => {
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const s = setup(statuses);
    (s.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
    s.client.xmlAnswers["Main_Zone|<Config>GetParam</Config>"] =
      '<YAMAHA_AV rsp="GET" RC="0"><Main_Zone><Config><Name><Zone>Living</Zone></Name></Config></Main_Zone></YAMAHA_AV>';
    s.client.xmlAnswers["Zone_2|<Config>GetParam</Config>"] =
      '<YAMAHA_AV rsp="GET" RC="0"><Zone_2><Config><Name><Zone>Kitchen</Zone></Name></Config></Zone_2></YAMAHA_AV>';
    await s.controller.start();
    expect(s.acks).toContainEqual({ id: "living.zoneName", value: "Living" });
    expect(s.acks).toContainEqual({ id: "living.multiroom.zone2.zoneName", value: "Kitchen" });
    expect(memory.remembered("xmlZoneNames:zone2")).toEqual({ zone: "Kitchen", zoneB: "" });
    void s.controller.handleWrite("multiroom.zone2.zoneName", "Küche");
    // The device takes the name: its Config carries it from now on.
    s.client.xmlAnswers["Zone_2|<Config>GetParam</Config>"] =
      '<YAMAHA_AV rsp="GET" RC="0"><Zone_2><Config><Name><Zone>Küche</Zone></Name></Config></Zone_2></YAMAHA_AV>';
    await tick();
    expect(sent(s)).toEqual([{ zone: "Zone_2", inner: "<Config><Name><Zone>Küche</Zone></Name></Config>" }]);
    // The new name is read back, confirmed on the datapoint and remembered — the next start must
    // not bring the old one back from the probe memory (until 2.10.0 it did).
    expect(s.acks).toContainEqual({ id: "living.multiroom.zone2.zoneName", value: "Küche" });
    expect(memory.remembered("xmlZoneNames:zone2")).toEqual({ zone: "Küche", zoneB: "" });
    // The next start reads the name again (D8); a device that does not answer this time keeps the
    // remembered one — never the old "Kitchen".
    const second = setup(statuses);
    (second.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
    second.client.xmlErrors["Zone_2|<Config>GetParam</Config>"] = new Error("XML request timeout");
    await second.controller.start();
    expect(second.acks).toContainEqual({ id: "living.multiroom.zone2.zoneName", value: "Küche" });
    expect(second.acks).not.toContainEqual({ id: "living.multiroom.zone2.zoneName", value: "Kitchen" });
  });

  // Renamed at the device (its own menu, the AV Controller app): remembered with `once`, the old name
  // stood for good, even across restarts (audit 2026-09-24, D8).
  test("a zone renamed at the device shows its new name on the next connect", async () => {
    const memory = new ProbeMemory({
      __schema: DISCOVERY_SCHEMA,
      "xmlZoneNames:zone2": { zone: "Kitchen", zoneB: "" },
    });
    const s = setup(statuses);
    (s.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
    s.client.xmlAnswers["Zone_2|<Config>GetParam</Config>"] =
      '<YAMAHA_AV rsp="GET" RC="0"><Zone_2><Config><Name><Zone>Terrace</Zone></Name></Config></Zone_2></YAMAHA_AV>';
    await s.controller.start();
    expect(s.acks).toContainEqual({ id: "living.multiroom.zone2.zoneName", value: "Terrace" });
    expect(memory.remembered("xmlZoneNames:zone2")).toEqual({ zone: "Terrace", zoneB: "" });
  });

  // desc.xml declares the zone name as `Text 1,9,Latin-1`; a longer one, a line break or a character
  // Latin-1 cannot carry went out unchecked (audit 2026-09-24, D18).
  test("a zone name the device cannot take is not sent — one it can is", async () => {
    const s = setup(statuses);
    s.client.xmlAnswers["Zone_2|<Config>GetParam</Config>"] =
      '<YAMAHA_AV rsp="GET" RC="0"><Zone_2><Config><Name><Zone>Kitchen</Zone></Name></Config></Zone_2></YAMAHA_AV>';
    await s.controller.start();
    for (const name of ["Living Room", "A\r\nB", "Küche ♥"]) {
      void s.controller.handleWrite("multiroom.zone2.zoneName", name);
    }
    await tick();
    expect(sent(s)).toEqual([]);
    void s.controller.handleWrite("multiroom.zone2.zoneName", "Küche");
    await tick();
    expect(sent(s)).toEqual([{ zone: "Zone_2", inner: "<Config><Name><Zone>Küche</Zone></Name></Config>" }]);
  });

  // The zone-name confirmation hangs off a detached `.then`, so a throw inside it has nobody to
  // report to — the chain needs its own receiver, exactly like the object creation in seedZone.
  test("a failing zone-name confirmation is caught, not left as an unhandled rejection", async () => {
    const s = setup(statuses);
    s.client.xmlAnswers["Zone_2|<Config>GetParam</Config>"] =
      '<YAMAHA_AV rsp="GET" RC="0"><Zone_2><Config><Name><Zone>Kitchen</Zone></Name></Config></Zone_2></YAMAHA_AV>';
    await s.controller.start();
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    try {
      s.breakAcks.on = true;
      void s.controller.handleWrite("multiroom.zone2.zoneName", "Küche");
      await tick();
      await tick();
    } finally {
      process.off("unhandledRejection", onRejection);
      s.breakAcks.on = false;
    }
    expect(rejections).toEqual([]);
  });

  // A refused name stood unconfirmed on the datapoint until the next start: the zone status does
  // not carry the name, so no poll put the device's own back (audit 2026-09-24).
  test("a rejected zone-name write shows the device's name again and does not remember the written one", async () => {
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const s = setup(statuses);
    (s.controller as unknown as { deps: { probeMemory?: ProbeMemory } }).deps.probeMemory = memory;
    s.client.xmlAnswers["Zone_2|<Config>GetParam</Config>"] =
      '<YAMAHA_AV rsp="GET" RC="0"><Zone_2><Config><Name><Zone>Kitchen</Zone></Name></Config></Zone_2></YAMAHA_AV>';
    await s.controller.start();
    s.acks.length = 0;
    s.client.sendError = new XmlRefusalError("<Zone_2>", 3);
    void s.controller.handleWrite("multiroom.zone2.zoneName", "Küche");
    await tick();
    expect(s.acks.filter(ack => ack.id === "living.multiroom.zone2.zoneName")).toEqual([
      { id: "living.multiroom.zone2.zoneName", value: "Kitchen" },
    ]);
    expect(memory.remembered("xmlZoneNames:zone2")).toEqual({ zone: "Kitchen", zoneB: "" });
  });

  test("a zone whose Config carries no name gets no name datapoint", async () => {
    const s = setup(statuses);
    s.client.xmlAnswers["Main_Zone|<Config>GetParam</Config>"] = '<YAMAHA_AV rsp="GET" RC="2"></YAMAHA_AV>';
    await s.controller.start();
    expect(s.defs.has("living.zoneName")).toBe(false);
    expect(s.defs.has("living.multiroom.zone2.zoneName")).toBe(false);
  });
});

describe("XML: a field the device delivers for the first time becomes an object in the SAME session (2.7.0)", () => {
  const statuses = { Main_Zone: { power: true, volume: -40 } };

  test("a poll that carries a new field creates its object and writes the value at once", async () => {
    const s = setup(statuses);
    await s.controller.start();
    expect(s.defs.has("living.sound.enhancer")).toBe(false);
    s.objects.length = 0;
    s.acks.length = 0;
    // The receiver was in standby at start and reports the enhancer only now.
    s.client.statuses.Main_Zone = { power: true, volume: -40, enhancer: true };
    s.fire.keepalive?.();
    await flush();
    expect(s.objects).toContain("living.sound.enhancer");
    expect(s.acks).toContainEqual({ id: "living.sound.enhancer", value: true });
  });

  test("a poll with the same fields creates nothing", async () => {
    const s = setup(statuses);
    await s.controller.start();
    s.objects.length = 0;
    s.fire.keepalive?.();
    await flush();
    expect(s.objects).toEqual([]);
  });

  test("a field that vanishes from a later poll removes nothing — shrinking stays a start-time decision", async () => {
    const s = setup({ Main_Zone: { power: true, volume: -40, enhancer: true } });
    await s.controller.start();
    expect(s.defs.has("living.sound.enhancer")).toBe(true);
    s.objects.length = 0;
    s.client.statuses.Main_Zone = { power: true, volume: -40 };
    s.fire.keepalive?.();
    await flush();
    expect(s.objects).toEqual([]);
    expect(s.defs.has("living.sound.enhancer")).toBe(true);
  });
});

// Without desc.xml (the 2020 generation) the zone's status shows its form, and the write follows it (D6).
describe("XmlDeviceController writes a zone in the form its status shows", () => {
  test("zone 2 reporting the Manual/Current form is written in that form; the main zone stays classic", async () => {
    const s = setup({
      Main_Zone: { power: true, bass: 0, enhancer: true },
      Zone_2: {
        power: true,
        bass: 0,
        enhancer: true,
        toneMode: "Auto",
        zoneForm: { toneManual: true, enhancerCurrent: true },
      },
    });
    await s.controller.start();
    expect(s.acks).toContainEqual({ id: "living.multiroom.zone2.sound.toneMode", value: "Auto" });
    s.client.calls.length = 0;
    void s.controller.handleWrite("multiroom.zone2.sound.bass", 2);
    void s.controller.handleWrite("multiroom.zone2.sound.enhancer", false);
    void s.controller.handleWrite("sound.bass", 2);
    await flush();
    const sends = s.client.calls.filter(c => c.method === "send").map(c => `${c.zone}:${c.inner}`);
    expect(sends).toEqual([
      "Zone_2:<Sound_Video><Tone><Manual><Bass><Val>20</Val><Exp>1</Exp><Unit>dB</Unit></Bass></Manual></Tone></Sound_Video>",
      "Zone_2:<Surround><Current><Enhancer>Off</Enhancer></Current></Surround>",
      "Main_Zone:<Sound_Video><Tone><Bass><Val>20</Val><Exp>1</Exp><Unit>dB</Unit></Bass></Tone></Sound_Video>",
    ]);
  });
});

// A zone that declares other bounds than the constants carries them, and a write snaps to its step (D16/D10).
describe("XmlDeviceController takes the level ranges the description declares per zone", () => {
  type Def = { declaredStates?: boolean; common?: { states?: Record<string, string>; min?: number; max?: number } };
  test("zone 2's declared −60…0/1 dB reaches its volume datapoint and its writes", async () => {
    const desc =
      '<Unit><Menu Func="Subunit" YNC_Tag="Main_Zone"><Cmd_List><Define ID="P2">Main_Zone,Volume,Lvl</Define></Cmd_List>' +
      '<Put_2><Cmd Type="Number" ID="P2">Val=Param_1:Exp=Param_2:Unit=Param_3</Cmd><Param_1><Range>-805,165,5</Range></Param_1>' +
      "<Param_2><Direct>1</Direct></Param_2></Put_2></Menu>" +
      '<Menu Func="Subunit" YNC_Tag="Zone_2"><Cmd_List><Define ID="P2">Zone_2,Volume,Lvl</Define></Cmd_List>' +
      '<Put_2><Cmd Type="Number" ID="P2">Val=Param_1:Exp=Param_2:Unit=Param_3</Cmd><Param_1><Range>-600,0,10</Range></Param_1>' +
      "<Param_2><Direct>1</Direct></Param_2></Put_2></Menu></Unit>";
    const s = setup({ Main_Zone: { power: true, volume: -30 }, Zone_2: { power: true, volume: -30 } });
    s.client.descriptor = desc;
    await s.controller.start();
    const zone2 = s.defs.get("living.multiroom.zone2.volume") as Def | undefined;
    expect(zone2?.common).toMatchObject({ min: -60, max: 0, step: 1 });
    const main = s.defs.get("living.volume") as Def | undefined;
    expect(main?.common).toMatchObject({ min: -80.5, max: 16.5, step: 0.5 });
    s.client.calls.length = 0;
    void s.controller.handleWrite("multiroom.zone2.volume", -30.4);
    await flush();
    expect(s.client.calls.find(c => c.method === "send")?.inner).toBe(
      "<Volume><Lvl><Val>-300</Val><Exp>1</Exp><Unit>dB</Unit></Lvl></Volume>",
    );
  });
});

// Every desc.xml declares `System,Power_Control,Power`; the predecessor switched all zones with it, and a
// receiver without YNCA had no such switch (audit 2026-09-29, D4).
describe("XmlDeviceController all-zones power", () => {
  const POWER = "<Power_Control><Power>GetParam</Power></Power_Control>";

  test("a device that answers the system power gets multiroom.masterPower, read and written on System", async () => {
    const s = setup({ Main_Zone: { power: true } });
    s.client.xmlAnswers[`System|${POWER}`] =
      '<YAMAHA_AV rsp="GET" RC="0"><System><Power_Control><Power>Standby</Power></Power_Control></System></YAMAHA_AV>';
    await s.controller.start();
    expect(s.objects).toContain("living.multiroom.masterPower");
    expect(s.acks).toContainEqual({ id: "living.multiroom.masterPower", value: false });
    s.client.calls.length = 0;
    void s.controller.handleWrite("multiroom.masterPower", true);
    await new Promise(resolve => setImmediate(resolve));
    expect(s.client.calls).toContainEqual({
      method: "send",
      zone: "System",
      inner: "<Power_Control><Power>On</Power></Power_Control>",
    });
  });

  test("the keepalive reads the all-zones power again", async () => {
    const s = setup({ Main_Zone: { power: true } });
    s.client.xmlAnswers[`System|${POWER}`] =
      '<YAMAHA_AV rsp="GET" RC="0"><System><Power_Control><Power>Standby</Power></Power_Control></System></YAMAHA_AV>';
    await s.controller.start();
    s.client.xmlAnswers[`System|${POWER}`] =
      '<YAMAHA_AV rsp="GET" RC="0"><System><Power_Control><Power>On</Power></Power_Control></System></YAMAHA_AV>';
    s.acks.length = 0;
    s.fire.keepalive?.();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    expect(s.acks).toContainEqual({ id: "living.multiroom.masterPower", value: true });
  });

  test("a device that does not answer it gets no switch, and a write sends nothing", async () => {
    const s = setup({ Main_Zone: { power: true } });
    await s.controller.start();
    expect(s.objects).not.toContain("living.multiroom.masterPower");
    s.client.calls.length = 0;
    void s.controller.handleWrite("multiroom.masterPower", true);
    await new Promise(resolve => setImmediate(resolve));
    expect(s.client.calls.filter(c => c.method === "send")).toEqual([]);
  });
});

describe("XmlDeviceController player block from the source's Play_Info (audit 2026-09-29, D3)", () => {
  const INPUTS = "<Input><Input_Sel_Item>GetParam</Input_Sel_Item></Input>";
  const PLAY_INFO = "<Play_Info>GetParam</Play_Info>";
  // The RX-V6A input list shape: every input names the element behind it in <Src_Name>.
  const inputList =
    '<YAMAHA_AV rsp="GET" RC="0"><Main_Zone><Input><Input_Sel_Item>' +
    "<Item_1><Param>NET RADIO</Param><RW>RW</RW><Title></Title><Src_Name>NET_RADIO</Src_Name><Src_Number>1</Src_Number></Item_1>" +
    "<Item_2><Param>HDMI1</Param><RW>RW</RW><Title></Title><Src_Name></Src_Name><Src_Number>1</Src_Number></Item_2>" +
    "</Input_Sel_Item></Input></Main_Zone></YAMAHA_AV>";
  // The RX-V6A NET_RADIO capture shape, with a station playing.
  const playing =
    '<YAMAHA_AV rsp="GET" RC="0"><NET_RADIO><Play_Info><Feature_Availability>Ready</Feature_Availability>' +
    "<Playback_Info>Play</Playback_Info><Time><Elapsed></Elapsed></Time><Meta_Info><Station>Radio &amp; Co</Station>" +
    "<Album></Album><Song>Blue</Song></Meta_Info><Album_ART><URL>/YamahaRemoteControl/AlbumART/AlbumART.jpg</URL>" +
    "<ID>41</ID><Format>JPEG</Format></Album_ART></Play_Info></NET_RADIO></YAMAHA_AV>";

  test("a zone on a media input shows what its source plays, under player.*", async () => {
    const s = setup({ Main_Zone: { power: true, input: "NET RADIO" } });
    s.client.xmlAnswers[`Main_Zone|${INPUTS}`] = inputList;
    s.client.xmlAnswers[`NET_RADIO|${PLAY_INFO}`] = playing;
    await s.controller.start();
    expect(s.acks).toEqual(
      expect.arrayContaining([
        { id: "living.player.source", value: "NET RADIO" },
        { id: "living.player.playback", value: MEDIA_STATE.play },
        { id: "living.player.station", value: "Radio & Co" },
        { id: "living.player.track", value: "Blue" },
        { id: "living.player.album", value: "" },
        { id: "living.player.albumArt", value: "http://192.0.2.10/YamahaRemoteControl/AlbumART/AlbumART.jpg" },
      ]),
    );
    // Claim with proof: NET_RADIO names no artist and reports no play mode, so none is built.
    expect(s.objects).not.toContain("living.player.artist");
    expect(s.objects).not.toContain("living.player.repeat");
    expect(s.objects).toContain("living.player");
  });

  test("a zone on a socket reads no Play_Info and builds no player block", async () => {
    const s = setup({ Main_Zone: { power: true, input: "HDMI1" } });
    s.client.xmlAnswers[`Main_Zone|${INPUTS}`] = inputList;
    s.client.xmlAnswers[`NET_RADIO|${PLAY_INFO}`] = playing;
    await s.controller.start();
    expect(s.client.calls.some(c => c.zone === "NET_RADIO" && c.inner === PLAY_INFO)).toBe(false);
    expect(s.objects.filter(id => id.startsWith("living.player"))).toEqual([]);
  });

  test("a zone that leaves its source clears the block on the next poll", async () => {
    const statuses: Record<string, BasicStatus> = { Main_Zone: { power: true, input: "NET RADIO" } };
    const s = setup(statuses);
    s.client.xmlAnswers[`Main_Zone|${INPUTS}`] = inputList;
    s.client.xmlAnswers[`NET_RADIO|${PLAY_INFO}`] = playing;
    await s.controller.start();
    statuses.Main_Zone = { power: true, input: "HDMI1" };
    s.acks.length = 0;
    s.fire.keepalive?.();
    await flush();
    await flush();
    expect(s.acks).toEqual(
      expect.arrayContaining([
        { id: "living.player.source", value: "" },
        { id: "living.player.playback", value: MEDIA_STATE.stop },
        { id: "living.player.station", value: "" },
        { id: "living.player.track", value: "" },
        { id: "living.player.albumArt", value: "" },
      ]),
    );
  });

  test("an input switch reads the player block back", async () => {
    const statuses: Record<string, BasicStatus> = { Main_Zone: { power: true, input: "HDMI1" } };
    const s = setup(statuses);
    s.client.xmlAnswers[`Main_Zone|${INPUTS}`] = inputList;
    s.client.xmlAnswers[`NET_RADIO|${PLAY_INFO}`] = playing;
    await s.controller.start();
    statuses.Main_Zone = { power: true, input: "NET RADIO" };
    s.client.calls.length = 0;
    void s.controller.handleWrite("input", "NET RADIO");
    await flush();
    await flush();
    await flush();
    expect(s.client.calls.some(c => c.zone === "NET_RADIO" && c.inner === PLAY_INFO)).toBe(true);
  });

  test("a transport key reads the player block back", async () => {
    const s = setup({ Main_Zone: { power: true, input: "NET RADIO" } });
    s.client.xmlAnswers[`Main_Zone|${INPUTS}`] = inputList;
    s.client.xmlAnswers[`NET_RADIO|${PLAY_INFO}`] = playing;
    s.client.descriptor =
      '<Unit><Menu><Cmd_List><Define ID="P24">Main_Zone,Play_Control,Playback</Define></Cmd_List></Menu></Unit>';
    await s.controller.start();
    expect(s.defs.has("living.player.pause")).toBe(true);
    s.client.calls.length = 0;
    void s.controller.handleWrite("player.pause", true);
    await flush();
    await flush();
    await flush();
    expect(s.client.calls.some(c => c.method === "getXml" && c.zone === "NET_RADIO" && c.inner === PLAY_INFO)).toBe(
      true,
    );
  });
});

describe("the device description decides what is writable (audit 2026-09-29, D11/D18)", () => {
  const readFixture = (name: string): string => readFileSync(join(__dirname, "__fixtures__", name), "utf8");
  type Def = {
    common?: { write?: boolean; role?: string; states?: Record<string, string>; min?: number; max?: number };
  };

  // HTR-4069 and RX-S601D report `OUT_1` in their status, but their descriptions declare no write
  // for it: the switch pretended a command that the device refuses.
  test("an output the status reports but the description does not declare is read-only, and a write is not sent", async () => {
    const s = setup({ Main_Zone: { power: true, hdmiOut1: true } });
    s.client.descriptor = readFixture("desc-rx-v675.xml");
    await s.controller.start();
    expect((s.defs.get("living.hdmiOut1") as Def | undefined)?.common?.write).toBe(false);
    s.client.calls.length = 0;
    void s.controller.handleWrite("hdmiOut1", false);
    await flush();
    expect(s.client.calls.filter(c => c.method === "send")).toEqual([]);
  });

  test("where the description declares it, the same output is written on System", async () => {
    const s = setup({ Main_Zone: { power: true, hdmiOut2: true } });
    s.client.descriptor = readFixture("desc-rx-a2060.xml");
    await s.controller.start();
    expect((s.defs.get("living.hdmiOut2") as Def | undefined)?.common?.write).toBe(true);
    void s.controller.handleWrite("hdmiOut2", false);
    await flush();
    expect(s.client.calls).toContainEqual({
      method: "send",
      zone: "System",
      inner: "<Sound_Video><HDMI><Output><OUT_2>Off</OUT_2></Output></HDMI></Sound_Video>",
    });
  });

  // RX-A2060 zones 2/3 declare `Sound_Video,Tone,Mode` with Put_1 Auto/Bypass/Manual (P9).
  test("the RX-A2060's zone 2 tone mode is writable with the words the description declares", async () => {
    const s = setup({ Main_Zone: { power: true }, Zone_2: { power: true, toneMode: "Auto" } });
    s.client.descriptor = readFixture("desc-rx-a2060.xml");
    await s.controller.start();
    const def = s.defs.get("living.multiroom.zone2.sound.toneMode") as Def | undefined;
    expect(def?.common).toMatchObject({ write: true, states: { Auto: "Auto", Bypass: "Bypass", Manual: "Manual" } });
    void s.controller.handleWrite("multiroom.zone2.sound.toneMode", "Bypass");
    await flush();
    expect(s.client.calls).toContainEqual({
      method: "send",
      zone: "Zone_2",
      inner: "<Sound_Video><Tone><Mode>Bypass</Mode></Tone></Sound_Video>",
    });
  });

  test("the dialogue lift takes its bare Param_1 range; without its declaration it is a read-only value", async () => {
    const declared = setup({ Main_Zone: { power: true, dialogueLift: 1 } });
    declared.client.descriptor = readFixture("desc-rx-v675.xml");
    await declared.controller.start();
    expect((declared.defs.get("living.sound.dialogueLift") as Def | undefined)?.common).toMatchObject({
      write: true,
      role: "level",
      min: 0,
      max: 5,
    });
    // The HTR-4069 declares a command list without the lift.
    const absent = setup({ Main_Zone: { power: true, dialogueLift: 1 } });
    absent.client.descriptor =
      '<Unit><Menu YNC_Tag="Main_Zone"><Put_1 ID="P1">On</Put_1><Cmd_List><Define ID="P1">Main_Zone,Power_Control,Power</Define></Cmd_List></Menu></Unit>';
    await absent.controller.start();
    expect((absent.defs.get("living.sound.dialogueLift") as Def | undefined)?.common).toMatchObject({
      write: false,
      role: "value",
    });
  });

  test("without a description the catalog rule stands", async () => {
    const s = setup({ Main_Zone: { power: true, hdmiOut1: true, dialogueLift: 1 } });
    await s.controller.start();
    expect((s.defs.get("living.hdmiOut1") as Def | undefined)?.common?.write).toBe(true);
    expect((s.defs.get("living.sound.dialogueLift") as Def | undefined)?.common?.write).toBe(true);
  });
});

describe("declared functions YNCA and MusicCast carry under the same ids (audit 2026-09-29, D15)", () => {
  const readFixture = (name: string): string => readFileSync(join(__dirname, "__fixtures__", name), "utf8");
  type Def = { common?: { write?: boolean; role?: string; min?: number; max?: number; type?: string } };
  const sends = (s: ReturnType<typeof setup>): Array<{ zone: string; inner?: string }> =>
    s.client.calls.filter(c => c.method === "send").map(c => ({ zone: c.zone, inner: c.inner }));

  test("the DTS dialogue control: read from Basic_Status, writable with the declared range", async () => {
    const s = setup({ Main_Zone: { power: true, dtsDialogueControl: 2 } });
    s.client.descriptor = readFixture("desc-rx-a2060.xml");
    await s.controller.start();
    expect((s.defs.get("living.sound.dtsDialogueControl") as Def | undefined)?.common).toMatchObject({
      write: true,
      role: "level",
      min: 0,
      max: 6,
    });
    expect(s.acks).toContainEqual({ id: "living.sound.dtsDialogueControl", value: 2 });
    void s.controller.handleWrite("sound.dtsDialogueControl", 4);
    await flush();
    expect(sends(s)).toContainEqual({
      zone: "Main_Zone",
      inner:
        "<Sound_Video><Dialogue_Adjust><DTS_Dialogue_Control>4</DTS_Dialogue_Control></Dialogue_Adjust></Sound_Video>",
    });
  });

  test("the contents display of a zone that declares it is read and written", async () => {
    const s = setup({ Main_Zone: { power: true } });
    s.client.descriptor = readFixture("desc-rx-a2060.xml");
    s.client.xmlAnswers["Main_Zone|<Cursor_Control><Contents_Display>GetParam</Contents_Display></Cursor_Control>"] =
      '<YAMAHA_AV rsp="GET" RC="0"><Main_Zone><Cursor_Control><Contents_Display>On</Contents_Display></Cursor_Control></Main_Zone></YAMAHA_AV>';
    await s.controller.start();
    expect(s.acks).toContainEqual({ id: "living.sound.contentsDisplay", value: true });
    void s.controller.handleWrite("sound.contentsDisplay", false);
    await flush();
    expect(sends(s)).toContainEqual({
      zone: "Main_Zone",
      inner: "<Cursor_Control><Contents_Display>Off</Contents_Display></Cursor_Control>",
    });
  });

  test("the read-back after a contents display write shows what the device reports — and nothing when it says nothing", async () => {
    const get = "Main_Zone|<Cursor_Control><Contents_Display>GetParam</Contents_Display></Cursor_Control>";
    const answer = (inner: string): string =>
      `<YAMAHA_AV rsp="GET" RC="0"><Main_Zone><Cursor_Control>${inner}</Cursor_Control></Main_Zone></YAMAHA_AV>`;
    const s = setup({ Main_Zone: { power: true } });
    s.client.descriptor = readFixture("desc-rx-a2060.xml");
    s.client.xmlAnswers[get] = answer("<Contents_Display>On</Contents_Display>");
    await s.controller.start();
    s.client.xmlAnswers[get] = answer("<Contents_Display>Off</Contents_Display>");
    s.acks.length = 0;
    void s.controller.handleWrite("sound.contentsDisplay", false);
    await flush();
    expect(s.acks).toContainEqual({ id: "living.sound.contentsDisplay", value: false });
    // An answer without the element is no value — not "off".
    s.client.xmlAnswers[get] = answer("");
    s.acks.length = 0;
    void s.controller.handleWrite("sound.contentsDisplay", true);
    await flush();
    expect(s.acks.filter(ack => ack.id === "living.sound.contentsDisplay")).toEqual([]);
  });

  test("a zone that does not declare it reads nothing and builds nothing", async () => {
    const s = setup({ Main_Zone: { power: true } });
    s.client.descriptor = readFixture("desc-rx-v675.xml");
    await s.controller.start();
    expect(s.client.calls.some(c => (c.inner ?? "").includes("Contents_Display"))).toBe(false);
    expect(s.objects).not.toContain("living.sound.contentsDisplay");
  });

  test("the party volume keys where the description declares them, written on System", async () => {
    const s = setup({ Main_Zone: { power: true, party: false } });
    s.client.descriptor = readFixture("desc-rx-a2060.xml");
    await s.controller.start();
    expect((s.defs.get("living.multiroom.partyVolumeUp") as Def | undefined)?.common).toMatchObject({
      type: "boolean",
      role: "button",
    });
    void s.controller.handleWrite("multiroom.partyVolumeDown", true);
    await flush();
    expect(sends(s)).toContainEqual({
      zone: "System",
      inner: "<Party_Mode><Volume><Lvl>Down</Lvl></Volume></Party_Mode>",
    });
    void s.controller.handleWrite("multiroom.partyVolumeUp", true);
    await flush();
    expect(sends(s)).toContainEqual({
      zone: "System",
      inner: "<Party_Mode><Volume><Lvl>Up</Lvl></Volume></Party_Mode>",
    });
  });

  // HTR-4069 desc.xml: `Main_Zone,Config,Name,Zone_B` (P5), read as `Name,Zone_B` from the Config (G3).
  test("the Zone B name rides in the main zone's Config and is written there", async () => {
    const s = setup({ Main_Zone: { power: true } });
    s.client.xmlAnswers["Main_Zone|<Config>GetParam</Config>"] =
      '<YAMAHA_AV rsp="GET" RC="0"><Main_Zone><Config><Name><Zone>Living</Zone><Zone_B>Patio</Zone_B></Name></Config></Main_Zone></YAMAHA_AV>';
    await s.controller.start();
    expect(s.acks).toContainEqual({ id: "living.multiroom.zoneB.zoneName", value: "Patio" });
    s.client.xmlAnswers["Main_Zone|<Config>GetParam</Config>"] =
      '<YAMAHA_AV rsp="GET" RC="0"><Main_Zone><Config><Name><Zone>Living</Zone><Zone_B>Garden</Zone_B></Name></Config></Main_Zone></YAMAHA_AV>';
    s.acks.length = 0;
    void s.controller.handleWrite("multiroom.zoneB.zoneName", "Garden");
    await flush();
    await flush();
    expect(sends(s)).toContainEqual({
      zone: "Main_Zone",
      inner: "<Config><Name><Zone_B>Garden</Zone_B></Name></Config>",
    });
    // Read back from the Config: the Zone B name, not the zone's own.
    expect(s.acks).toEqual([{ id: "living.multiroom.zoneB.zoneName", value: "Garden" }]);
  });

  // RX-V3900 desc.xml: no `Config,Name,Zone`; the zone name is `Rename,Rename_Latin_1` (P6/G3) per zone.
  test("the 2008 generation reads and writes its zone name through Rename", async () => {
    const descriptor = (
      JSON.parse(readFileSync(join(__dirname, "../../../test/fixtures/inventory/rxv3900.json"), "utf8")) as {
        xml: { descriptor: string };
      }
    ).xml.descriptor;
    const s = setup({ Main_Zone: { power: true } });
    s.client.descriptor = descriptor;
    s.client.xmlAnswers["Main_Zone|<Rename><Rename_Latin_1>GetParam</Rename_Latin_1></Rename>"] =
      '<YAMAHA_AV rsp="GET" RC="0"><Main_Zone><Rename><Rename_Latin_1>Den</Rename_Latin_1></Rename></Main_Zone></YAMAHA_AV>';
    await s.controller.start();
    expect(s.acks).toContainEqual({ id: "living.zoneName", value: "Den" });
    void s.controller.handleWrite("zoneName", "Cinema");
    await flush();
    expect(sends(s)).toContainEqual({
      zone: "Main_Zone",
      inner: "<Rename><Rename_Latin_1>Cinema</Rename_Latin_1></Rename>",
    });
  });
});
