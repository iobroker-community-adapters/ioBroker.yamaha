import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CommandGate } from "../lifecycle/command-gate";
import { DISCOVERY_SCHEMA } from "../lifecycle/discovery-schema";
import { ProbeMemory } from "../lifecycle/probe-memory";
import type { ObjectDef } from "../catalog/types";
import { HttpStatusError } from "../util";
import type { XmlClientLike } from "./controller-context";
import { XmlDeviceController } from "./device-controller";
import { nestXml, parseBasicStatus, type XmlDescriptor } from "./protocol";
import { completeDescriptor, readFunction } from "./undeclared-functions";

/*
 * The functions the 2008–2011 receivers have without declaring them. The paths and values are the ones Yamaha's
 * "AV Controller" app sends per model; no capture of these answers exists, so they are built from its declarations.
 */

const fixture = (name: string): string => readFileSync(join(__dirname, "__fixtures__", name), "utf8");
const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/**
 * A level in the receiver's envelope.
 *
 * @param val the digits
 * @param exp the decimal places
 * @param unit the unit
 */
const level = (val: number, exp = 1, unit = "dB"): string => `<Val>${val}</Val><Exp>${exp}</Exp><Unit>${unit}</Unit>`;

/** A receiver that knows exactly the paths it is given; every other one it refuses like the real firmware. */
class Receiver {
  public readonly gets: string[] = [];
  public readonly puts: string[] = [];
  /** Paths (`<element>|<get path>`) that fail transiently. */
  public readonly busy = new Set<string>();

  /**
   * @param model the model it reports
   * @param status per zone element its Basic_Status body
   * @param values per `<element>|<get path>` the full path and value of the answer
   * @param descriptor its desc.xml
   */
  public constructor(
    private readonly model: string,
    private readonly status: Record<string, string>,
    public readonly values: Record<string, [path: string, value: string]>,
    private readonly descriptor = "",
  ) {}

  public client(): XmlClientLike {
    return {
      getStatus: zone =>
        this.status[zone]
          ? Promise.resolve(parseBasicStatus(this.status[zone]))
          : Promise.reject(new HttpStatusError("ctrl", 400)),
      getSystemConfig: () => Promise.resolve({ model: this.model }),
      getDescriptor: () => Promise.resolve(this.descriptor),
      send: (zone, inner) => {
        this.puts.push(`${zone}|${inner}`);
        return Promise.resolve();
      },
      getXml: (zone, inner) => {
        const key = `${zone}|${[...inner.matchAll(/<([^/>]+)>/g)].map(match => match[1]).join(",")}`;
        this.gets.push(key);
        if (this.busy.has(key)) {
          return Promise.reject(new Error("timeout"));
        }
        const answer = this.values[key];
        return answer
          ? Promise.resolve(`<YAMAHA_AV rsp="GET" RC="0"><${zone}>${nestXml(...answer)}</${zone}></YAMAHA_AV>`)
          : Promise.reject(new HttpStatusError("ctrl", 400));
      },
    };
  }
}

/**
 * One controller on a receiver, with everything it built and reported.
 *
 * @param receiver the receiver
 * @param probeMemory what earlier connections learned
 */
async function start(
  receiver: Receiver,
  probeMemory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA }),
): Promise<{
  controller: XmlDeviceController;
  objects: Map<string, ObjectDef>;
  values: Map<string, unknown>;
  keepalive: () => Promise<void>;
}> {
  const objects = new Map<string, ObjectDef>();
  const values = new Map<string, unknown>();
  let tick = (): void => {};
  const controller = new XmlDeviceController("rx", {
    gate: new CommandGate({
      minSpacingMs: 0,
      timers: { schedule: (h, ms) => setTimeout(h, ms), cancel: t => clearTimeout(t as ReturnType<typeof setTimeout>) },
    }),
    probeMemory,
    client: receiver.client(),
    scheduleKeepalive: handler => {
      tick = handler;
      return () => {};
    },
    upsertObject: (id, def) => {
      objects.set(id.replace(/^rx\./, ""), def);
      return Promise.resolve();
    },
    setStateAck: (id, value) => {
      values.set(id.replace(/^rx\./, ""), value);
    },
    log: { debug: () => {}, info: () => {}, warn: () => {} },
    host: "192.0.2.10",
  });
  await controller.start();
  return {
    controller,
    objects,
    values,
    keepalive: async () => {
      tick();
      for (let i = 0; i < 50; i++) {
        await flush();
      }
    },
  };
}

const V3900 = (): Receiver =>
  new Receiver(
    "RX-V3900",
    {
      Main_Zone: fixture("basic-status-rx-v3900.xml"),
      Zone_2: "<Basic_Status><Power_Control><Power>On</Power></Power_Control></Basic_Status>",
    },
    {
      "Main_Zone|Tone,Speaker,Bass": ["Tone,Speaker,Bass,Lvl", level(15)],
      "Main_Zone|Tone,Speaker,Treble": ["Tone,Speaker,Treble,Lvl", level(-20)],
      "Zone_2|Tone,Bass": ["Tone,Bass", level(30)],
      "Main_Zone|Vol,Setting": ["Vol,Setting,Adaptive_DRC", "Auto"],
      "Main_Zone|Surr,_3D_Cinema_DSP": ["Surr,_3D_Cinema_DSP", "Off"],
      "Main_Zone|Pure_Direct,Mode": ["Pure_Direct,Mode", "On"],
      "Main_Zone|HDMI,HDMI_Processing,HDMI_Adjustment_Preset_Sel": [
        "HDMI,HDMI_Processing,HDMI_Adjustment_Preset_Sel",
        "2",
      ],
    },
  );

describe("the 2008 receivers (RX-V3900, RX-Z7)", () => {
  test("every function the receiver answers becomes a datapoint with its value", async () => {
    const { objects, values } = await start(V3900());
    expect(Object.fromEntries([...values].filter(([id]) => /sound\.|hdmi\./.test(id)))).toEqual({
      "sound.straight": false,
      "sound.bass": 1.5,
      "sound.treble": -2,
      "multiroom.zone2.sound.bass": 3,
      "sound.adaptiveDrc": true,
      "sound.cinemaDsp3d": false,
      "sound.pureDirect": true,
      "hdmi.videoPreset": 2,
    });
    expect(objects.get("sound.bass")?.common).toMatchObject({
      role: "level.bass",
      unit: "dB",
      min: -6,
      max: 6,
      step: 0.5,
      write: true,
    });
    expect(objects.get("multiroom.zone2.sound.bass")?.common).toMatchObject({ min: -10, max: 10, step: 1 });
    expect(objects.get("hdmi.videoPreset")?.common).toMatchObject({ role: "level", min: 1, max: 6, step: 1 });
    expect(objects.get("sound.adaptiveDrc")?.common).toMatchObject({ type: "boolean", role: "switch", write: true });
  });

  test("a function the receiver refuses builds nothing and is not asked again", async () => {
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const first = V3900();
    const { objects } = await start(first, memory);
    expect(first.gets).toContain("System|Party_Mode,Mode");
    expect(objects.has("multiroom.party")).toBe(false);
    expect(objects.has("multiroom.zone2.sound.treble")).toBe(false);
    const second = V3900();
    await start(second, memory);
    expect(second.gets).not.toContain("System|Party_Mode,Mode");
  });

  test.each([
    ["a timeout", (r: Receiver) => void r.busy.add("Main_Zone|Pure_Direct,Mode")],
    [
      "an answer without a value",
      (r: Receiver) => void (r.values["Main_Zone|Pure_Direct,Mode"] = ["Pure_Direct,Mode", ""]),
    ],
  ])("%s is no verdict: the next connection asks again", async (_name, spoil) => {
    const memory = new ProbeMemory({ __schema: DISCOVERY_SCHEMA });
    const first = V3900();
    spoil(first);
    expect((await start(first, memory)).objects.has("sound.pureDirect")).toBe(false);
    expect((await start(V3900(), memory)).objects.has("sound.pureDirect")).toBe(true);
  });

  test("writes go out on the path of this generation and are read back", async () => {
    const receiver = V3900();
    const { controller, values } = await start(receiver);
    receiver.values["Main_Zone|Tone,Speaker,Bass"] = ["Tone,Speaker,Bass,Lvl", level(-25)];
    await expect(Promise.resolve(controller.handleWrite("sound.bass", -2.6))).resolves.toBe("sent");
    await flush();
    await flush();
    expect(values.get("sound.bass")).toBe(-2.5);
    await controller.handleWrite("sound.adaptiveDrc", "Auto");
    await controller.handleWrite("sound.pureDirect", false);
    await controller.handleWrite("multiroom.zone2.sound.bass", 4);
    await controller.handleWrite("hdmi.videoPreset", 3);
    expect(receiver.puts).toEqual([
      `Main_Zone|<Tone><Speaker><Bass><Lvl>${level(-25)}</Lvl></Bass></Speaker></Tone>`,
      "Main_Zone|<Vol><Setting><Adaptive_DRC>Auto</Adaptive_DRC></Setting></Vol>",
      "Main_Zone|<Pure_Direct><Mode>Off</Mode></Pure_Direct>",
      `Zone_2|<Tone><Bass>${level(40)}</Bass></Tone>`,
      "Main_Zone|<HDMI><HDMI_Processing><HDMI_Adjustment_Preset_Sel>3</HDMI_Adjustment_Preset_Sel></HDMI_Processing></HDMI>",
    ]);
  });

  test.each([
    ["sound.bass", 40],
    ["sound.bass", ""],
    ["hdmi.videoPreset", 9],
    ["sound.pureDirect", "perhaps"],
  ])("%s refuses %j before it reaches the receiver", async (state, value) => {
    const receiver = V3900();
    const { controller } = await start(receiver);
    await expect(Promise.resolve(controller.handleWrite(state, value))).resolves.toBe("unavailable");
    expect(receiver.puts).toEqual([]);
  });

  test("the first form the receiver answers is its form, a later one does not replace it", async () => {
    const receiver = V3900();
    receiver.values["Main_Zone|Tone,Bass"] = ["Tone,Bass", "4"];
    const { objects, values } = await start(receiver);
    expect(values.get("sound.bass")).toBe(1.5);
    expect(objects.get("sound.bass")?.common).toMatchObject({ min: -6, step: 0.5 });
  });

  test("a poll answered without a value leaves the datapoint as it is", async () => {
    const receiver = V3900();
    const { values, keepalive } = await start(receiver);
    receiver.values["Main_Zone|Pure_Direct,Mode"] = ["Pure_Direct,Mode", ""];
    await keepalive();
    expect(values.get("sound.pureDirect")).toBe(true);
  });

  test("a change at the receiver shows with the next poll", async () => {
    const receiver = V3900();
    const { values, keepalive } = await start(receiver);
    receiver.values["Main_Zone|Pure_Direct,Mode"] = ["Pure_Direct,Mode", "Off"];
    await keepalive();
    expect(values.get("sound.pureDirect")).toBe(false);
  });
});

describe("the 2009 receivers (RX-V2065, HTR-6295)", () => {
  const V2065 = (): Receiver =>
    new Receiver(
      "RX-V2065",
      { Main_Zone: fixture("basic-status-rx-v2065.xml") },
      { "Main_Zone|Tone,Bass": ["Tone,Bass", "-4"] },
    );

  test("the program is read and written as the text of Pgm_Sel, and STRAIGHT is one of the programs", async () => {
    const receiver = V2065();
    const { controller, objects, values } = await start(receiver);
    expect(values.get("soundProgram")).toBe("Standard");
    expect(objects.has("sound.straight")).toBe(false);
    expect(Object.keys(objects.get("soundProgram")?.common.states ?? {})).toEqual(
      expect.arrayContaining(["The Roxy Theater", "STRAIGHT"]),
    );
    await controller.handleWrite("soundProgram", "Sci-Fi");
    expect(receiver.puts).toEqual(["Main_Zone|<Surr><Pgm_Sel>Sci-Fi</Pgm_Sel></Surr>"]);
  });

  test("bass is a bare number in steps of two decibels", async () => {
    const receiver = V2065();
    const { controller, objects, values } = await start(receiver);
    expect(values.get("sound.bass")).toBe(-4);
    expect(objects.get("sound.bass")?.common).toMatchObject({ unit: "dB", min: -10, max: 10, step: 2 });
    expect(objects.has("sound.treble")).toBe(false);
    await controller.handleWrite("sound.bass", 6);
    expect(receiver.puts).toEqual(["Main_Zone|<Tone><Bass>6</Bass></Tone>"]);
  });
});

describe("the 2010 receivers (RX-V1067)", () => {
  const STATUS =
    "<Basic_Status><Power_Control><Power>On</Power><Sleep>Off</Sleep></Power_Control><Volume><Lvl><Val>-300</Val>" +
    "<Exp>1</Exp><Unit>dB</Unit></Lvl><Mute>Off</Mute></Volume><Surround><Program_Sel><Current><Straight>Off</Straight>" +
    "<Enhancer>On</Enhancer><Sound_Program>Standard</Sound_Program></Current></Program_Sel></Surround></Basic_Status>";
  const receiverOf = (model: string, status = STATUS): Receiver =>
    new Receiver(
      model,
      { Main_Zone: status },
      {
        "Main_Zone|Sound_Video,Tone,Bass": ["Sound_Video,Tone,Bass", level(10)],
        "Main_Zone|Surround,Dialogue_Lift": ["Surround,Dialogue_Lift", level(2, 0, "")],
        "System|Party_Mode,Mode": ["Party_Mode,Mode", "Off"],
      },
      fixture("desc-rx-v473.xml"),
    );

  test("its functions are read and written", async () => {
    const receiver = receiverOf("RX-V1067");
    const { controller, values } = await start(receiver);
    expect(values.get("sound.bass")).toBe(1);
    expect(values.get("sound.dialogueLift")).toBe(2);
    expect(values.get("multiroom.party")).toBe(false);
    await controller.handleWrite("sound.dialogueLift", 4);
    await controller.handleWrite("multiroom.party", true);
    expect(receiver.puts).toEqual([
      `Main_Zone|<Surround><Dialogue_Lift>${level(4, 0, "")}</Dialogue_Lift></Surround>`,
      "System|<Party_Mode><Mode>On</Mode></Party_Mode>",
    ]);
  });

  test("what Basic_Status reports needs no request of its own", async () => {
    const tone = `<Sound_Video><Tone><Bass>${level(-30)}</Bass><Treble>${level(0)}</Treble></Tone></Sound_Video>`;
    const receiver = receiverOf("RX-V1067", STATUS.replace("</Basic_Status>", `${tone}</Basic_Status>`));
    const { objects, values } = await start(receiver);
    expect(values.get("sound.bass")).toBe(-3);
    expect(objects.get("sound.bass")?.common.write).toBe(true);
    expect(receiver.gets).not.toContain("Main_Zone|Sound_Video,Tone,Bass");
  });

  test("a model of the lower class is not asked for what it lacks", async () => {
    const receiver = receiverOf("RX-V867");
    const { objects } = await start(receiver);
    expect(objects.has("sound.bass")).toBe(true);
    expect(receiver.gets).not.toContain("Main_Zone|Surround,Dialogue_Lift");
    expect(objects.has("sound.dialogueLift")).toBe(false);
  });

  test("a later model is asked nothing", async () => {
    const receiver = receiverOf("RX-V473");
    await start(receiver);
    expect(receiver.gets).not.toContain("Main_Zone|Sound_Video,Tone,Bass");
    expect(receiver.gets).not.toContain("System|Party_Mode,Mode");
  });
});

describe("completeDescriptor", () => {
  const bare = (puts: XmlDescriptor["puts"] = {}): XmlDescriptor =>
    ({ programs: [], sleep: [], puts }) as unknown as XmlDescriptor;

  test("a model without a supplement keeps its own description", () => {
    const descriptor = bare();
    expect(completeDescriptor("RX-A2070", descriptor)).toBe(descriptor);
    expect(completeDescriptor(undefined, descriptor)).toBe(descriptor);
  });

  test("the program list is filled in only where the receiver lists none", () => {
    expect(completeDescriptor("RX-V3900", bare()).programs).toHaveLength(24);
    expect(completeDescriptor("RX-V2065", bare()).programs).toHaveLength(19);
    expect(completeDescriptor("RX-V867", bare()).programs).toHaveLength(19);
    expect(completeDescriptor("RX-V3067", bare()).programs).toHaveLength(25);
    expect(completeDescriptor("RX-V3900", { ...bare(), programs: ["Own"] }).programs).toEqual(["Own"]);
  });

  // The app's own model table (`r1/s.java`): the HTR twins belong to the middle and the upper class.
  test.each([
    ["RX-V867", false, false],
    ["RX-V1067", true, false],
    ["RX-A1000", true, false],
    ["HTR-8063", true, false],
    ["RX-V2067", true, true],
    ["RX-V3067", true, true],
    ["RX-A2000", true, true],
    ["RX-A3000", true, true],
    ["HTR-9063", true, true],
  ])("%s has the functions of its class (dialogue lift %s, video preset %s)", (model, lift, preset) => {
    const own = { "Power_Control,Power": { words: ["On", "Standby"] } };
    const puts = completeDescriptor(model, bare({ Main_Zone: own, Zone_2: own, Zone_3: own })).puts!;
    const main = puts.Main_Zone;
    // The side zones' tone goes with the class as well: the middle one has it in zone 2 alone.
    for (const band of ["Bass", "Treble"]) {
      expect(`Sound_Video,Tone,${band}` in puts.Zone_2).toBe(lift);
      expect(`Sound_Video,Tone,${band}` in puts.Zone_3).toBe(preset);
    }
    expect("Surround,Dialogue_Lift" in main).toBe(lift);
    expect("Sound_Video,HDMI,Processing,Preset_Sel,Current" in main).toBe(preset);
  });

  test("sleep and enhancer of 2010/2011 get their write commands beside the declared ones", () => {
    const own = { words: ["Off", "60 min"] };
    const { puts, sleep } = completeDescriptor("RX-V771", bare({ Main_Zone: { "Power_Control,Sleep": own } }));
    expect(puts?.Main_Zone["Power_Control,Sleep"]).toBe(own);
    expect(puts?.Main_Zone["Surround,Program_Sel,Current,Enhancer"]).toEqual({ words: ["On", "Off"] });
    expect(puts?.System["Party_Mode,Mode"]).toEqual({ words: ["On", "Off"] });
    expect(sleep).toEqual(["Off", "30 min", "60 min", "90 min", "120 min"]);
  });

  test("a receiver without any command list gets none: there everything is writable already", () => {
    expect(completeDescriptor("RX-V771", bare()).puts).toEqual({});
  });
});

test("readFunction follows the whole path: treble is not read from the level of bass", () => {
  const body = `<Tone><Speaker><Bass><Lvl>${level(15)}</Lvl></Bass><Treble><Lvl>${level(-20)}</Lvl></Treble></Speaker></Tone>`;
  const codec = { kind: "level", range: { min: -6, max: 6, step: 0.5 }, exp: 1, unit: "dB" } as const;
  expect(readFunction({ put: "Tone,Speaker,Treble,Lvl", codec }, body)).toBe(-2);
  expect(readFunction({ put: "Tone,Speaker,Middle,Lvl", codec }, body)).toBeUndefined();
});
