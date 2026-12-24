import {
  mapYxcToObjects,
  playerZones,
  zoneNameDropdowns,
  rawVolumeFor,
  shownVolumeFor,
  volumeScaleOf,
} from "./object-mapper";
import rxA2070v287 from "./__fixtures__/RX_A2070_287_208.json";
import cdNt670d from "./__fixtures__/cd_nt670d.json";
import { parseYxcFeatures } from "./capability";
import { sleepMinutes } from "./catalog";
import { yxcWrite } from "./command-mapper";
import { YXC_MENU_VALUES } from "./remote";
import rxA2070 from "./__fixtures__/RX_A2070_v1.json";
import wx10 from "./__fixtures__/WX10_216_208.json";
import isx18d from "./__fixtures__/ISX_18D_216_208.json";
import wx21 from "./__fixtures__/WX21_192_211.json";

/**
 * The English half of an object's translated name.
 *
 * @param object the object definition to read the name from
 * @returns the English name, or undefined when there is none
 */
const englishName = (object: { common: { name: unknown } } | undefined): string | undefined =>
  (object?.common.name as { en?: string } | undefined)?.en;

function ids(fixture: unknown): string[] {
  return mapYxcToObjects(parseYxcFeatures(fixture)).map(o => o.id);
}

describe("mapYxcToObjects", () => {
  test("creates the ONE flat player block when the device offers netusb (v2.0.0)", () => {
    const objs = mapYxcToObjects({ zones: [{ id: "main", funcs: ["power"], inputs: [] }], media: ["netusb"] });
    const ids = objs.map(o => o.id);
    expect(ids).toContain("player");
    expect(ids).toContain("player.netPlayer");
    expect(ids).toEqual(expect.arrayContaining(["player.playback", "player.artist", "player.track", "player.source"]));
    // The per-source copies of the block are gone.
    expect(ids).not.toContain("player.netPlayer.playback");
    expect(ids).not.toContain("player.netPlayer.source");
  });

  test("each non-main zone gets its own player block — zones can play different sources", () => {
    const ids = mapYxcToObjects({
      zones: [
        { id: "main", funcs: ["power"], inputs: [] },
        { id: "zone2", funcs: ["power"], inputs: [] },
      ],
      media: ["netusb"],
    }).map(o => o.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "multiroom.zone2.player",
        "multiroom.zone2.player.playback",
        "multiroom.zone2.player.source",
      ]),
    );
    expect(ids).not.toContain("multiroom.zone3.player");
  });

  test("control datapoints are writable: toggles, tray, tuner band/frequency, preset", () => {
    const withPlayers = mapYxcToObjects({
      zones: [{ id: "main", funcs: ["power"], inputs: [] }],
      media: ["netusb", "cd", "tuner"],
    });
    const w = (id: string): boolean | undefined => withPlayers.find(o => o.id === id)?.common.write;
    expect(w("player.repeatToggle")).toBe(true);
    expect(w("player.shuffleToggle")).toBe(true);
    expect(w("player.netPlayer.preset")).toBe(true);
    expect(w("player.cd.tray")).toBe(true);
    expect(w("tuner.band")).toBe(true);
    expect(w("tuner.frequency")).toBe(true);
  });

  test("equalizer bands are writable when the device reports an equalizer", () => {
    const objs = mapYxcToObjects({ zones: [{ id: "main", funcs: ["power", "equalizer"], inputs: [] }], media: [] });
    const low = objs.find(o => o.id === "sound.equalizer.low");
    expect(low?.common.write).toBe(true);
    // A writable number is `level`, not the read-only `value`.
    expect(low?.common.role).toBe("level");
    expect(objs.find(o => o.id === "sound.equalizer.mid")?.common.write).toBe(true);
    expect(objs.find(o => o.id === "sound.equalizer.high")?.common.write).toBe(true);
  });

  test("a device reporting a distribution block gets the MusicCast group folder under multiroom", () => {
    const objs = mapYxcToObjects({
      zones: [{ id: "main", funcs: ["power"], inputs: [] }],
      media: [],
      hasDistribution: true,
    });
    const ids = objs.map(o => o.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "multiroom",
        "multiroom.group",
        "multiroom.group.role",
        "multiroom.group.id",
        "multiroom.group.name",
        "multiroom.group.serverZone",
        "multiroom.group.linkedDevices",
      ]),
    );
    // The folder itself tells the scope: a group of linked devices, not zones.
    const group = objs.find(o => o.id === "multiroom.group");
    expect(group?.type).toBe("channel");
    expect(englishName(group)).toBe("MusicCast group (linked devices)");
    // Building a group can take minutes (YXC Advanced §9.1.8-3) — the status says where it stands (C7).
    expect(objs.find(o => o.id === "multiroom.group.status")?.common).toMatchObject({
      type: "string",
      write: false,
      states: { building: "building", working: "working", deleting: "deleting" },
    });
    // The group name is writable: YXC Advanced §5.6 documents setGroupName (audit 2026-09-24, C8).
    expect(objs.find(o => o.id === "multiroom.group.name")?.common.write).toBe(true);
  });

  test("a distribution device exposes the leave button and the link-device input", () => {
    const objs = mapYxcToObjects({
      zones: [{ id: "main", funcs: ["power"], inputs: [] }],
      media: [],
      hasDistribution: true,
    });
    const leave = objs.find(o => o.id === "multiroom.group.leave");
    expect(leave?.common.role).toBe("button");
    expect(leave?.common.write).toBe(true);
    const link = objs.find(o => o.id === "multiroom.group.linkDevice");
    expect(link?.common.write).toBe(true);
    expect(link?.common.read).toBe(false);
  });

  test("a main-only device still gets the multiroom channel from the always-present link state", () => {
    const objs = mapYxcToObjects({ zones: [{ id: "main", funcs: ["power"], inputs: [] }], media: [] });
    const ids = objs.map(o => o.id);
    expect(ids).toContain("multiroom");
    expect(ids).toContain("multiroom.group.streamingEnabled");
  });

  // The party switch comes from getFuncStatus `party_mode` alone (the system catalog, built where the
  // device answers the field); the zone status no longer builds a second one (audit 2026-09-29, C46).
  test("the zone status builds no party switch — the device-wide settings do", () => {
    const zones = [{ id: "main", funcs: ["power"], inputs: [] }];
    const receiver = mapYxcToObjects({ zones, media: [], systemFuncs: ["party_mode"] }).map(o => o.id);
    expect(receiver).not.toContain("multiroom.partyEnable");
    expect(ids(rxA2070)).not.toContain("multiroom.partyEnable");
  });

  test("a zoned device never gets zone-prefixed copies of the device-global multiroom states", () => {
    const objs = mapYxcToObjects({
      zones: [
        { id: "main", funcs: ["power"], inputs: [] },
        { id: "zone2", funcs: ["power"], inputs: [] },
      ],
      media: [],
      hasDistribution: true,
    });
    const ids = objs.map(o => o.id);
    expect(ids).toContain("multiroom.zone2.power");
    expect(ids.filter(id => /^multiroom\.zone\d\.multiroom/.test(id))).toEqual([]);
  });

  test("the player block exposes repeat, shuffle, elapsed/total time and album art (F2 parity)", () => {
    const ids = mapYxcToObjects({ zones: [{ id: "main", funcs: ["power"], inputs: [] }], media: ["netusb"] }).map(
      o => o.id,
    );
    expect(ids).toEqual(
      expect.arrayContaining([
        "player.repeat",
        "player.shuffle",
        "player.elapsedTime",
        "player.totalTime",
        "player.albumArt",
      ]),
    );
  });

  test("creates the tuner channel with band, frequency and RDS when the device offers a tuner", () => {
    const objs = mapYxcToObjects({
      zones: [{ id: "main", funcs: ["power"], inputs: [] }],
      media: ["tuner"],
      tuner: { bands: ["fm"], funcs: ["fm", "rds"], presetType: "common" },
    });
    const ids = objs.map(o => o.id);
    expect(ids).toContain("tuner");
    expect(ids).toEqual(expect.arrayContaining(["tuner.band", "tuner.frequency", "tuner.rdsText"]));
  });

  // YXC Basic §4.2/§6.2: RDS only with `rds`, the DAB scan counters only with `dab_initial_scan` — the
  // ISX-18D declares the scan but no RDS, the DAB receivers RDS but no scan (audit 2026-09-29, C42).
  test("RDS and the DAB scan counters exist only where the tuner declares them", () => {
    const isx = mapYxcToObjects(parseYxcFeatures(isx18d));
    const isxIds = isx.map(o => o.id);
    expect(isxIds).not.toContain("tuner.rdsText");
    expect(isxIds).toEqual(expect.arrayContaining(["tuner.dab.totalStations", "tuner.dab.scanProgress"]));
    expect(isx.find(o => o.id === "tuner.dab.scanProgress")?.common).toMatchObject({ unit: "%", min: 0, max: 100 });
    const receiver = mapYxcToObjects(parseYxcFeatures(rxA2070)).map(o => o.id);
    expect(receiver).toContain("tuner.rdsText");
    expect(receiver).not.toContain("tuner.dab.totalStations");
  });

  test("the DAB fields carry the units and bounds the specification declares", () => {
    const dab = mapYxcToObjects(parseYxcFeatures(rxA2070));
    // 32–256 per specification, 0 while no service is received (RX-V6A capture) — the device's own word.
    expect(dab.find(o => o.id === "tuner.dab.bitRate")?.common).toMatchObject({ unit: "kbps", min: 0, max: 256 });
    expect(dab.find(o => o.id === "tuner.dab.quality")?.common).toMatchObject({ min: 0, max: 100 });
  });

  test("a cd device gets the flat player block plus a slim drive-own cd folder (v2.0.0)", () => {
    const objs = mapYxcToObjects({ zones: [{ id: "main", funcs: ["power"], inputs: [] }], media: ["cd"] });
    const ids = objs.map(o => o.id);
    expect(ids).toContain("player.cd");
    expect(ids).toEqual(
      expect.arrayContaining([
        "player.playback",
        "player.artist",
        "player.album",
        "player.track",
        "player.play",
        "player.stop",
      ]),
    );
    // What the disc PLAYS lives in the flat block — no per-source copy remains.
    expect(ids).not.toContain("player.cd.playback");
    expect(ids).not.toContain("player.cd.play");
  });

  test("a transport button is a write-only boolean button", () => {
    const objs = mapYxcToObjects({ zones: [{ id: "main", funcs: ["power"], inputs: [] }], media: ["cd"] });
    const play = objs.find(o => o.id === "player.play");
    expect(play?.common.type).toBe("boolean");
    expect(play?.common.role).toBe("button.play");
    expect(play?.common.write).toBe(true);
    expect(play?.common.read).toBe(false);
  });

  test("maps main-zone functions to top-level states", () => {
    expect(ids(rxA2070)).toEqual(expect.arrayContaining(["power", "volume", "mute", "soundProgram", "input"]));
  });

  // A zone without its own volume has no maximum either (RX-A2070 zone 4; audit 2026-09-24, C10).
  test("the maximum volume exists only for a zone that has a volume", () => {
    const withVolume = mapYxcToObjects({ zones: [{ id: "main", funcs: ["power", "volume"], inputs: [] }], media: [] });
    expect(withVolume.map(o => o.id)).toContain("advanced.maxVolume");
    const without = mapYxcToObjects({ zones: [{ id: "main", funcs: ["power"], inputs: [] }], media: [] });
    expect(without.map(o => o.id)).not.toContain("advanced.maxVolume");
    expect(without.map(o => o.id)).toContain("multiroom.group.streamingEnabled");
    const a2070 = ids(rxA2070);
    expect(a2070).toContain("multiroom.zone2.advanced.maxVolume");
    expect(a2070).not.toContain("multiroom.zone4.advanced.maxVolume");
  });

  test("creates intermediate channel objects for dotted amp catalog state IDs", () => {
    const objs = mapYxcToObjects({ zones: [{ id: "main", funcs: ["power", "volume"], inputs: [] }], media: [] });
    const ids = objs.map(o => o.id);
    expect(ids).toContain("advanced");
    expect(objs.find(o => o.id === "advanced")?.type).toBe("channel");
    expect(englishName(objs.find(o => o.id === "advanced"))).toBe("Advanced");
    expect(ids.indexOf("advanced")).toBeLessThan(ids.indexOf("advanced.maxVolume"));
  });

  test("creates the sound channel when sound.* states exist", () => {
    const objs = mapYxcToObjects({ zones: [{ id: "main", funcs: ["power", "equalizer"], inputs: [] }], media: [] });
    const ids = objs.map(o => o.id);
    expect(ids).toContain("sound");
    expect(objs.find(o => o.id === "sound")?.type).toBe("channel");
    expect(englishName(objs.find(o => o.id === "sound"))).toBe("Sound");
    expect(ids.indexOf("sound")).toBeLessThan(ids.indexOf("sound.equalizer.low"));
  });

  test("creates zone-prefixed intermediate channels for additional zones", () => {
    const objs = mapYxcToObjects({
      zones: [
        { id: "main", funcs: ["power"], inputs: [] },
        { id: "zone2", funcs: ["power", "volume", "equalizer"], inputs: [] },
      ],
      media: [],
    });
    const ids = objs.map(o => o.id);
    expect(ids).toContain("multiroom.zone2.sound");
    expect(englishName(objs.find(o => o.id === "multiroom.zone2.sound"))).toBe("Sound");
    expect(ids).toContain("multiroom.zone2.advanced");
  });

  test("maps an additional zone as a channel with its own states", () => {
    const list = ids(rxA2070);
    expect(list).toContain("multiroom.zone2");
    expect(list).toContain("multiroom.zone2.power");
  });

  test("a MusicCast speaker has main states but no second zone", () => {
    const list = ids(wx10);
    expect(list).toContain("power");
    expect(list).not.toContain("multiroom.zone2");
  });

  test("adds an input state only when the zone actually has inputs", () => {
    const caps = { zones: [{ id: "main", funcs: ["power"], inputs: [] }], media: [] };
    expect(mapYxcToObjects(caps).map(o => o.id)).not.toContain("input");
  });

  test("power is a writable boolean with a power role", () => {
    const power = mapYxcToObjects(parseYxcFeatures(rxA2070)).find(o => o.id === "power");
    expect(power?.common.type).toBe("boolean");
    expect(power?.common.role).toBe("switch.power");
    expect(power?.common.write).toBe(true);
  });

  // The RX-A2070 declares `actual_volume_db`, so its volume datapoint carries the scale the
  // receiver itself shows — decibels — rather than the raw 0…161 step count MusicCast uses on
  // the wire. The raw scale is a protocol detail; what the device displays is the truth.
  //
  // The bounds are the zone's OWN declared min and max for that scale, as it sent them.
  test("the volume state carries the display scale on a device that declares one", () => {
    const vol = mapYxcToObjects(parseYxcFeatures(rxA2070)).find(o => o.id === "volume");
    expect(vol?.common.min).toBe(-80.5);
    expect(vol?.common.max).toBe(16.5);
    expect(vol?.common.step).toBe(0.5);
    expect(vol?.common.unit).toBe("dB");
  });

  // A speaker reports no display scale at all — there is nothing to follow, so the device's own
  // step range stands, exactly as before, and without a unit the adapter cannot justify.
  test("the volume state keeps the raw device range where no display scale is declared", () => {
    const vol = mapYxcToObjects(parseYxcFeatures(wx10)).find(o => o.id === "volume");
    expect(vol?.common.min).toBe(0);
    expect(vol?.common.max).toBe(60);
    expect(vol?.common.step).toBe(1);
    expect(vol?.common.unit).toBeUndefined();
  });
});

describe("mapYxcToObjects tree hygiene", () => {
  test("a zone that advertises no function and no input gets no tree at all", () => {
    // Every entry set contains the "always" status fields, so without this check a
    // zone the device merely lists (a disabled Zone 4) would get a full datapoint
    // tree that never carries a value.
    const objs = mapYxcToObjects({
      zones: [
        { id: "main", funcs: ["power"], inputs: [] },
        { id: "zone4", funcs: [], inputs: [] },
      ],
      media: [],
    });
    const idList = objs.map(o => o.id);
    expect(idList.some(id => id.startsWith("multiroom.zone4"))).toBe(false);
    expect(idList).toContain("power");
  });

  test("the always status fields alone create no zone — also not the main zone", () => {
    // The only "always" entry left (multiroom.group.streamingEnabled) belongs to the main zone, so the zone 4 case
    // above no longer reaches the rule: a main zone that advertises nothing must not stand up for that one field.
    const objs = mapYxcToObjects({
      zones: [{ id: "main", funcs: [], inputs: [] }],
      media: [],
    });
    expect(objs.map(o => o.id)).toEqual([]);
  });

  test("a zone that offers only inputs still gets its tree", () => {
    const objs = mapYxcToObjects({
      zones: [
        { id: "main", funcs: ["power"], inputs: [] },
        { id: "zone2", funcs: [], inputs: ["hdmi1"] },
      ],
      media: [],
    });
    expect(objs.map(o => o.id)).toContain("multiroom.zone2.input");
  });

  test("creates every channel exactly once, however many zones or blocks need it", () => {
    // equalizer + signal_info both hang under `sound`, cursor brings `remote`: the
    // block helpers must meet channels the per-state loop already created.
    const objs = mapYxcToObjects({
      zones: [
        { id: "main", funcs: ["power", "equalizer", "signal_info", "cursor"], inputs: [] },
        { id: "zone2", funcs: ["power", "equalizer", "signal_info", "cursor"], inputs: [] },
        { id: "zone3", funcs: ["power", "equalizer", "signal_info"], inputs: [] },
      ],
      media: [],
      hasDistribution: true,
    });
    const channels = objs.filter(o => o.type === "channel").map(o => o.id);
    // A duplicate channel definition is a second write of the same object on every
    // start — and the later one wins, so a name can silently change.
    expect(new Set(channels).size).toBe(channels.length);
    expect(channels).toContain("multiroom");
    // The MusicCast-Link states live in their own folder so the tree itself says
    // what the scope is: directly under multiroom = whole device, group = the link.
    expect(channels).toContain("multiroom.group");
    expect(objs.some(o => o.id === "multiroom.group.role")).toBe(true);
  });

  test("device-reported value lists become dropdowns on their states", () => {
    const objs = mapYxcToObjects(parseYxcFeatures(rxA2070));
    const common = (id: string): Record<string, unknown> | undefined => objs.find(o => o.id === id)?.common;
    expect(common("input")?.states).toMatchObject({ av1: "AV1", airplay: "AirPlay" });
    expect(common("soundProgram")?.states).toMatchObject({ munich: "munich" });
    expect(common("sound.toneMode")?.states).toEqual({ manual: "manual" });
  });

  test("netusb gets the favourites/recently-played lists and the recall-by-number states", () => {
    const objs = mapYxcToObjects({ zones: [{ id: "main", funcs: ["power"], inputs: [] }], media: ["netusb"] });
    const byId = new Map(objs.map(o => [o.id, o]));
    expect(byId.get("player.netPlayer.presets")?.common.write).toBe(false);
    expect(byId.get("player.netPlayer.recent")?.common.write).toBe(false);
    expect(byId.get("player.netPlayer.recallRecent")?.common.write).toBe(true);
    // The playing source is shown on the flat block (read-only); netPlayer.source is gone.
    expect(byId.get("player.source")?.common.write).toBe(false);
    expect(byId.has("player.netPlayer.source")).toBe(false);
  });

  // Every capture declares netusb preset.num / recent_info.num = 40 (Basic §4.2): the recall
  // datapoints carry that as their upper bound instead of staying open (audit 2026-09-24, C16).
  test("the recall-by-number datapoints carry the slot count the device declares", () => {
    const objs = mapYxcToObjects(parseYxcFeatures(wx10));
    const byId = new Map(objs.map(o => [o.id, o]));
    expect(byId.get("player.netPlayer.preset")?.common.max).toBe(40);
    expect(byId.get("player.netPlayer.recallRecent")?.common.max).toBe(40);
  });

  // Basic §5.1/§5.4: sleep takes 0/30/60/90/120 — the dropdown offers them (a hint, not a gate).
  test("the sleep timer offers the five values the specification declares, in the words YNCA and XML use", () => {
    const sleep = mapYxcToObjects(parseYxcFeatures(rxA2070)).find(o => o.id === "sleep");
    expect(sleep?.common).toMatchObject({ type: "string", role: "text" });
    expect(sleep?.common.states).toEqual({
      Off: "Off",
      "30 min": "30 min",
      "60 min": "60 min",
      "90 min": "90 min",
      "120 min": "120 min",
    });
  });

  test("a sleep value is written as minutes, from a word of the list or a number (krobi 2026-10-05)", () => {
    expect(sleepMinutes("Off")).toBe(0);
    expect(sleepMinutes("90 min")).toBe(90);
    expect(sleepMinutes("30")).toBe(30);
    expect(sleepMinutes("soon")).toBeUndefined();
    expect(yxcWrite("sleep", "soon").dropped).toBe('"soon" is no value of sleep');
  });

  test("the cd player carries track number, totals, disc time and drive status", () => {
    const objs = mapYxcToObjects({ zones: [{ id: "main", funcs: ["power"], inputs: [] }], media: ["cd"] });
    const ids = objs.map(o => o.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        "player.cd.trackNumber",
        "player.cd.totalTracks",
        "player.cd.discTime",
        "player.cd.deviceStatus",
      ]),
    );
  });

  test("the tuner gets the preset surface: recall, up/down, stored lists, tuned/audio mode", () => {
    const objs = mapYxcToObjects(parseYxcFeatures(isx18d));
    const byId = new Map(objs.map(o => [o.id, o]));
    expect(byId.get("tuner.preset")?.common.write).toBe(true);
    expect(byId.get("tuner.preset")?.common.max).toBe(30); // the ISX-18D's slot count
    expect(byId.get("tuner.presetUp")?.common.role).toBe("button");
    expect(byId.get("tuner.presetDown")?.common.role).toBe("button");
    expect(byId.get("tuner.presets")?.common.role).toBe("json");
    expect(byId.get("tuner.tuned")?.common.write).toBe(false);
    expect(byId.get("tuner.band")?.common.states).toEqual({ fm: "fm", dab: "dab" });
  });

  test("a DAB tuner gets the tuner.dab detail channel on the YNCA-shared ids", () => {
    const ids = mapYxcToObjects(parseYxcFeatures(isx18d)).map(o => o.id);
    expect(ids).toEqual(
      expect.arrayContaining(["tuner.dab", "tuner.dab.serviceLabel", "tuner.dab.ensembleLabel", "tuner.dab.dls"]),
    );
  });

  test("a clock device gets the clock/alarm block, the settings the specification sets writable; others none", () => {
    const withClock = mapYxcToObjects(parseYxcFeatures(isx18d));
    const ids = withClock.map(o => o.id);
    expect(ids).toEqual(
      expect.arrayContaining(["clock", "clock.autoSync", "clock.alarm.on", "clock.alarm.oneday.time"]),
    );
    // YXC Basic Rev 1.10 §9.2/§9.4/§9.5 (audit 2026-09-29, C38): switches, volume, mode, repeat and each
    // day's enable/time/beep are written; what an alarm plays stays read-only.
    const writable = withClock
      .filter(o => o.type === "state" && o.id.startsWith("clock.") && o.common.write)
      .map(o => o.id);
    expect(writable.sort()).toEqual(
      [
        "clock.alarm.mode",
        "clock.alarm.on",
        "clock.alarm.oneday.beep",
        "clock.alarm.oneday.enable",
        "clock.alarm.oneday.time",
        "clock.alarm.repeat",
        "clock.alarm.volume",
        "clock.autoSync",
        "clock.format",
      ].filter(id => ids.includes(id)),
    );
    // The device's own texts: `text`, never the fallback role `state`. No inventory device has an alarm clock.
    const roles = Object.fromEntries(withClock.map(o => [o.id, o.common.role]));
    for (const id of ["playbackType", "resumeInput", "presetType", "presetInput", "presetName", "presetBand"]) {
      expect(roles[`clock.alarm.oneday.${id}`], id).toBe("text");
    }
    // The one-day-only ISX gets no weekly day channels.
    expect(ids).not.toContain("clock.alarm.monday");
    expect(mapYxcToObjects(parseYxcFeatures(rxA2070)).map(o => o.id)).not.toContain("clock");
  });

  // The clock block's func_list decides (YXC Basic §4.2): the ISX-18D declares `format`, the WX-021
  // `snooze` — neither both (audit 2026-09-29, C35/C42).
  test("the time format and the snooze flag exist only where the clock block declares them", () => {
    const isx = mapYxcToObjects(parseYxcFeatures(isx18d)).map(o => o.id);
    expect(isx).toContain("clock.format");
    expect(isx).not.toContain("clock.alarm.oneday.snooze");
    const wx = mapYxcToObjects(parseYxcFeatures(wx21)).map(o => o.id);
    expect(wx).not.toContain("clock.format");
    expect(wx).toContain("clock.alarm.oneday.snooze");
    expect(wx).toEqual(expect.arrayContaining(["clock.alarm.oneday.presetName", "clock.alarm.oneday.presetFrequency"]));
  });

  test("the alarm volume carries the device's reported range", () => {
    const objs = mapYxcToObjects(parseYxcFeatures(isx18d));
    const volume = objs.find(o => o.id === "clock.alarm.volume");
    expect(volume?.common.min).toBe(5);
    expect(volume?.common.max).toBe(60);
    expect(volume?.common.step).toBe(1);
  });
});

describe("scene / remote / signal / netusb-list objects (RX-V6A getFeatures shape)", () => {
  const caps = {
    zones: [
      {
        id: "main",
        funcs: ["power", "scene", "cursor", "menu", "signal_info"],
        inputs: ["hdmi1"],
        sceneNum: 8,
      },
      { id: "zone2", funcs: ["power", "scene"], inputs: ["hdmi1"], sceneNum: 8 },
    ],
    media: ["netusb"],
    netusbFuncs: ["mc_playlist", "play_queue", "recent_info"],
  };

  test("scene.recall exists per declaring zone with the device's scene count as max", () => {
    const objs = mapYxcToObjects(caps);
    const main = objs.find(o => o.id === "scene.recall");
    expect(main?.common.write).toBe(true);
    expect(main?.common.max).toBe(8);
    expect(objs.map(o => o.id)).toContain("multiroom.zone2.scene.recall");
  });

  test("the on-screen remote carries the device-verified vocabularies as dropdowns", () => {
    const objs = mapYxcToObjects(caps);
    const cursor = objs.find(o => o.id === "remote.cursor");
    expect(Object.keys(cursor?.common.states ?? {})).toEqual(["up", "down", "left", "right", "select", "return"]);
    const menu = objs.find(o => o.id === "remote.menu");
    expect(Object.keys(menu?.common.states ?? {})).toEqual([
      "on_screen",
      "top_menu",
      "menu",
      "option",
      "display",
      "home",
    ]);
    // Zone 2 declared neither — no remote states there.
    expect(objs.map(o => o.id)).not.toContain("multiroom.zone2.remote.cursor");
  });

  test("signal-info states exist only for declaring zones; playlists/queue only when declared", () => {
    const objs = mapYxcToObjects(caps).map(o => o.id);
    expect(objs).toContain("sound.signal.format");
    expect(objs).not.toContain("multiroom.zone2.sound.signal.format");
    expect(objs).toContain("player.netPlayer.playlists");
    expect(objs).toContain("player.netPlayer.queue");
    const bare = mapYxcToObjects({
      zones: [{ id: "main", funcs: ["power"], inputs: ["hdmi1"] }],
      media: ["netusb"],
    }).map(o => o.id);
    expect(bare).not.toContain("scene.recall");
    expect(bare).not.toContain("remote.cursor");
    expect(bare).not.toContain("player.netPlayer.playlists");
    expect(bare).not.toContain("player.netPlayer.queue");
  });
});

describe("the device's own lists are DECLARED, and the words it reports are always selectable (2026-09-09)", () => {
  test("the zone's input list and value lists carry the declared mark (#619)", () => {
    const objs = mapYxcToObjects({
      zones: [
        {
          id: "main",
          funcs: ["power", "sound_program"],
          inputs: ["hdmi1", "net_radio"],
          valueLists: { soundProgram: ["standard", "munich"] },
        },
      ],
      media: [],
    });
    const input = objs.find(o => o.id === "input");
    expect(input?.common.states).toEqual({ hdmi1: "HDMI1", net_radio: "NET RADIO" });
    expect(input?.declaredStates).toBe(true);
    expect(objs.find(o => o.id === "soundProgram")?.declaredStates).toBe(true);
    // A state without a device list is not declared.
    expect(objs.find(o => o.id === "power")?.declaredStates).toBeUndefined();
  });

  test("remote.menu and remote.cursor offer exactly the words this zone declares, not the shared maximum", () => {
    const objs = mapYxcToObjects({
      zones: [
        {
          id: "main",
          funcs: ["power", "cursor", "menu"],
          inputs: [],
          valueLists: { "remote.cursor": ["up", "down", "select", "return"], "remote.menu": ["on_screen", "menu"] },
        },
      ],
      media: [],
    });
    expect(Object.keys(objs.find(o => o.id === "remote.menu")?.common.states ?? {})).toEqual(["on_screen", "menu"]);
    expect(Object.keys(objs.find(o => o.id === "remote.cursor")?.common.states ?? {})).toEqual([
      "up",
      "down",
      "select",
      "return",
    ]);
    expect(objs.find(o => o.id === "remote.menu")?.declaredStates).toBe(true);
    expect(objs.find(o => o.id === "remote.cursor")?.declaredStates).toBe(true);
  });

  test("a zone with cursor/menu but no lists keeps the shared vocabulary as the dropdown, undeclared", () => {
    const objs = mapYxcToObjects({
      zones: [{ id: "main", funcs: ["power", "cursor", "menu"], inputs: [] }],
      media: [],
    });
    expect(Object.keys(objs.find(o => o.id === "remote.menu")?.common.states ?? {})).toEqual([...YXC_MENU_VALUES]);
    expect(objs.find(o => o.id === "remote.menu")?.declaredStates).toBeUndefined();
  });

  test("the value a zone reports right now joins its declared list (RX-A2070: tone mode 'auto' against a list of 'manual')", () => {
    const objs = mapYxcToObjects(
      {
        zones: [
          {
            id: "main",
            funcs: ["power", "tone_control"],
            inputs: ["hdmi1"],
            valueLists: { "sound.toneMode": ["manual"] },
          },
        ],
        media: [],
      },
      { main: { "sound.toneMode": "auto", input: "av1" } },
    );
    expect(objs.find(o => o.id === "sound.toneMode")?.common.states).toEqual({ manual: "manual", auto: "auto" });
    expect(objs.find(o => o.id === "input")?.common.states).toEqual({ hdmi1: "HDMI1", av1: "AV1" });
    // Still the device's declaration — what it reports is as good as what it lists.
    expect(objs.find(o => o.id === "sound.toneMode")?.declaredStates).toBe(true);
  });

  test("tuner.frequency carries the envelope of the declared band ranges, without a step", () => {
    const objs = mapYxcToObjects({
      zones: [{ id: "main", funcs: ["power"], inputs: [] }],
      media: ["tuner"],
      tuner: {
        bands: ["fm", "am"],
        funcs: ["fm", "am", "rds"],
        presetType: "common",
        ranges: { fm: { min: 87500, max: 108000, step: 50 }, am: { min: 531, max: 1611, step: 9 } },
      },
    });
    const freq = objs.find(o => o.id === "tuner.frequency")?.common;
    expect(freq?.min).toBe(531);
    expect(freq?.max).toBe(108000);
    // FM steps 50 kHz (200 in the US), AM 9 or 10 — one datapoint for every band can carry the
    // envelope, not a step.
    expect(freq?.step).toBeUndefined();
  });

  test("a band the device declares without a range leaves the frequency unbounded", () => {
    // What every DAB receiver in the captures does: `func_list` lists dab, `range_step` covers
    // fm alone — and getPlayInfo then reports 180064 kHz from the DAB band into this datapoint.
    // Taking the FM envelope there put the device's own value outside its own bounds.
    const objs = mapYxcToObjects({
      zones: [{ id: "main", funcs: ["power"], inputs: [] }],
      media: ["tuner"],
      tuner: {
        bands: ["fm", "dab"],
        funcs: ["fm", "rds", "dab"],
        presetType: "separate",
        ranges: { fm: { min: 87500, max: 108000, step: 50 } },
      },
    });
    const freq = objs.find(o => o.id === "tuner.frequency")?.common;
    expect(freq?.min).toBeUndefined();
    expect(freq?.max).toBeUndefined();
  });

  test("a tuner without declared ranges keeps an unbounded frequency", () => {
    const objs = mapYxcToObjects({
      zones: [{ id: "main", funcs: ["power"], inputs: [] }],
      media: ["tuner"],
      tuner: { bands: ["fm"], funcs: ["fm"], presetType: "common" },
    });
    const freq = objs.find(o => o.id === "tuner.frequency")?.common;
    expect(freq?.min).toBeUndefined();
    expect(freq?.max).toBeUndefined();
  });

  test("a zone declaring surround_ai gets the Surround:AI switch under the YNCA id", () => {
    const objs = mapYxcToObjects({ zones: [{ id: "main", funcs: ["power", "surround_ai"], inputs: [] }], media: [] });
    const ai = objs.find(o => o.id === "sound.surroundAI");
    expect(ai?.common).toMatchObject({ type: "boolean", role: "switch", write: true });
    expect(
      mapYxcToObjects({ zones: [{ id: "main", funcs: ["power"], inputs: [] }], media: [] }).map(o => o.id),
    ).not.toContain("sound.surroundAI");
  });

  test("a zone declaring the Auro-3D settings gets them with its own lists and range, another zone none", () => {
    const caps = parseYxcFeatures({
      zone: [
        {
          id: "main",
          func_list: ["power", "auro_3d_listening_mode", "auro_matic_preset", "auro_matic_strength"],
          auro_3d_listening_mode_list: ["native", "surround", "auro_3d"],
          auro_matic_preset_list: ["small", "movie"],
          range_step: [{ id: "auro_matic_strength", min: 0, max: 15, step: 1 }],
        },
        { id: "zone2", func_list: ["power"] },
      ],
    });
    const objs = mapYxcToObjects(caps);
    const common = (id: string): unknown => objs.find(o => o.id === id)?.common;
    expect(common("sound.auro3dMode")).toMatchObject({
      write: true,
      states: { native: "native", surround: "surround", auro_3d: "auro_3d" },
    });
    expect(common("sound.auroMaticPreset")).toMatchObject({ states: { small: "small", movie: "movie" } });
    expect(common("sound.auroMaticStrength")).toMatchObject({ role: "level", min: 0, max: 15, step: 1 });
    expect(objs.filter(o => o.id.includes("zone2") && o.id.includes("auro"))).toEqual([]);
  });

  // `volume` carries the scale the device is CURRENTLY displaying — `actual_volume.value` is
  // reported in the form named by `actual_volume.mode`, not always in dB (measured on an RX-V6A
  // 2026-09-09: mode "numeric", value 36 against a datapoint declared -80.5…16.5 dB, which made
  // js-controller warn on every poll). Unit and bounds therefore follow the reported mode; the
  // NAME stays "Volume" in both, only the explanation says which scale is on screen.
  const volumeZone = {
    id: "main",
    funcs: ["power", "volume", "actual_volume"],
    inputs: [],
    ranges: {
      volume: { min: 0, max: 161, step: 1 },
      actual_volume_db: { min: -80.5, max: 16.5, step: 0.5 },
      actual_volume_numeric: { min: 0, max: 97, step: 0.5 },
    },
  };

  test("volume follows the numeric scale while the device displays numbers", () => {
    const objs = mapYxcToObjects({ zones: [volumeZone], media: [] }, { main: { actualVolumeMode: "numeric" } });
    const vol = objs.find(o => o.id === "volume")?.common;
    expect(vol?.min).toBe(0);
    expect(vol?.max).toBe(97);
    expect(vol?.step).toBe(0.5);
    expect(vol?.unit).toBe("");
  });

  test("volume keeps decibels while the device displays dB", () => {
    const objs = mapYxcToObjects({ zones: [volumeZone], media: [] }, { main: { actualVolumeMode: "db" } });
    const vol = objs.find(o => o.id === "volume")?.common;
    expect(vol?.min).toBe(-80.5);
    expect(vol?.max).toBe(16.5);
    expect(vol?.unit).toBe("dB");
  });

  // Both scales declared, none reported: the envelope of the two. Leaving the bounds out instead
  // would let an EXISTING installation keep the decibel bounds for ever — `extendObject` merges,
  // and a field the new picture no longer carries survives (measured by the upgrade suite).
  test("an unreported mode spans both scales rather than guessing decibels", () => {
    const objs = mapYxcToObjects({ zones: [volumeZone], media: [] });
    const vol = objs.find(o => o.id === "volume")?.common;
    expect(vol?.min).toBe(-80.5);
    expect(vol?.max).toBe(97);
    expect(vol?.unit).toBe("");
  });

  // A zone that declares only one scale cannot display any other — its status need not say so.
  test("a zone that declares only decibels keeps them, reported mode or not", () => {
    const dbOnly = {
      ...volumeZone,
      ranges: { volume: { min: 0, max: 161, step: 1 }, actual_volume_db: { min: -80.5, max: 16.5, step: 0.5 } },
    };
    for (const current of [undefined, { main: { actualVolumeMode: "db" } }]) {
      const objs = mapYxcToObjects({ zones: [dbOnly], media: [] }, current);
      const vol = objs.find(o => o.id === "volume")?.common;
      expect(vol?.min).toBe(-80.5);
      expect(vol?.max).toBe(16.5);
      expect(vol?.unit).toBe("dB");
    }
  });

  // The two steps are the DEVICE'S, so the conversion has to use both. Every captured receiver
  // counts its raw scale in ones, which makes a dropped `rawStep` invisible on the fixtures — but
  // the number comes from the zone's own `range_step`, and nothing says the next generation keeps
  // it. Round-tripping every step of a coarser scale measures it.
  test("the conversion uses the raw step the zone declares, not an assumed one", () => {
    const coarse = {
      id: "main",
      funcs: ["volume"],
      inputs: [],
      ranges: { volume: { min: 0, max: 80, step: 2 }, actual_volume_db: { min: -80.5, max: 16.5, step: 0.5 } },
    };
    const scale = volumeScaleOf(coarse, "db");
    expect(scale).toBeDefined();
    for (let raw = 0; raw <= 80; raw += 2) {
      expect(rawVolumeFor(scale!, shownVolumeFor(scale!, raw)), `raw ${raw}`).toBe(raw);
    }
    // And a value BETWEEN two of the device's steps lands on one of them, never in between:
    // on this scale one step is 0.5 dB, so -80.3 and -80.2 sit either side of the midpoint.
    expect(rawVolumeFor(scale!, -80.3)).toBe(0);
    expect(rawVolumeFor(scale!, -80.2)).toBe(2);
  });

  // Zones differ, and each carries its own declaration: an RX-V685 declares 16.5 dB for main and
  // 10.0 for zone 2 against the same raw range. The bounds follow the zone, never a device-wide
  // assumption.
  test("each zone carries the bounds IT declares", () => {
    const quieterZone2 = {
      zones: [
        volumeZone,
        {
          ...volumeZone,
          id: "zone2",
          ranges: { ...volumeZone.ranges, actual_volume_db: { min: -80.5, max: 10, step: 0.5 } },
        },
      ],
      media: [],
    };
    const objs = mapYxcToObjects(quieterZone2, { main: { actualVolumeMode: "db" }, zone2: { actualVolumeMode: "db" } });
    expect(objs.find(o => o.id === "volume")?.common.max).toBe(16.5);
    expect(objs.find(o => o.id === "multiroom.zone2.volume")?.common.max).toBe(10);
  });
});

describe("value lists for the words MusicCast reports (readable values, 2026-09-30)", () => {
  const common = (objs: ReturnType<typeof mapYxcToObjects>, id: string): Record<string, unknown> | undefined =>
    objs.find(o => o.id === id)?.common;

  test("the tuner's audio mode and the DAB status and category carry every value the spec declares", () => {
    const objs = mapYxcToObjects({
      zones: [{ id: "main", funcs: ["power"], inputs: [] }],
      media: ["tuner"],
      tuner: { bands: ["fm", "dab"], funcs: ["fm", "dab"], presetType: "separate" },
    });
    expect(Object.keys(common(objs, "tuner.audioMode")?.states as object)).toEqual(["mono", "stereo"]);
    expect(Object.keys(common(objs, "tuner.dab.status")?.states as object)).toEqual([
      "not_ready",
      "initial_scan",
      "tune_aid",
      "ready",
    ]);
    expect(common(objs, "tuner.dab.status")?.role).toBe("text");
    expect(Object.keys(common(objs, "tuner.dab.category")?.states as object)).toEqual(["primary", "secondary"]);
    // A text field of the same block stays a text without a list.
    expect(common(objs, "tuner.dab.serviceLabel")?.states).toBeUndefined();
  });

  test("the group's role and server zone carry their lists", () => {
    const objs = mapYxcToObjects({
      zones: [{ id: "main", funcs: ["power"], inputs: [] }],
      media: [],
      hasDistribution: true,
    });
    expect(Object.keys(common(objs, "multiroom.group.role")?.states as object)).toEqual(["server", "client", "none"]);
    expect(Object.keys(common(objs, "multiroom.group.serverZone")?.states as object)).toEqual([
      "main",
      "zone2",
      "zone3",
      "zone4",
    ]);
    expect(common(objs, "multiroom.group.serverZone")?.role).toBe("text");
    expect(common(objs, "multiroom.group.role")?.role).toBe("text");
    expect(common(objs, "multiroom.group.id")?.states).toBeUndefined();
  });

  test("a slot a user writes is a readable level, and the station search explains itself", () => {
    const objs = mapYxcToObjects({
      zones: [{ id: "main", funcs: ["power"], inputs: [] }],
      media: ["tuner"],
      tuner: { bands: ["fm"], funcs: ["fm"], presetType: "common" },
    });
    // repochecker E1010: a `level` is readable.
    expect(common(objs, "tuner.presetSave")).toMatchObject({ role: "level", read: true, write: true });
    expect(common(objs, "tuner.searchUp")?.desc).toBeDefined();
    expect(common(objs, "tuner.searchDown")?.desc).toBeDefined();
  });
});

// A zone that cannot select a media player's input has nothing to show in a "now playing" block (review 2026-10-05,
// A48; Y-23) — the review's proof: RX-A2070 zone 4 (AV1–AV7, V-AUX) carried 20 such datapoints.
describe("a player block only where the zone can play a media source (A48)", () => {
  test("RX-A2070: zone 4 gets no player block; main, zone 2 and zone 3 keep theirs", () => {
    const caps = parseYxcFeatures(rxA2070v287);
    expect(caps.zones.find(zone => zone.id === "zone4")?.inputs).toEqual([
      "av1",
      "av2",
      "av3",
      "av4",
      "av5",
      "av6",
      "av7",
      "v_aux",
    ]);
    const objectIds = mapYxcToObjects(caps).map(o => o.id);
    expect(objectIds.filter(id => id.startsWith("multiroom.zone4.player"))).toEqual([]);
    expect(objectIds).toEqual(
      expect.arrayContaining(["player.playback", "multiroom.zone2.player.playback", "multiroom.zone3.player.playback"]),
    );
    // The zone itself stays — power, volume, input.
    expect(objectIds).toEqual(expect.arrayContaining(["multiroom.zone4.power", "multiroom.zone4.input"]));
    expect(playerZones(caps)).toEqual(["main", "zone2", "zone3"]);
  });

  test("the inputs' play info types decide: netusb and cd feed a block, tuner and none do not", () => {
    const zones = [
      { id: "main", funcs: ["power"], inputs: ["net_radio", "hdmi1"] },
      { id: "zone2", funcs: ["power"], inputs: ["cd"] },
      { id: "zone3", funcs: ["power"], inputs: ["tuner", "main_sync"] },
    ];
    const playInfoTypes = { net_radio: "netusb", hdmi1: "none", cd: "cd", tuner: "tuner", main_sync: "none" };
    expect(playerZones({ zones, media: ["netusb", "cd", "tuner"], playInfoTypes })).toEqual(["main", "zone2"]);
    // Without a media player no zone has a block.
    expect(playerZones({ zones, media: ["tuner"], playInfoTypes })).toEqual([]);
  });

  test("a device that declares no play info types (a memory of an earlier release) keeps a block on every zone", () => {
    const zones = [
      { id: "main", funcs: ["power"], inputs: [] },
      { id: "zone2", funcs: ["power"], inputs: ["av1"] },
    ];
    expect(playerZones({ zones, media: ["netusb"] })).toEqual(["main", "zone2"]);
  });
});

describe("the CD drive of a CD receiver", () => {
  test("the CD-NT670D gets its drive's datapoints and plays it through the main zone's block", () => {
    const caps = parseYxcFeatures(cdNt670d);
    const objectIds = mapYxcToObjects(caps).map(o => o.id);
    expect(objectIds).toEqual(
      expect.arrayContaining([
        "player.cd",
        "player.cd.tray",
        "player.cd.trackSelect",
        "player.cd.trackNumber",
        "player.cd.totalTracks",
        "player.cd.discTime",
        "player.cd.deviceStatus",
        "player.playback",
      ]),
    );
    expect(playerZones(caps)).toEqual(["main"]);
  });
});

// krobi 2026-10-05: names the user gives in the receiver follow a rename while the adapter runs (Y-25); `liveLabels`
// marks the lists whose labels are such names.
describe("the user-named dropdowns", () => {
  const zones = [
    {
      id: "main",
      funcs: ["power", "sound_program"],
      inputs: ["hdmi1", "net_radio"],
      valueLists: { soundProgram: ["munich", "straight"] },
    },
    { id: "zone2", funcs: ["power"], inputs: ["hdmi1"] },
  ];
  const names = { inputs: { hdmi1: "Apple TV" }, soundPrograms: { munich: "Concert" } };

  test("the inputs and the sound programs carry liveLabels where getNameText answered", () => {
    const objects = mapYxcToObjects({ zones, media: [], names });
    const input = objects.find(o => o.id === "input");
    expect(input?.common.states).toEqual({ hdmi1: "Apple TV", net_radio: "NET RADIO" });
    expect(input?.liveLabels).toBe(true);
    expect(objects.find(o => o.id === "soundProgram")?.liveLabels).toBe(true);
    // No other list follows the device's labels.
    expect(objects.filter(o => o.liveLabels).map(o => o.id)).toEqual([
      "input",
      "soundProgram",
      "multiroom.zone2.input",
    ]);
  });

  test("without getNameText's answer the classic spellings must not overwrite the user's names", () => {
    expect(mapYxcToObjects({ zones, media: [] }).filter(o => o.liveLabels)).toEqual([]);
  });

  test("a rename rebuilds the zone's two dropdowns alone, the reported value selectable", () => {
    const capabilities = { zones, media: [], names };
    const dropdowns = zoneNameDropdowns(capabilities, "main", { input: "tv" });
    expect(dropdowns.map(o => o.id)).toEqual(["input", "soundProgram"]);
    expect(dropdowns[0].common.states).toEqual({ hdmi1: "Apple TV", net_radio: "NET RADIO", tv: "TV" });
    expect(zoneNameDropdowns(capabilities, "zone2").map(o => o.id)).toEqual(["multiroom.zone2.input"]);
    expect(zoneNameDropdowns(capabilities, "zone3")).toEqual([]);
    // The same objects the whole tree carries.
    expect(zoneNameDropdowns(capabilities, "main")).toEqual(
      mapYxcToObjects(capabilities).filter(o => o.id === "input" || o.id === "soundProgram"),
    );
  });
});
