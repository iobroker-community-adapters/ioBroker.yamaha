import { keyedCommon, zoneRole, type ObjectDef } from "../catalog/types";
import { coerceBool, snapToGrid, writableNumber } from "../catalog/value-coerce";
import { splitZone } from "../catalog/zones";
import { errText } from "../err-text";
import type { CommandPriority } from "../lifecycle/command-gate";
import { xmlFunctionKey } from "../lifecycle/memory-keys";
import type { WriteOutcome } from "../lifecycle/multi-transport-handle";
import { XML_AMP_CATALOG } from "./catalog";
import type { XmlControllerContext, XmlWriteRoute } from "./controller-context";
import { definiteXmlBody, nestXml, type XmlDeclaredPut, type XmlDescriptor, type XmlRange } from "./protocol";
import type { XmlZone } from "./zones";

/*
 * What the receivers of 2008 to 2011 can do without saying so. Their desc.xml and their Basic_Status leave functions
 * out that Yamaha's own "AV Controller" app serves all the same: it carries a supplement per model
 * (`local_yud1ga/1gb/2g/3ga/3gb/3gc/4g.xml`, app analysis 2026-12-23), each function with a GET of its own. Everything
 * here comes from those files. A datapoint is built only where the receiver answers that GET (Y-23).
 */

/** How a function carries its value inside the last element of its path. */
type Codec =
  /** The word that means on; `Off` is off. */
  | { kind: "switch"; on: "On" | "Auto" }
  /** The `Val`/`Exp`/`Unit` envelope. */
  | { kind: "level"; range: XmlRange; exp: 0 | 1; unit: string }
  /** A bare whole number. */
  | { kind: "number"; range: XmlRange };

/** One function in the form one generation takes it. */
interface UndeclaredFunction {
  /** The unified state id, relative to the zone. */
  state: string;
  /** The zones that have it. */
  zones: readonly string[];
  /** The element it is addressed on where that is not the zone. */
  element?: "System";
  /** The path its GET asks. */
  get: string;
  /** The path it is written on; its last element holds the value, in the answer too. */
  put: string;
  /** How the value is carried. */
  codec: Codec;
}

const MAIN = ["main"] as const;
const SIDE_ZONES = ["zone2", "zone3"] as const;

/**
 * A tone or lift range.
 *
 * @param limit the end on both sides
 * @param step the step
 * @returns the range
 */
const around = (limit: number, step: number): XmlRange => ({ min: -limit, max: limit, step });

const dB = (range: XmlRange): Codec => ({ kind: "level", range, exp: 1, unit: "dB" });
const ON: Codec = { kind: "switch", on: "On" };
const AUTO: Codec = { kind: "switch", on: "Auto" };
const PRESET: Codec = { kind: "number", range: { min: 1, max: 6, step: 1 } };

/**
 * A function whose GET and PUT share the path.
 *
 * @param state the unified state id
 * @param zones the zones that have it
 * @param path the path
 * @param codec how the value is carried
 * @returns the function
 */
const at = (state: string, zones: readonly string[], path: string, codec: Codec): UndeclaredFunction => ({
  state,
  zones,
  get: path,
  put: path,
  codec,
});

const PARTY: UndeclaredFunction = { ...at("multiroom.party", MAIN, "Party_Mode,Mode", ON), element: "System" };

/**
 * 2008 (RX-V3900, DSP-AX3900, RX-Z7, DSP-Z7) and 2009 (RX-V2065, HTR-6295) — the receivers that answer in the old
 * spelling. Two functions with one id are two forms of it: the first the receiver answers is its form.
 */
const LEGACY: readonly UndeclaredFunction[] = [
  ...(["Bass", "Treble"] as const).flatMap(band => {
    const state = `sound.${band.toLowerCase()}`;
    return [
      { ...at(state, MAIN, `Tone,Speaker,${band}`, dB(around(6, 0.5))), put: `Tone,Speaker,${band},Lvl` },
      at(state, MAIN, `Tone,${band}`, { kind: "number", range: around(10, 2) }), // 2009: whole decibels
      at(state, SIDE_ZONES, `Tone,${band}`, dB(around(10, 1))),
    ];
  }),
  at("sound.pureDirect", MAIN, "Pure_Direct,Mode", ON),
  { ...at("sound.adaptiveDrc", MAIN, "Vol,Setting", AUTO), put: "Vol,Setting,Adaptive_DRC" },
  at("sound.cinemaDsp3d", MAIN, "Surr,_3D_Cinema_DSP", AUTO),
  at("hdmi.videoPreset", MAIN, "HDMI,HDMI_Processing,HDMI_Adjustment_Preset_Sel", PRESET),
  PARTY,
];

/** 2010, the functions every model of the year has (`3ga`: RX-V867). */
const Y2010_BASE: readonly UndeclaredFunction[] = [
  at("sound.bass", MAIN, "Sound_Video,Tone,Bass", dB(around(6, 0.5))),
  at("sound.treble", MAIN, "Sound_Video,Tone,Treble", dB(around(6, 0.5))),
  at("sound.adaptiveDrc", MAIN, "Sound_Video,Adaptive_DRC", AUTO),
  at("sound.pureDirect", MAIN, "Sound_Video,Pure_Direct,Mode", ON),
  PARTY,
];

/** 2010, the middle class (`3gb`: RX-V1067, RX-A1000, HTR-8063) — its only side zone with a tone control is zone 2. */
const Y2010_MIDDLE: readonly UndeclaredFunction[] = [
  ...Y2010_BASE,
  at("sound.cinemaDsp3d", MAIN, "Surround,_3D_Cinema_DSP", AUTO),
  at("sound.dialogueLift", MAIN, "Surround,Dialogue_Lift", {
    kind: "level",
    range: { min: 0, max: 5, step: 1 },
    exp: 0,
    unit: "",
  }),
  at("sound.bass", ["zone2"], "Sound_Video,Tone,Bass", dB(around(10, 2))),
  at("sound.treble", ["zone2"], "Sound_Video,Tone,Treble", dB(around(10, 2))),
];

/** 2010, the upper class (`3gc`: RX-V2067, RX-V3067, RX-A2000, RX-A3000, HTR-9063) — zone 3 has a tone control too. */
const Y2010_TOP: readonly UndeclaredFunction[] = [
  ...Y2010_MIDDLE,
  at("sound.bass", ["zone3"], "Sound_Video,Tone,Bass", dB(around(10, 2))),
  at("sound.treble", ["zone3"], "Sound_Video,Tone,Treble", dB(around(10, 2))),
  at("hdmi.videoPreset", MAIN, "Sound_Video,HDMI,Processing,Preset_Sel,Current", PRESET),
];

const PROGRAMS_2010 = [
  "Hall in Munich",
  "Hall in Vienna",
  "Chamber",
  "Cellar Club",
  "The Roxy Theatre",
  "The Bottom Line",
  "Sports",
  "Action Game",
  "Roleplaying Game",
  "Music Video",
  "Standard",
  "Spectacle",
  "Sci-Fi",
  "Adventure",
  "Drama",
  "Mono Movie",
  "2ch Stereo",
  "7ch Stereo",
  "Surround Decoder",
] as const;

const PROGRAMS_2010_TOP = [
  "Hall in Munich",
  "Hall in Vienna",
  "Hall in Amsterdam",
  "Church in Freiburg",
  "Church in Royaumont",
  "Village Vanguard",
  "Warehouse Loft",
  "Chamber",
  "Cellar Club",
  "The Roxy Theatre",
  "The Bottom Line",
  "Sports",
  "Action Game",
  "Roleplaying Game",
  "Music Video",
  "Recital/Opera",
  "Standard",
  "Spectacle",
  "Sci-Fi",
  "Adventure",
  "Drama",
  "Mono Movie",
  "2ch Stereo",
  "7ch Stereo",
  "Surround Decoder",
] as const;

const PROGRAMS_2008 = [
  "Hall in Munich",
  "Hall in Vienna",
  "Hall in Amsterdam",
  "Church in Freiburg",
  "Chamber",
  "Village Vanguard",
  "Warehouse Loft",
  "Cellar Club",
  "The Roxy Theatre",
  "The Bottom Line",
  "Sports",
  "Action Game",
  "Roleplaying Game",
  "Music Video",
  "Recital/Opera",
  "Standard",
  "Spectacle",
  "Sci-Fi",
  "Adventure",
  "Drama",
  "Mono Movie",
  "2ch Stereo",
  "7ch Stereo",
  "Surround Decode",
] as const;

// "Theater" is this year's wire word; STRAIGHT is one of its programs, not a switch.
const PROGRAMS_2009 = [
  "Hall in Munich",
  "Hall in Vienna",
  "Chamber",
  "Cellar Club",
  "The Roxy Theater",
  "The Bottom Line",
  "Music Video",
  "Sports",
  "Action Game",
  "Roleplaying Game",
  "Standard",
  "Spectacle",
  "Sci-Fi",
  "Adventure",
  "Drama",
  "Mono Movie",
  "2ch Stereo",
  "7ch Stereo",
  "STRAIGHT",
] as const;

/** What the app knows about one group of models. */
interface Supplement {
  /** The models, as they name themselves. */
  models: readonly string[];
  /** The sound programs the receiver takes, where its description lists none. */
  programs?: readonly string[];
  /** The functions with a GET of their own. */
  functions?: readonly UndeclaredFunction[];
  /** Whether sleep timer and enhancer — reported in Basic_Status — are written on the paths of the later generation. */
  sleepAndEnhancer?: boolean;
}

const SUPPLEMENTS: readonly Supplement[] = [
  { models: ["RX-V3900", "DSP-AX3900", "RX-Z7", "DSP-Z7"], programs: PROGRAMS_2008 },
  { models: ["RX-V2065", "HTR-6295"], programs: PROGRAMS_2009 },
  { models: ["RX-V867"], programs: PROGRAMS_2010, functions: Y2010_BASE, sleepAndEnhancer: true },
  {
    models: ["RX-V1067", "RX-A1000", "HTR-8063"],
    programs: PROGRAMS_2010,
    functions: Y2010_MIDDLE,
    sleepAndEnhancer: true,
  },
  {
    models: ["RX-V2067", "RX-V3067", "RX-A2000", "RX-A3000", "HTR-9063"],
    programs: PROGRAMS_2010_TOP,
    functions: Y2010_TOP,
    sleepAndEnhancer: true,
  },
  {
    models: [
      "RX-V671",
      "RX-V771",
      "RX-V871",
      "RX-V1071",
      "RX-V2071",
      "RX-V3071",
      "RX-A710",
      "RX-A810",
      "RX-A1010",
      "RX-A2010",
      "RX-A3010",
      "HTR-8064",
      "HTR-6064",
    ],
    functions: [PARTY],
    sleepAndEnhancer: true,
  },
];

const SLEEP_STEPS = ["Off", "30 min", "60 min", "90 min", "120 min"];

/**
 * The supplement of a model.
 *
 * @param model the model the receiver reports
 * @returns its supplement, undefined for a model the app has none for
 */
function supplementOf(model: string | undefined): Supplement | undefined {
  return SUPPLEMENTS.find(candidate => model !== undefined && candidate.models.includes(model));
}

/**
 * The device description with what the app knows beyond it: the program list where the receiver lists none, and the
 * write commands of the 2010/2011 receivers — without them a state their Basic_Status reports was built read-only,
 * because the command list decides (D11). What the description itself declares always stays.
 *
 * @param model the model the receiver reports
 * @param descriptor its parsed description
 * @returns the completed description, the same object where nothing is missing
 */
export function completeDescriptor(model: string | undefined, descriptor: XmlDescriptor): XmlDescriptor {
  const supplement = supplementOf(model);
  if (!supplement) {
    return descriptor;
  }
  const completed: XmlDescriptor = { ...descriptor };
  if (descriptor.programs.length === 0 && supplement.programs) {
    completed.programs = [...supplement.programs];
  }
  const declared = descriptor.puts ?? {};
  if (!supplement.sleepAndEnhancer || Object.keys(declared).length === 0) {
    return completed; // no command list: every state is writable by the catalog rule already
  }
  const puts: Record<string, Record<string, XmlDeclaredPut>> = Object.fromEntries(
    Object.entries(declared).map(([element, paths]) => [element, { ...paths }]),
  );
  const add = (element: string, path: string, put: XmlDeclaredPut): void => {
    (puts[element] ??= {})[path] ??= put;
  };
  add("Main_Zone", "Power_Control,Sleep", { words: SLEEP_STEPS });
  add("Main_Zone", "Surround,Program_Sel,Current,Enhancer", { words: ["On", "Off"] });
  if (descriptor.sleep.length === 0) {
    completed.sleep = SLEEP_STEPS;
  }
  for (const { element, zones, put, codec } of supplement.functions ?? []) {
    for (const zone of element
      ? [element]
      : zones.map(key => (key === "main" ? "Main_Zone" : key.replace("zone", "Zone_")))) {
      add(zone, put, codec.kind === "switch" ? { words: [codec.on, "Off"] } : { range: codec.range });
    }
  }
  completed.puts = puts;
  return completed;
}

/**
 * The value an answer carries for a function.
 *
 * @param fn the function
 * @param body the response body
 * @returns the value, undefined when the answer carries none in this form
 */
export function readFunction(
  fn: Pick<UndeclaredFunction, "put" | "codec">,
  body: string,
): boolean | number | undefined {
  // Along the whole path: one answer may carry bass and treble, each with a `Lvl` of its own.
  const inner = fn.put
    .split(",")
    .reduce<string | undefined>(
      (outer, element) =>
        outer === undefined ? undefined : new RegExp(`<${element}>\\s*([\\s\\S]*?)\\s*</${element}>`).exec(outer)?.[1],
      body,
    );
  if (inner === undefined) {
    return undefined;
  }
  const { codec } = fn;
  if (codec.kind === "switch") {
    return inner === codec.on ? true : inner === "Off" ? false : undefined;
  }
  const digits = (codec.kind === "level" ? /^<Val>(-?\d+)<\/Val>/ : /^(-?\d+)$/).exec(inner)?.[1];
  return digits === undefined ? undefined : Number(digits) / (codec.kind === "level" ? 10 ** codec.exp : 1);
}

/**
 * The wire form of a written value.
 *
 * @param codec how the function carries its value
 * @param value the written value
 * @returns the body of the function's last element, undefined when the value is none it takes
 */
function encode(codec: Codec, value: unknown): string | undefined {
  if (codec.kind === "switch") {
    const on = coerceBool(value);
    return on === undefined ? undefined : on ? codec.on : "Off";
  }
  const number = writableNumber(value);
  const level = number === undefined ? undefined : snapToGrid(number, codec.range);
  if (level === undefined || codec.kind === "number") {
    return level === undefined ? undefined : String(level);
  }
  return `<Val>${Math.round(level * 10 ** codec.exp)}</Val><Exp>${codec.exp}</Exp><Unit>${codec.unit}</Unit>`;
}

/** The one datapoint the XML catalog does not carry, in the form MusicCast gives it. */
const VIDEO_PRESET: (typeof XML_AMP_CATALOG)[number]["common"] = {
  nameKey: "hdmiVideoPreset",
  descKey: "descHdmiVideoPreset",
  type: "number",
  role: "level",
  read: true,
  write: true,
};

/**
 * The object of a function: the form the catalog gives the same datapoint on the later generations, with this
 * receiver's range.
 *
 * @param fn the function
 * @param stateId the state id relative to the device
 * @returns the object definition
 */
function objectOf(fn: UndeclaredFunction, stateId: string): ObjectDef {
  const known = XML_AMP_CATALOG.find(entry => entry.state === fn.state)?.common;
  const common = keyedCommon(known ?? VIDEO_PRESET);
  return {
    id: stateId,
    type: "state",
    common: {
      ...common,
      role: zoneRole(common.role, stateId),
      write: true,
      ...(fn.codec.kind === "switch" ? {} : fn.codec.range),
    },
  };
}

/** A function this receiver answered, under the id it has here. */
interface ProvenFunction {
  fn: UndeclaredFunction;
  /** The element it is addressed on. */
  element: string;
}

/** The functions of the 2008–2011 receivers that neither desc.xml nor Basic_Status names. */
export class XmlUndeclaredFunctions implements XmlWriteRoute {
  private readonly proven = new Map<string, ProvenFunction>();

  /**
   * @param ctx the controller's shared context
   */
  public constructor(private readonly ctx: XmlControllerContext) {}

  /**
   * Ask the receiver for every function its generation may have and build the ones it answers.
   *
   * @param model the model the receiver reports
   * @param zones the device's zones
   */
  public async setup(model: string | undefined, zones: readonly XmlZone[]): Promise<void> {
    const ctx = this.ctx;
    const candidates = ctx.dialect() === "legacy" ? LEGACY : (supplementOf(model)?.functions ?? []);
    for (const fn of candidates) {
      for (const zone of zones.filter(candidate => fn.zones.includes(candidate.key))) {
        const stateId = `${zone.prefix}${fn.state}`;
        // A state Basic_Status reports and the catalog writes needs no reading of its own; the first form that
        // answered is the receiver's.
        if (this.proven.has(stateId) || ctx.isWritable(stateId)) {
          continue;
        }
        const element = fn.element ?? zone.element;
        if (!(await this.answers(fn, element))) {
          continue;
        }
        await ctx.ensureChannels(stateId);
        await ctx.deps.upsertObject(`${ctx.deviceId}.${stateId}`, objectOf(fn, stateId));
        ctx.markWritable(stateId);
        this.proven.set(stateId, { fn, element });
      }
    }
    await this.refresh();
  }

  /** Read every function this receiver has (the keepalive). */
  public async refresh(): Promise<void> {
    for (const stateId of this.proven.keys()) {
      await this.read(stateId);
    }
  }

  /**
   * Whether this part built the state.
   *
   * @param stateId the state id relative to the device
   * @returns true when it did
   */
  public serves(stateId: string): boolean {
    return this.proven.has(stateId);
  }

  /**
   * Write a function on its own path and read it back.
   *
   * @param stateId the state id relative to the device
   * @param value the written value
   * @returns what became of the write
   */
  public write(stateId: string, value: unknown): Promise<WriteOutcome> | WriteOutcome {
    const { fn, element } = this.proven.get(stateId)!;
    const body = encode(fn.codec, value);
    if (body === undefined) {
      return this.ctx.dropWrite(stateId, value, "it is no value this datapoint takes");
    }
    return this.ctx.applyCommand({ zone: element, inner: nestXml(fn.put, body) }, () => this.read(stateId, "user"));
  }

  /**
   * Whether the receiver has a function in this form — remembered, once it said so definitely. An answer without a
   * readable value (a receiver in standby) is no verdict and is asked again on the next connect.
   *
   * @param fn the function
   * @param element the element to ask
   * @returns true when it answered with a value
   */
  private async answers(fn: UndeclaredFunction, element: string): Promise<boolean> {
    const ctx = this.ctx;
    const what = `${element} ${fn.get}`;
    try {
      return await ctx.deps.probeMemory.once(xmlFunctionKey(element, fn.put), async () => {
        const body = await definiteXmlBody(() => ctx.deps.client.getXml(element, nestXml(fn.get, "GetParam")), what);
        if (body !== "" && readFunction(fn, body) === undefined) {
          throw new Error("the answer carries no value in this form");
        }
        return body !== "";
      });
    } catch (e) {
      ctx.deps.log.debug(`${ctx.deviceId}: ${what} probe failed, asking again on the next connect (${errText(e)})`);
      return false;
    }
  }

  /**
   * Read one function and write its value.
   *
   * @param stateId the state id relative to the device
   * @param priority the gate priority — `user` for the read-back of a user's write
   */
  private async read(stateId: string, priority: CommandPriority = "background"): Promise<void> {
    const ctx = this.ctx;
    const { fn, element } = this.proven.get(stateId)!;
    try {
      const value = readFunction(fn, await ctx.deps.client.getXml(element, nestXml(fn.get, "GetParam"), priority));
      if (value !== undefined) {
        ctx.emit(stateId, value);
      }
    } catch (e) {
      ctx.deps.log.debug(`${ctx.deviceId}: ${element} ${splitZone(stateId).name} failed: ${errText(e)}`);
    }
  }
}
