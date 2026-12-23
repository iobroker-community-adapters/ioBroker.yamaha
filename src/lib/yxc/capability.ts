import { YXC_AMP_CATALOG } from "./catalog";
import { YXC_REMOTE_LISTS } from "./remote";

/** One zone from a YXC getFeatures response. */
export interface YxcZone {
  /** Zone id (`main`, `zone2`, …). */
  id: string;
  /** Functions the zone supports (power, volume, mute, …). */
  funcs: string[];
  /** Inputs the zone offers. */
  inputs: string[];
  /**
   * EVERY range the zone declares in `range_step`, keyed by its id (`tone_control`,
   * `subwoofer_volume`, `dialogue_level`, `equalizer`, …). Only `volume` used to be read;
   * the rest was parsed and thrown away, so bass, treble, the subwoofer trim, the dialogue
   * controls, the balance and the equalizer bands reached the user as numbers with no
   * min/max/step — no slider in a visualisation, no bound in the admin, and an out-of-range
   * write went to the device unchecked (audit 2026-09-06, measured over 25 device captures:
   * 10 of 11 declared ranges were dropped).
   */
  ranges?: Record<string, { min: number; max: number; step: number }>;
  /**
   * The zone's per-device value lists from getFeatures (`sound_program_list`,
   * `surr_decoder_type_list`, …), keyed by the unified state id they belong to. They
   * become dropdowns on the states — the device itself says which values it accepts.
   */
  valueLists?: Record<string, string[]>;
  /** How many scenes the zone offers (`scene_num`, with `scene` in func_list). */
  sceneNum?: number;
  /**
   * The zone is Zone B, not a Zone 2 (`zone_b`, YXC Basic Rev 1.10 §4.2: "Zone B is treated as Zone2 in
   * YXC") — its states belong under `multiroom.zoneB`, where YNCA puts the same zone (audit 2026-09-29, C29).
   */
  zoneB?: boolean;
}

/** The tuner block of a YXC getFeatures response, as far as the adapter uses it. */
export interface YxcTunerFeatures {
  /** The bands the tuner offers (`am`, `fm`, `dab` from func_list). */
  bands: string[];
  /**
   * Every function the tuner declares (`func_list`: the bands plus `rds`, `dab_initial_scan`,
   * `dab_tune_aid`, …) — what the RDS and DAB-scan datapoints need as proof (audit 2026-09-29, C42).
   */
  funcs: string[];
  /** Whether presets are one shared list (`common`) or one per band (`separate`). */
  presetType: "common" | "separate";
  /** How many preset slots the device has. */
  presetNum?: number;
  /** The frequency range the device declares per band (`range_step` ids `fm`/`am`/`dab`), when any. */
  ranges?: Record<string, { min: number; max: number; step: number }>;
}

/** The clock/alarm block of a YXC getFeatures response, as far as the adapter uses it. */
export interface YxcClockFeatures {
  /**
   * The functions the clock block declares (`func_list`: `date_and_time`, `alarm`, `snooze`, `format`) —
   * WX-021/WX-051 declare no `format` but `snooze` (audit 2026-09-29, C35/C42).
   */
  funcs: string[];
  /** The alarm modes the device offers (`oneday`, `weekly`). */
  alarmModes: string[];
  /** The alarm volume range, if reported. */
  alarmVolumeRange?: { min: number; max: number; step: number };
}

/** A MusicCast device's capabilities from getFeatures. */
export interface YxcCapabilities {
  /** The device's zones. */
  zones: YxcZone[];
  /** Media-player sources the device offers (netusb, tuner, cd). */
  media: string[];
  /** The netusb block's declared functions (`mc_playlist`, `play_queue`, …). */
  netusbFuncs?: string[];
  /** How many favourites / recently-played slots the netusb block declares (`preset.num`, `recent_info.num`). */
  netusbSlots?: { presets?: number; recent?: number };
  /** Whether the device reports a MusicCast-Link distribution block (getFeatures `distribution`). */
  hasDistribution?: boolean;
  /**
   * The Link compatibility the distribution block declares (YXC Advanced §9.1.1): this device's
   * `version`, and — as a master — the client major versions it takes (`compatible_client`).
   */
  distribution?: { version?: number; compatibleClients?: number[] };
  /** The tuner features (bands, preset mode), when the device has a tuner. */
  tuner?: YxcTunerFeatures;
  /** The clock/alarm features, when the device has the clock block. */
  clock?: YxcClockFeatures;
  /**
   * The ranges the SYSTEM block declares (`dimmer`, …) — the device-wide counterpart of a
   * zone's {@link YxcZone.ranges}, for the states that belong to the device, not to a zone.
   */
  systemRanges?: Record<string, { min: number; max: number; step: number }>;
  /**
   * The device's `api_version` (getDeviceInfo — not part of getFeatures; the controller adds it before
   * the objects are built). Unknown = nothing is withheld on its account.
   */
  apiVersion?: number;
  /**
   * The names the user gave the inputs and sound programs in the MusicCast app (getNameText — added
   * by the controller before the objects are built; audit 2026-09-24, C24).
   */
  names?: { inputs: Record<string, string>; soundPrograms: Record<string, string> };
  /** The functions the SYSTEM block declares (`party_mode`, `dimmer`, …) — getFeatures `system.func_list`. */
  systemFuncs?: string[];
  /** The value lists the SYSTEM block declares (`hdmi_standby_through_list`), keyed by their id. */
  systemLists?: Record<string, string[]>;
  /**
   * Which player each input feeds — `system.input_list[].play_info_type` (YXC Basic §4.2: `none`, `tuner`, `netusb`,
   * `cd`), by input id. It decides which zone gets a "now playing" block (review 2026-10-05, A48). Absent in a memory
   * from an earlier release, and on a device that does not declare it.
   */
  playInfoTypes?: Record<string, string>;
  /** The counts the SYSTEM block declares (`speaker_pattern_num`, `video_preset_num`), keyed by their id. */
  systemCounts?: Record<string, number>;
}

/**
 * The slot counts the netusb block declares — `preset.num` and `recent_info.num` (YXC Basic §4.2;
 * every capture reports 40). They are the upper bound of the two recall-by-number datapoints.
 *
 * @param netusb the netusb block of getFeatures (untrusted)
 * @returns the counts that are positive integers
 */
function netusbSlotsOf(netusb: Record<string, unknown>): { presets?: number; recent?: number } {
  const count = (block: unknown): number | undefined => {
    const num = typeof block === "object" && block !== null ? (block as { num?: unknown }).num : undefined;
    return typeof num === "number" && Number.isInteger(num) && num > 0 ? num : undefined;
  };
  const presets = count(netusb.preset);
  const recent = count(netusb.recent_info);
  return { ...(presets !== undefined ? { presets } : {}), ...(recent !== undefined ? { recent } : {}) };
}

/**
 * The Link compatibility a getFeatures `distribution` block declares (YXC Advanced §9.1.1).
 *
 * @param block the distribution block (untrusted)
 * @returns its version and compatible client majors, where declared
 */
function distributionOf(block: Record<string, unknown>): { version?: number; compatibleClients?: number[] } {
  const clients = Array.isArray(block.compatible_client)
    ? block.compatible_client.filter((v): v is number => typeof v === "number")
    : undefined;
  return {
    ...(typeof block.version === "number" ? { version: block.version } : {}),
    ...(clients ? { compatibleClients: clients } : {}),
  };
}

// Only true media-player sources — subsystems that report play info and
// transport. The `clock` block (alarm/timer) and `distribution` (MusicCast Link) are
// getFeatures top-level keys too, but they are not players and get no media tree.
const MEDIA_BLOCKS = ["netusb", "tuner", "cd"];

/**
 * Keep only the string entries of an unknown array.
 *
 * @param value the value to filter
 * @returns the string entries, or an empty array
 */
function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/**
 * Every range a getFeatures `range_step` array declares, keyed by its id.
 *
 * @param rangeStep the `range_step` array
 * @returns the declared ranges (empty when the array is missing or malformed)
 */
function parseRanges(rangeStep: unknown): Record<string, { min: number; max: number; step: number }> {
  const out: Record<string, { min: number; max: number; step: number }> = {};
  if (!Array.isArray(rangeStep)) {
    return out;
  }
  for (const entry of rangeStep) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const range = entry as Record<string, unknown>;
    if (
      typeof range.id === "string" &&
      typeof range.min === "number" &&
      typeof range.max === "number" &&
      typeof range.step === "number"
    ) {
      out[range.id] = { min: range.min, max: range.max, step: range.step };
    }
  }
  return out;
}

/**
 * The getFeatures zone list fields that carry a zone's allowed values, mapped to the unified state id whose
 * dropdown they feed (capture-verified field names) — read from the catalog entries and the remote's two lists,
 * where each field is declared once. The parsed lists stay keyed by state id: that is the shape the probe memory
 * persists.
 */
const ZONE_VALUE_LISTS: ReadonlyArray<readonly [field: string, state: string]> = [
  ...YXC_AMP_CATALOG.flatMap(entry => (entry.list ? [[entry.list, entry.state] as const] : [])),
  ...Object.entries(YXC_REMOTE_LISTS).map(([state, field]) => [field, state] as const),
];

/**
 * Words a value list may carry that are no value: they step to the neighbour (`surr_decoder_type_list` declares
 * `toggle` on every captured receiver, the MusicCast app sends `next` for the Auro-3D settings). The device never
 * reports one, so none is offered in a dropdown.
 */
const STEP_WORDS: ReadonlySet<string> = new Set(["prev", "next", "toggle"]);

/**
 * Collect a zone's per-device value lists (sound programs, decoder types, …) from its
 * getFeatures entry, keyed by the unified state id they belong to.
 *
 * @param zone the raw zone object from getFeatures
 * @returns the value lists, or undefined when the zone carries none
 */
function parseValueLists(zone: Record<string, unknown>): Record<string, string[]> | undefined {
  const lists: Record<string, string[]> = {};
  for (const [field, stateId] of ZONE_VALUE_LISTS) {
    const values = stringList(zone[field]).filter(word => !STEP_WORDS.has(word));
    if (values.length > 0) {
      lists[stateId] = values;
    }
  }
  return Object.keys(lists).length > 0 ? lists : undefined;
}

/** The tuner bands the adapter knows; func_list mixes them with non-band flags. */
const TUNER_BANDS = ["am", "fm", "dab"];

/**
 * Parse the getFeatures tuner block (bands + preset mode).
 *
 * @param tuner the raw tuner object
 * @returns the tuner features, or undefined for a malformed block
 */
function parseTunerFeatures(tuner: unknown): YxcTunerFeatures | undefined {
  if (typeof tuner !== "object" || tuner === null) {
    return undefined;
  }
  const obj = tuner as Record<string, unknown>;
  const bands = stringList(obj.func_list).filter(func => TUNER_BANDS.includes(func));
  const preset = (typeof obj.preset === "object" && obj.preset !== null ? obj.preset : {}) as Record<string, unknown>;
  // The frequency range per band (`range_step` ids `fm`, `am`, `dab`): FM 87500–108000 in 50 kHz
  // steps on 13 captured tuners (87500–107900/200 on the US model), AM 531–1611/9 or 530–1710/10.
  // Parsed and dropped until 2026-09-09 — tuner.frequency stood without any bound.
  const ranges = parseRanges(obj.range_step);
  return {
    bands,
    funcs: stringList(obj.func_list),
    presetType: preset.type === "common" ? "common" : "separate",
    presetNum: typeof preset.num === "number" ? preset.num : undefined,
    ...(Object.keys(ranges).length > 0 ? { ranges } : {}),
  };
}

/**
 * Parse the getFeatures clock block (alarm modes + volume range).
 *
 * @param clock the raw clock object
 * @returns the clock features, or undefined for a malformed block
 */
function parseClockFeatures(clock: unknown): YxcClockFeatures | undefined {
  if (typeof clock !== "object" || clock === null) {
    return undefined;
  }
  const obj = clock as Record<string, unknown>;
  return {
    funcs: stringList(obj.func_list),
    alarmModes: stringList(obj.alarm_mode_list),
    alarmVolumeRange: parseRanges(obj.range_step).alarm_volume,
  };
}

/**
 * Which player each input feeds, from the system block's input list.
 *
 * @param list `system.input_list` (untrusted)
 * @returns input id → `play_info_type`, or undefined when the list declares none
 */
function playInfoTypesOf(list: unknown): Record<string, string> | undefined {
  const types: Record<string, string> = {};
  for (const entry of Array.isArray(list) ? list : []) {
    const { id, play_info_type: type } = (typeof entry === "object" && entry !== null ? entry : {}) as {
      id?: unknown;
      play_info_type?: unknown;
    };
    if (typeof id === "string" && typeof type === "string") {
      types[id] = type;
    }
  }
  return Object.keys(types).length > 0 ? types : undefined;
}

/**
 * Parse a YXC getFeatures response into zones (with their functions and inputs)
 * and the media blocks the device offers. Robust against a malformed response.
 *
 * @param response the getFeatures response object
 * @returns the parsed capabilities
 */
export function parseYxcFeatures(response: unknown): YxcCapabilities {
  if (typeof response !== "object" || response === null) {
    return { zones: [], media: [], hasDistribution: false };
  }
  const obj = response as Record<string, unknown>;
  const zones: YxcZone[] = [];
  if (Array.isArray(obj.zone)) {
    for (const entry of obj.zone) {
      if (typeof entry !== "object" || entry === null) {
        continue;
      }
      const zone = entry as Record<string, unknown>;
      if (typeof zone.id === "string") {
        zones.push({
          id: zone.id,
          funcs: stringList(zone.func_list),
          inputs: stringList(zone.input_list),
          ranges: parseRanges(zone.range_step),
          valueLists: parseValueLists(zone),
          sceneNum: typeof zone.scene_num === "number" ? zone.scene_num : undefined,
          ...(zone.zone_b === true ? { zoneB: true } : {}),
        });
      }
    }
  }
  const system = typeof obj.system === "object" && obj.system !== null ? (obj.system as Record<string, unknown>) : {};
  const playInfoTypes = playInfoTypesOf(system.input_list);
  // A media source is declared by its own getFeatures block — the CD drive has none (YXC Basic §4.2; not one of the 28
  // captures carries a `cd` key, the CD-NT670D's included) and is declared by the input that plays through it
  // (`play_info_type: "cd"`). Read from the blocks alone, no device ever had its CD surface.
  const declaredTypes = new Set(Object.values(playInfoTypes ?? {}));
  const media = MEDIA_BLOCKS.filter(block => block in obj || (block === "cd" && declaredTypes.has("cd")));
  const netusb = obj.netusb;
  const systemLists: Record<string, string[]> = {};
  const systemCounts: Record<string, number> = {};
  for (const [key, value] of Object.entries(system)) {
    // `func_list` names functions, not values — every other `*_list` is a value list.
    if (
      key !== "func_list" &&
      key.endsWith("_list") &&
      Array.isArray(value) &&
      value.every(item => typeof item === "string")
    ) {
      systemLists[key] = value;
    } else if (key.endsWith("_num") && typeof value === "number") {
      systemCounts[key] = value;
    }
  }
  return {
    systemFuncs: stringList(system.func_list),
    systemRanges: parseRanges(system.range_step),
    ...(Object.keys(systemLists).length > 0 ? { systemLists } : {}),
    ...(Object.keys(systemCounts).length > 0 ? { systemCounts } : {}),
    ...(playInfoTypes ? { playInfoTypes } : {}),
    zones,
    media,
    netusbFuncs:
      typeof netusb === "object" && netusb !== null
        ? stringList((netusb as Record<string, unknown>).func_list)
        : undefined,
    ...(typeof netusb === "object" && netusb !== null
      ? { netusbSlots: netusbSlotsOf(netusb as Record<string, unknown>) }
      : {}),
    hasDistribution: "distribution" in obj,
    ...(typeof obj.distribution === "object" && obj.distribution !== null
      ? { distribution: distributionOf(obj.distribution as Record<string, unknown>) }
      : {}),
    tuner: media.includes("tuner") ? parseTunerFeatures(obj.tuner) : undefined,
    clock: "clock" in obj ? parseClockFeatures(obj.clock) : undefined,
  };
}
