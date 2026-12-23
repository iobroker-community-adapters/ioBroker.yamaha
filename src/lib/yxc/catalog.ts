import type { ObjectDef } from "../catalog/types";
import type { I18nKey } from "../i18n";
import type { YxcClientLike } from "./client-contract";
import type { YxcZone } from "./capability";
import { answeredByDevice } from "./http-client";
import { readNumber, readSwitch, readWord, type YxcValue } from "./values";

/**
 * How a write of a zone datapoint reaches the device:
 * - `set`: the entry's setter, called with the value the one gate made of the written one (`gateValue`: a switch's
 *   boolean, a number on the zone's declared grid, a word) — no coercion of its own, so no `Boolean("false")`;
 * - `volume`: the datapoint carries what the receiver DISPLAYS while setVolume takes the raw step count — only the
 *   controller knows the zone's scale;
 * - `equalizer`: the device sets the three bands in one call — the controller supplies the other two.
 */
export type YxcAmpWrite =
  | {
      kind: "set";
      /** `listed` = the values the zone's getFeatures lists for the datapoint. */
      apply: (client: YxcClientLike, value: YxcValue, zone: string, listed: readonly string[]) => Promise<unknown>;
    }
  | { kind: "volume" }
  | { kind: "equalizer"; band: "low" | "mid" | "high" };

/**
 * The single source for YXC (MusicCast) amplifier states: one entry per unified
 * state carries BOTH its ioBroker object (`common`) AND its getStatus read + write
 * mapping — replacing the former `YXC_STATES` (object-mapper) / `YXC_STATE_MAPPINGS`
 * (command-mapper) pair that had to be kept in sync by hand. The object-mapper reads
 * `create`/`common`/`range`/`list`/`scale`, the command-mapper reads `read`/`fromStatus`/`write`.
 *
 * Value types are verified against the bundled device captures
 * (`yamaha-yxc-nodejs/lib/data/*.json`): e.g. `adaptive_drc`/`extra_bass` are real
 * booleans, `sleep` is minutes, `link_control`/`surr_decoder_type` are strings.
 *
 * What a datapoint needs from the device's declarations stands on its entry: the `range_step` id of its bounds,
 * the `*_list` field of its values, its `disable_flags` bit, the scale it is shown on. They stood in five side
 * tables keyed by id strings — a range table and a list table in two modules, the equalizer bands, the disable
 * bits in the controller and the volume special cases (review 2026-10-05, DRY).
 */
export interface YxcAmpEntry {
  /** Unified state id, relative to the zone prefix. */
  state: string;
  /**
   * ioBroker common for the object, carrying its name as a translation KEY: this catalog is a
   * module-level constant, so the object-mapper resolves the key when it creates the object.
   */
  common: Omit<ObjectDef["common"], "name"> & { nameKey: I18nKey; descKey?: I18nKey };
  /**
   * When the state is created: `func` = only if the zone's func_list advertises that
   * feature key; `always` = a core status field created for every active zone; `input` = only if
   * the zone offers inputs (from input_list, not func_list).
   */
  create: { kind: "func"; func: string } | { kind: "always" } | { kind: "input" };
  /**
   * Where to read the value in a getStatus response: a flat field, or a nested path with an
   * optional flat fallback for devices that do not report the nested one (`volume` reads the
   * displayed value where the device has one and its raw step count otherwise).
   */
  read: { field: string } | { path: string[]; fallbackField?: string };
  /** Convert a raw getStatus value into the typed state value — `null` where the answer names none. */
  fromStatus: (value: unknown) => boolean | number | string | null;
  /**
   * The `range_step` id that declares the value's bounds and step (capture-verified across 25 models): the
   * object's min/max/step, and the grid a written number is put on.
   */
  range?: string;
  /** The getFeatures field that lists the values the zone takes (`sound_program_list`) — its dropdown. */
  list?: string;
  /** The `disable_flags` bit (YXC Basic §5.1) the zone sets while it cannot operate the function. */
  disableBit?: number;
  /**
   * The scale the value is shown on: `volume` = the zone's display scale (`volumePresentation` sets unit and
   * bounds), `volumeLimit` = the unit of that scale (the maximum volume arrives in raw steps and is shown on it),
   * `halfDb` = decibels from MusicCast's half-decibel steps (value, bounds and step halved; see {@link halfDb}).
   */
  scale?: "volume" | "volumeLimit" | "halfDb";
  /**
   * Turn the gated value into what the setter takes; undefined drops the write (it names no value of the datapoint).
   */
  accept?: (value: YxcValue) => YxcValue | undefined;
  /**
   * Write mapping — absent means the state is read-only (`common.write: false`). The entry
   * calls the client DIRECTLY, so there is no method-name string to keep in sync with a
   * dispatch switch and no "unknown command" runtime path.
   */
  write?: YxcAmpWrite;
}

/**
 * Whether a zone declares a catalog entry — the one rule for its object (object mapper) AND its value (status parser):
 * a status field of a function the zone does not declare (RX-A2070 zone 4 reports volume and mute without declaring
 * them) has no object, so its value is not reported either (review 2026-10-05: no value without an object).
 *
 * @param entry the catalog entry
 * @param zone the zone as getFeatures declares it
 * @returns whether the zone has the datapoint
 */
export function declaredBy(entry: YxcAmpEntry, zone: YxcZone): boolean {
  if (entry.create.kind === "always") {
    return true;
  }
  if (entry.create.kind === "input") {
    return zone.inputs.length > 0;
  }
  return zone.funcs.includes(entry.create.func);
}

/**
 * The sleep timer's word for a number of minutes, as YNCA and XML name the steps.
 *
 * @param minutes the minutes MusicCast reports
 * @returns `Off` or `<n> min`
 */
export function sleepWord(minutes: number): string {
  return minutes === 0 ? "Off" : `${minutes} min`;
}

/**
 * The minutes a written sleep value names: a word of the list (`Off`, `30 min`) or a number of minutes.
 *
 * @param word the written value as text
 * @returns the minutes, or undefined when it names none
 */
export function sleepMinutes(word: string): number | undefined {
  const text = word.trim().toLowerCase();
  if (text === "off") {
    return 0;
  }
  const match = /^(\d+)(?:\s*min)?$/.exec(text);
  return match ? Number(match[1]) : undefined;
}

/**
 * A switch's setter — the gate hands it a boolean.
 *
 * @param set the client call
 * @returns the write mapping
 */
const onOff = (set: (client: YxcClientLike, on: boolean, zone: string) => Promise<unknown>): YxcAmpWrite => ({
  kind: "set",
  apply: (client, value, zone) => set(client, value === true, zone),
});

/**
 * A number's setter — the gate hands it a number on the zone's grid.
 *
 * @param set the client call
 * @returns the write mapping
 */
const numeric = (set: (client: YxcClientLike, value: number, zone: string) => Promise<unknown>): YxcAmpWrite => ({
  kind: "set",
  apply: (client, value, zone) => set(client, Number(value), zone),
});

/**
 * A word's setter — the gate hands it trimmed text.
 *
 * @param set the client call
 * @returns the write mapping
 */
const word = (set: (client: YxcClientLike, value: string, zone: string) => Promise<unknown>): YxcAmpWrite => ({
  kind: "set",
  apply: (client, value, zone) => set(client, String(value), zone),
});

/**
 * The setter of the Auro-3D listening mode and the Auro-Matic preset, and of nothing else. No source shows a device
 * taking the word itself: Yamaha's MusicCast app only ever sends `next` for these two. So the word goes out first, and
 * where the device refuses it, the adapter steps with `next` until the zone reports the word — at most once round the
 * list, which ends where it began (krobi 2026-12-23). A word the zone does not list is never stepped for.
 *
 * @param field the setting's field in the status block `auro_3d`
 * @param set the client call
 * @returns the write mapping
 */
const wordOrSteps = (
  field: "listening_mode" | "auro_matic_preset",
  set: (client: YxcClientLike, value: string, zone: string) => Promise<unknown>,
): YxcAmpWrite => ({
  kind: "set",
  apply: async (client, value, zone, listed) => {
    const wanted = String(value);
    try {
      return await set(client, wanted, zone);
    } catch (refusal) {
      if (!answeredByDevice(refusal) || !listed.includes(wanted)) {
        throw refusal;
      }
      const current = async (): Promise<unknown> =>
        ((await client.getStatus(zone)) as { auro_3d?: Record<string, unknown> } | null)?.auro_3d?.[field];
      const start = await current();
      let shown = start;
      for (let step = 0; step < listed.length && shown !== wanted; step++) {
        const before = shown;
        await set(client, "next", zone);
        shown = await current();
        if (shown === before) {
          // The status may lag behind the step: a second look before another step overshoots.
          shown = await current();
        }
        if (shown === before || shown === start) {
          break; // nothing moves, or the round is complete
        }
      }
      if (shown !== wanted) {
        throw refusal;
      }
      return undefined;
    }
  },
});

/**
 * Bass and treble in decibels, as YNCA and XML show them (krobi 2026-10-05: "dB überall"). MusicCast
 * counts them in half-decibels — measured over 19 device captures, `tone_control` is −12…+12 in steps of 1, the same 25
 * steps the YNCA specification calls −6…+6 dB in steps of 0.5 — so the value, its bounds and its step are halved on
 * the way in and doubled on the way out.
 */
export const halfDb = {
  /**
   * @param value the raw status value
   * @returns the decibels, or null where the device names none
   */
  read: (value: unknown): number | null => {
    const steps = readNumber(value);
    return steps === null ? null : steps / 2;
  },
  /**
   * @param decibels the written decibels (on the halved grid)
   * @returns the device's step count
   */
  wire: (decibels: number): number => Math.round(decibels * 2),
  /**
   * @param range the range the device declares in steps
   * @param range.min the lower end
   * @param range.max the upper end
   * @param range.step the step
   * @returns the same range in decibels
   */
  range: (range: { min: number; max: number; step: number }): { min: number; max: number; step: number } => ({
    min: range.min / 2,
    max: range.max / 2,
    step: range.step / 2,
  }),
};

/**
 * MusicCast's tone/equalizer numbers are DEVICE STEPS, not decibels — measured, not assumed:
 * 19 of the bundled device captures declare `tone_control` as −12…+12 in steps of 1, which is
 * 25 steps over exactly the range the YNCA specification calls −6…+6 dB in steps of 0.5 (also
 * 25 steps). The MusicCast number is therefore half-decibels, and labelling it "dB" showed the
 * user twice the value the receiver applies. The bounds now come from the device's own
 * `range_step` (see the object mapper), so the datapoint says what the device accepts without
 * claiming a unit nobody documented. Where a receiver also speaks YNCA or XML, the owner policy
 * hands these states to the transport whose scale IS documented in decibels.
 */

/**
 * The unified YXC amplifier catalog — object + read/write mapping in one list.
 *
 * Writable where a setter is documented: YXC Basic Rev 1.10 §5 (dialogue level/lift, 3D surround,
 * tone and equalizer MODE — both parameters optional, §5.13/§5.14), YXC Advanced §4.1–4.3 (the three
 * Link settings); and the four setters Home Assistant runs through aiomusiccast although no
 * specification names them (DTS dialogue control, extra bass, adaptive DRC, surround decoder).
 * Until 2026-09-24 these stood read-only, their comments saying "no setter documented" (audit, C8).
 * Values come from the zone's own lists and `range_step`; a value the device refuses is read back.
 */
export const YXC_AMP_CATALOG: YxcAmpEntry[] = [
  {
    state: "power",
    common: { nameKey: "power", type: "boolean", role: "switch.power", read: true, write: true },
    create: { kind: "func", func: "power" },
    read: { field: "power" },
    fromStatus: value => (typeof value === "string" ? value === "on" : null),
    write: onOff((c, on, z) => c.power(on, z)),
  },
  {
    state: "volume",
    common: {
      nameKey: "volume",
      descKey: "descVolume",
      type: "number",
      role: "level.volume",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "volume" },
    // The displayed value where the device reports one (`actual_volume`), the raw step count
    // otherwise. A receiver shows its own scale — decibels or plain numbers — and that is what
    // belongs in the datapoint; speakers and soundbars report no display scale and keep their
    // step count. The object's unit and bounds follow in `volumePresentation`.
    read: { path: ["actual_volume", "value"], fallbackField: "volume" },
    fromStatus: readNumber,
    // The raw step range is the FALLBACK bounds: a zone that declares a display scale is shown on it
    // (`volumePresentation`); a speaker, soundbar or CD receiver declares none and keeps its raw steps.
    range: "volume",
    scale: "volume",
    disableBit: 0b1,
    // Declarative: the value has to be translated from the displayed scale into the raw step count setVolume
    // expects, and only the controller knows the zone's scale.
    write: { kind: "volume" },
  },
  {
    state: "mute",
    common: { nameKey: "mute", type: "boolean", role: "media.mute", read: true, write: true },
    create: { kind: "func", func: "mute" },
    read: { field: "mute" },
    fromStatus: readSwitch,
    write: onOff((c, on, z) => c.mute(on, z)),
    disableBit: 0b10,
  },
  {
    state: "input",
    common: { nameKey: "input", type: "string", role: "media.input", read: true, write: true },
    create: { kind: "input" },
    read: { field: "input" },
    fromStatus: readWord,
    write: word((c, v, z) => c.setInput(v, z)),
  },
  {
    state: "soundProgram",
    common: {
      nameKey: "soundProgram",
      descKey: "descSoundProgram",
      type: "string",
      role: "text",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "sound_program" },
    read: { field: "sound_program" },
    fromStatus: readWord,
    write: word((c, v, z) => c.setSound(v, z)),
    list: "sound_program_list",
  },
  {
    state: "sound.enhancer",
    common: { nameKey: "enhancer", descKey: "descEnhancer", type: "boolean", role: "switch", read: true, write: true },
    create: { kind: "func", func: "enhancer" },
    read: { field: "enhancer" },
    fromStatus: readSwitch,
    write: onOff((c, on, z) => c.setEnhancer(on, z)),
  },
  {
    state: "sound.pureDirect",
    common: {
      nameKey: "pureDirect",
      descKey: "descPureDirect",
      type: "boolean",
      role: "switch",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "pure_direct" },
    read: { field: "pure_direct" },
    fromStatus: readSwitch,
    write: onOff((c, on, z) => c.setPureDirect(on, z)),
  },
  {
    state: "subwooferVolume",
    common: {
      nameKey: "subwooferTrim",
      descKey: "descSubwooferTrim",
      type: "number",
      // No unit: the subwoofer trim's steps differ by device (−12…12 on a receiver, −10…10 and −4…4 on speakers and
      // soundbars) and no specification says what a step is — unlike the tone controls (see {@link halfDb}). On a
      // receiver YNCA or XML serves it in decibels (owner policy). Written as "" rather than left out, because an
      // existing object keeps a unit that is merely omitted (extendObject merges; audit 2026-09-24, C9).
      unit: "",
      role: "level",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "subwoofer_volume" },
    read: { field: "subwoofer_volume" },
    fromStatus: readNumber,
    write: numeric((c, v, z) => c.setSubwooferVolumeTo(v, z)),
    range: "subwoofer_volume",
  },
  {
    state: "sound.bass",
    common: {
      nameKey: "bass",
      descKey: "descBass",
      type: "number",
      unit: "dB",
      role: "level.bass",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "tone_control" },
    read: { path: ["tone_control", "bass"] },
    fromStatus: halfDb.read,
    write: numeric((c, v, z) => c.setBassTo(halfDb.wire(v), z)),
    range: "tone_control",
    scale: "halfDb",
  },
  {
    state: "sound.toneMode",
    common: {
      nameKey: "toneControlMode",
      descKey: "descToneControlMode",
      type: "string",
      role: "text",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "tone_control" },
    read: { path: ["tone_control", "mode"] },
    fromStatus: readWord,
    write: word((c, v, z) => c.setToneMode(v, z)),
    list: "tone_control_mode_list",
  },
  {
    state: "sound.treble",
    common: {
      nameKey: "treble",
      descKey: "descTreble",
      type: "number",
      unit: "dB",
      role: "level.treble",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "tone_control" },
    read: { path: ["tone_control", "treble"] },
    fromStatus: halfDb.read,
    write: numeric((c, v, z) => c.setTrebleTo(halfDb.wire(v), z)),
    range: "tone_control",
    scale: "halfDb",
  },
  {
    state: "sleep",
    common: {
      nameKey: "sleepTimer",
      descKey: "descSleepTimer",
      // The same dropdown as over YNCA and XML (krobi 2026-10-05: a dropdown where the device has fixed steps): the
      // five steps YXC Basic §5.1/§5.4 declares, in the receiver's own words. MusicCast counts minutes on the wire.
      type: "string",
      role: "text",
      read: true,
      write: true,
      states: { Off: "Off", "30 min": "30 min", "60 min": "60 min", "90 min": "90 min", "120 min": "120 min" },
    },
    create: { kind: "func", func: "sleep" },
    read: { field: "sleep" },
    fromStatus: (value: unknown): string | null => {
      const minutes = readNumber(value);
      return minutes === null ? null : sleepWord(minutes);
    },
    // A word of the list, or minutes as a script wrote them before (30, "30") — the device decides on a value
    // outside its steps, and a refusal is read back (audit 2026-09-24, C22).
    accept: value => sleepMinutes(String(value)),
    write: { kind: "set", apply: (client, value, zone) => client.sleep(Number(value), zone) },
  },
  {
    state: "sound.dialogueLevel",
    common: {
      nameKey: "dialogueLevel",
      descKey: "descDialogueLevel",
      type: "number",
      role: "level",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "dialogue_level" },
    read: { field: "dialogue_level" },
    fromStatus: readNumber,
    write: numeric((c, v, z) => c.setDialogueLevel(v, z)),
    range: "dialogue_level",
  },
  {
    state: "sound.contentsDisplay",
    common: {
      nameKey: "contentsDisplay",
      descKey: "descContentsDisplay",
      type: "boolean",
      role: "switch",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "contents_display" },
    read: { field: "contents_display" },
    fromStatus: readSwitch,
    write: onOff((c, on, z) => c.setContentsDisplay(on, z)),
  },
  {
    state: "sound.surroundDecoder",
    common: {
      nameKey: "surroundDecoder",
      descKey: "descSurroundDecoder",
      type: "string",
      role: "text",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "surr_decoder_type" },
    read: { field: "surr_decoder_type" },
    fromStatus: readWord,
    write: word((c, v, z) => c.setSurroundDecoderType(v, z)),
    list: "surr_decoder_type_list",
  },
  {
    state: "sound.audioSelect",
    common: {
      nameKey: "audioSelect",
      descKey: "descAudioSelect",
      type: "string",
      role: "text",
      read: true,
      write: false,
    },
    create: { kind: "func", func: "audio_select" },
    read: { field: "audio_select" },
    fromStatus: readWord,
    list: "audio_select_list",
  },
  {
    state: "sound.linkControl",
    common: {
      nameKey: "linkControl",
      descKey: "descLinkControl",
      type: "string",
      role: "text",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "link_control" },
    read: { field: "link_control" },
    fromStatus: readWord,
    write: word((c, v, z) => c.setLinkControl(v, z)),
    list: "link_control_list",
  },
  {
    state: "sound.linkAudioDelay",
    common: {
      nameKey: "linkAudioDelay",
      descKey: "descLinkAudioDelay",
      type: "string",
      role: "text",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "link_audio_delay" },
    read: { field: "link_audio_delay" },
    fromStatus: readWord,
    write: word((c, v, z) => c.setLinkAudioDelay(v, z)),
    list: "link_audio_delay_list",
    disableBit: 0b100,
  },
  {
    state: "sound.linkAudioQuality",
    common: {
      nameKey: "linkAudioQuality",
      descKey: "descLinkAudioQuality",
      type: "string",
      role: "text",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "link_audio_quality" },
    read: { field: "link_audio_quality" },
    fromStatus: readWord,
    write: word((c, v, z) => c.setLinkAudioQuality(v, z)),
    list: "link_audio_quality_list",
  },
  {
    state: "sound.direct",
    common: { nameKey: "direct", descKey: "descDirect", type: "boolean", role: "switch", read: true, write: true },
    create: { kind: "func", func: "direct" },
    read: { field: "direct" },
    fromStatus: readSwitch,
    write: onOff((c, on, z) => c.setDirect(on, z)),
  },
  {
    state: "sound.clearVoice",
    common: {
      nameKey: "clearVoice",
      descKey: "descClearVoice",
      type: "boolean",
      role: "switch",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "clear_voice" },
    read: { field: "clear_voice" },
    fromStatus: readSwitch,
    write: onOff((c, on, z) => c.setClearVoice(on, z)),
  },
  {
    state: "sound.bassExtension",
    common: {
      nameKey: "bassExtension",
      descKey: "descBassExtension",
      type: "boolean",
      role: "switch",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "bass_extension" },
    read: { field: "bass_extension" },
    fromStatus: readSwitch,
    write: onOff((c, on, z) => c.setBassExtension(on, z)),
  },
  {
    state: "sound.balance",
    common: {
      nameKey: "balance",
      descKey: "descChannelBalance",
      type: "number",
      role: "level",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "balance" },
    read: { field: "balance" },
    fromStatus: readNumber,
    write: numeric((c, v, z) => c.setBalance(v, z)),
    range: "balance",
  },
  {
    state: "sound.adaptiveDrc",
    common: {
      nameKey: "adaptiveDRC",
      descKey: "descAdaptiveDRC",
      type: "boolean",
      role: "switch",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "adaptive_drc" },
    read: { field: "adaptive_drc" },
    fromStatus: readSwitch,
    write: onOff((c, on, z) => c.setAdaptiveDrc(on, z)),
  },
  {
    state: "sound.adaptiveDspLevel",
    common: {
      nameKey: "adaptiveDSPLevel",
      descKey: "descAdaptiveDSPLevel",
      type: "boolean",
      role: "indicator",
      read: true,
      write: false,
    },
    create: { kind: "func", func: "adaptive_dsp_level" },
    read: { field: "adaptive_dsp_level" },
    fromStatus: readSwitch,
  },
  {
    state: "sound.extraBass",
    common: {
      nameKey: "extraBass",
      descKey: "descExtraBass",
      type: "boolean",
      role: "switch",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "extra_bass" },
    read: { field: "extra_bass" },
    fromStatus: readSwitch,
    write: onOff((c, on, z) => c.setExtraBass(on, z)),
  },
  {
    state: "sound.monaural",
    common: {
      nameKey: "monaural",
      descKey: "descMonaural",
      type: "boolean",
      role: "indicator",
      read: true,
      write: false,
    },
    create: { kind: "func", func: "mono" },
    read: { field: "mono" },
    fromStatus: readSwitch,
  },
  {
    state: "sound.surround3d",
    common: {
      nameKey: "surround3D",
      descKey: "descSurround3D",
      type: "boolean",
      role: "switch",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "surround_3d" },
    read: { field: "surround_3d" },
    fromStatus: readSwitch,
    write: onOff((c, on, z) => c.set3dSurround(on, z)),
  },
  {
    // Surround:AI — declared as `surround_ai` and reported in getStatus by the RX-A3080 capture. No specification
    // names the setter; Yamaha's own MusicCast app sends `setSurroundAI` (app analysis 2026-12-23), like
    // `setContentsDisplay` above. Same id and form as the YNCA switch.
    state: "sound.surroundAI",
    common: {
      nameKey: "surroundAI",
      descKey: "descSurroundAI",
      type: "boolean",
      role: "switch",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "surround_ai" },
    read: { field: "surround_ai" },
    fromStatus: readSwitch,
    write: onOff((c, on, z) => c.setSurroundAI(on, z)),
  },
  // Auro-3D (RX-A4A class, by firmware): three settings of the zone, named, listed and written as Yamaha's own
  // MusicCast app does it (app analysis 2026-12-23) — no specification carries them, YNCA has no command for them.
  {
    state: "sound.auro3dMode",
    common: {
      nameKey: "auro3dMode",
      descKey: "descAuro3dMode",
      type: "string",
      role: "text",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "auro_3d_listening_mode" },
    read: { path: ["auro_3d", "listening_mode"] },
    fromStatus: readWord,
    write: wordOrSteps("listening_mode", (c, v, z) => c.setAuro3dListeningMode(v, z)),
    list: "auro_3d_listening_mode_list",
  },
  {
    state: "sound.auroMaticPreset",
    common: {
      nameKey: "auroMaticPreset",
      descKey: "descAuroMaticPreset",
      type: "string",
      role: "text",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "auro_matic_preset" },
    read: { path: ["auro_3d", "auro_matic_preset"] },
    fromStatus: readWord,
    write: wordOrSteps("auro_matic_preset", (c, v, z) => c.setAuroMaticPreset(v, z)),
    list: "auro_matic_preset_list",
  },
  {
    state: "sound.auroMaticStrength",
    common: {
      nameKey: "auroMaticStrength",
      descKey: "descAuroMaticStrength",
      type: "number",
      role: "level",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "auro_matic_strength" },
    read: { path: ["auro_3d", "auro_matic_strength"] },
    fromStatus: readNumber,
    write: numeric((c, v, z) => c.setAuroMaticStrength(v, z)),
    range: "auro_matic_strength",
  },
  {
    state: "sound.dialogueLift",
    common: {
      nameKey: "dialogueLift",
      descKey: "descDialogueLift",
      type: "number",
      role: "level",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "dialogue_lift" },
    read: { field: "dialogue_lift" },
    fromStatus: readNumber,
    write: numeric((c, v, z) => c.setDialogueLift(v, z)),
    range: "dialogue_lift",
  },
  {
    state: "sound.dtsDialogueControl",
    common: {
      nameKey: "dtsDialogueControl",
      descKey: "descDtsDialogueControl",
      type: "number",
      role: "level",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "dts_dialogue_control" },
    read: { field: "dts_dialogue_control" },
    fromStatus: readNumber,
    write: numeric((c, v, z) => c.setDtsDialogueControl(v, z)),
    range: "dts_dialogue_control",
  },
  {
    state: "sound.equalizer.mode",
    common: {
      nameKey: "equalizerMode",
      descKey: "descEqualizerMode",
      type: "string",
      role: "text",
      read: true,
      write: true,
    },
    create: { kind: "func", func: "equalizer" },
    read: { path: ["equalizer", "mode"] },
    fromStatus: readWord,
    write: word((c, v, z) => c.setEqualizerMode(v, z)),
    list: "equalizer_mode_list",
  },
  {
    state: "sound.equalizer.low",
    common: { nameKey: "equalizerLow", type: "number", role: "level", read: true, write: true },
    create: { kind: "func", func: "equalizer" },
    read: { path: ["equalizer", "low"] },
    fromStatus: readNumber,
    range: "equalizer",
    write: { kind: "equalizer", band: "low" },
  },
  {
    state: "sound.equalizer.mid",
    common: { nameKey: "equalizerMid", type: "number", role: "level", read: true, write: true },
    create: { kind: "func", func: "equalizer" },
    read: { path: ["equalizer", "mid"] },
    fromStatus: readNumber,
    range: "equalizer",
    write: { kind: "equalizer", band: "mid" },
  },
  {
    state: "sound.equalizer.high",
    common: { nameKey: "equalizerHigh", type: "number", role: "level", read: true, write: true },
    create: { kind: "func", func: "equalizer" },
    read: { path: ["equalizer", "high"] },
    fromStatus: readNumber,
    range: "equalizer",
    write: { kind: "equalizer", band: "high" },
  },
  {
    state: "advanced.maxVolume",
    common: {
      nameKey: "maximumVolume",
      descKey: "descMaximumVolume",
      type: "number",
      role: "value",
      read: true,
      write: false,
    },
    // A zone without its own volume has no maximum either (RX-A2070 zone 4 — audit 2026-09-24, C10).
    create: { kind: "func", func: "volume" },
    read: { field: "max_volume" },
    fromStatus: readNumber,
    scale: "volumeLimit",
  },
  // The device-global entry: its id starts with "multiroom." (no zone prefix ever applies),
  // so the mapper and the status parser emit it for the main zone only.
  {
    // distribution_enable says the zone MAY be used for Link streaming — proven on a live
    // device reporting true while in no group (role none) — not that it streams right now.
    state: "multiroom.group.streamingEnabled",
    common: {
      nameKey: "multiroomStreamingEnabled",
      descKey: "descMultiroomStreamingEnabled",
      type: "boolean",
      role: "indicator",
      read: true,
      write: false,
    },
    create: { kind: "always" },
    read: { field: "distribution_enable" },
    fromStatus: readSwitch,
  },
  // Party mode is NOT read here: getStatus `party_enable` and getFuncStatus `party_mode` both fed
  // `multiroom.party`, refreshed at different moments, so the value could flip between the two. The
  // system catalog's documented pair (`party_mode` / setPartyMode — pyamaha; YXC Basic Rev 1.10 does not document the pair) is
  // the one source (audit 2026-09-29, C46).
];

/**
 * The `disable_flags` bit of a zone datapoint (YXC Basic §5.1: b0 volume, b1 mute, b2 link audio delay) — what the
 * controller checks before it sends a write the zone cannot operate right now. The bits stood as a literal table in
 * the controller (review 2026-10-05, DRY).
 *
 * @param name the zone-relative datapoint (`volume`, `mute`, …)
 * @returns the bit, or undefined when the zone never disables the function
 */
export function disableBitOf(name: string): number | undefined {
  return YXC_AMP_CATALOG.find(entry => entry.state === name)?.disableBit;
}
