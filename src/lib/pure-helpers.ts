import type { DeviceRecord } from "./types";
import { ANY_ZONE_PREFIX } from "./catalog/zones";
import type { DiscoveredDevice } from "./discovery";
import { contradicts, mergeIdentity, sameDevice } from "./device-identity";
import { comesFrom, deviceIdFor, idSegment, RESERVED_DEVICE_IDS } from "./device-id";
import { isIPv4 } from "./network-interfaces";

/** One row of the instance's device table (`native.devices`). */
export interface DeviceRow {
  /** The object id, stored since 3.0.0 — a row without one carries the id 2.x derived from its name. */
  id?: string;
  /** The name the row was typed with (2.x), the address (the 0.5.4 migration), or the id itself. */
  name?: string;
  /** The device address. */
  ip: string;
}

/**
 * True when a raw config row carries a non-empty ip (the name is optional — a row
 * with an ip but no name is valid and falls back to the ip as its id, so a device
 * is never silently dropped just because its name was left blank).
 *
 * @param entry a raw config row from the admin device table
 * @returns whether the row is a valid configured device
 */
function isConfiguredDevice(entry: unknown): entry is DeviceRow {
  if (typeof entry !== "object" || entry === null) {
    return false;
  }
  const candidate = entry as { id?: unknown; name?: unknown; ip?: unknown };
  return (
    typeof candidate.ip === "string" &&
    candidate.ip.length > 0 &&
    (candidate.name === undefined || typeof candidate.name === "string") &&
    (candidate.id === undefined || typeof candidate.id === "string")
  );
}

/**
 * The 2.x id rule: every character outside `A-Z a-z 0-9 - _` became an underscore ("Büro" →
 * `B_ro`). Kept for exactly one purpose — reading the id of a table row written before 3.0.0,
 * which stored no id and had it derived from its name on every start.
 *
 * @param raw the raw string (e.g. a device name)
 * @returns the string with id-unsafe characters replaced by underscores
 */
export function sanitizeId(raw: string): string {
  return raw.replace(/[^A-Za-z0-9\-_]/g, "_");
}

/** What a stored id may look like — anything else in a hand-edited table is not an id. */
const STORED_ID = /^[A-Za-z0-9\-_]+$/;

/**
 * The object id of a table row: the one it stores (3.0.0), or the one 2.x derived from its name,
 * or from its address when the name was left blank. The id is never derived again once a row
 * carries it — a rename, a new address or a new id rule leaves the tree where it is.
 *
 * @param row the table row
 * @param row.id the stored id, if any
 * @param row.name the name the row was typed with
 * @param row.ip the address
 * @returns the object id
 */
export function rowDeviceId(row: { id?: unknown; name?: unknown; ip: string }): string {
  if (typeof row.id === "string" && STORED_ID.test(row.id)) {
    return row.id;
  }
  return sanitizeId(typeof row.name === "string" && row.name.length > 0 ? row.name : row.ip);
}

/**
 * An IPv4 address in dotted form — the shape only the 0.5.4 migration writes into a row's
 * NAME (`legacyDeviceRow`). A name that is an address marks a migrated row.
 *
 * @param text a table row's name
 * @returns whether it is an IPv4 address
 */
export function isDottedQuad(text: string): boolean {
  return isIPv4(text);
}

/**
 * Strip the adapter namespace (e.g. `yamaha.0`) from a full state id, leaving the
 * device-relative path (e.g. `living.power`).
 *
 * @param fullId the full state id
 * @param namespace the adapter namespace
 * @returns the id relative to the adapter instance
 */
export function stripNamespace(fullId: string, namespace: string): string {
  return fullId.slice(namespace.length + 1);
}

/**
 * The valid rows of a device list (untrusted: the device objects' `native.entered`, or the instance's `native.devices`
 * of a version before 3.5.0), each with the object id it names. Invalid rows are dropped, as are rows whose id collides
 * with the adapter's own reserved `info` branch or with an id already taken — two names that sanitise to the same id
 * (e.g. "Living Room" and "Living.Room") would otherwise share one object tree. A dropped collision is reported via
 * `onCollision` so the device does not just silently "not exist" for the user.
 *
 * @param raw the rows
 * @param onCollision called with the dropped row's name/ip and the clashing id
 * @returns the validated, de-duplicated rows, each with its id
 */
export function deviceRows(
  raw: unknown,
  onCollision?: (dropped: string, takenId: string) => void,
): Array<DeviceRow & { id: string }> {
  if (!Array.isArray(raw)) {
    return [];
  }
  const rows: Array<DeviceRow & { id: string }> = [];
  const taken = new Set<string>(RESERVED_DEVICE_IDS); // the adapter's own info channel
  for (const entry of raw) {
    if (!isConfiguredDevice(entry)) {
      continue;
    }
    const id = rowDeviceId(entry);
    if (taken.has(id)) {
      onCollision?.(entry.name || entry.ip, id);
      continue;
    }
    taken.add(id);
    rows.push({ ...(entry.name === undefined ? {} : { name: entry.name }), ip: entry.ip, id });
  }
  return rows;
}

/**
 * Turn the entered devices into device records (see {@link deviceRows}).
 *
 * @param raw the rows
 * @param onCollision called with the dropped row's name/ip and the clashing id
 * @returns validated, de-duplicated device records
 */
export function parseDevices(raw: unknown, onCollision?: (dropped: string, takenId: string) => void): DeviceRecord[] {
  // A name that is an address was written by the migration, not typed: that row follows the
  // device to a new address like a discovered one, a typed row stays where it was typed.
  return deviceRows(raw, onCollision).map(row => ({
    id: row.id,
    ip: row.ip,
    source: isDottedQuad(row.name ?? "") ? "migrated" : "manual",
  }));
}

/**
 * The set of devices the adapter runs: the manual table plus the discovered store, keyed by id.
 *
 * A manual entry WINS over a discovered one of the same id — the user typed that address, and
 * the network search must not overwrite it. Before 2.9.0 the two were mutually exclusive (a
 * filled table turned the search off entirely), so making one discovered device manual dropped
 * every other one from the run and `cleanupStaleObjects` deleted their trees.
 *
 * @param manual the rows from the instance's device table
 * @param discovered the records remembered from the network search
 * @returns one record per id, manual first, each tagged with where it came from
 */
export function unionDevices(manual: readonly DeviceRecord[], discovered: readonly DeviceRecord[]): DeviceRecord[] {
  const byId = new Map<string, DeviceRecord>();
  for (const device of manual) {
    byId.set(device.id, { ...device, source: device.source ?? "manual" });
  }
  for (const device of discovered) {
    if (byId.has(device.id)) {
      continue;
    }
    // An address a manual device already occupies would mean two records talking to one
    // receiver — the manual one owns it.
    if ([...byId.values()].some(known => known.ip === device.ip)) {
      continue;
    }
    byId.set(device.id, { ...device, source: "discovered" });
  }
  return [...byId.values()];
}

/**
 * Merge freshly discovered devices into the set already known from earlier runs
 * (the auto-discovery standby protection). A known device is kept even when this
 * run's scan did not find it — a receiver in deep standby answers no SSDP, and its
 * object tree must survive.
 *
 * Identity is the device's serial/MAC when both sides carry one — that survives a rename AND a
 * new address. A find that carries neither is the record at its address when the two fit
 * ({@link sitsAt}), and otherwise the one of its device ID (derived from the friendly name it advertises, or
 * from its address when it advertises none). NOT the address alone: keyed by address, a receiver that
 * moved to a new address by DHCP was lost for good — the remembered record kept the old
 * address, the same receiver found at the new one produced the same id, and the id clash
 * dropped it. It stayed offline with no way back, because the id is what the whole object
 * tree hangs off. Now the same device simply carries the new address over, and learns its
 * identity and advertised services from the find.
 *
 * A NEW device gets its id from {@link deviceIdFor} — model and MAC (or serial) when the
 * description carries them, so two devices of the same model and the same name get two trees
 * (2.x derived the id from the advertised name and skipped the second device outright). The id
 * is decided once and stored; a later find never derives it again.
 *
 * Receivers of one model that tell no identity share their name, so the name does not say which one shows up at a new
 * address: it is the ONE of them that no longer answers at its old address, and a new device when none or several are
 * silent. A name of its own goes first. A record whose device still answers where it is never moves by a name.
 *
 * A genuine clash remains a clash: a DIFFERENT device sitting on an address another
 * record already claims is skipped and reported through `onCollision`, so a missing
 * device is explainable rather than silent.
 *
 * @param known the device records remembered from earlier runs
 * @param found the devices discovered this run
 * @param onCollision called with the dropped device's name/ip and the clashing id
 * @param reserved ids held by devices outside the store (the table rows) — never handed out
 * @param answering ids of the records whose device was asked and still answers at its address
 * @returns the merged records, one per device id
 */
export function mergeDiscovered(
  known: DeviceRecord[],
  found: DiscoveredDevice[],
  onCollision?: (dropped: string, takenId: string) => void,
  reserved: ReadonlySet<string> = new Set(),
  answering: ReadonlySet<string> = new Set(),
): DeviceRecord[] {
  const byId = new Map<string, DeviceRecord>();
  for (const device of known) {
    // "info" is the adapter's own channel — a device may never claim it.
    if (RESERVED_DEVICE_IDS.has(device.id) || byId.has(device.id)) {
      continue;
    }
    byId.set(device.id, { ...device });
  }
  // One search answers in network order; sorted by what the device is, the same finds give the
  // same ids on every run — and on every installation. A find at the address a remembered record
  // still carries goes first: the name fallback below gives that record to the find at ITS address,
  // not to whichever same-named device sorted first (review 2026-10-05, A33).
  const knownIps = new Set([...byId.values()].map(record => record.ip));
  const atKnown = (device: DiscoveredDevice): number => (knownIps.has(device.ip) ? 0 : 1);
  // The records whose device is where it was: asked beforehand, or a find of this search already answered for it. A
  // second receiver of the same name is another one.
  const settled = new Set([...byId.values()].filter(record => answering.has(record.id)));
  const ordered = [...found].sort((a, b) => atKnown(a) - atKnown(b) || sortKey(a).localeCompare(sortKey(b)));
  for (const device of ordered) {
    const label = device.name || device.ip;
    // Identity first: the serial survives a rename and a new address, the name does neither.
    const twin = [...byId.values()].find(record => sameDevice(record.identity, device.identity));
    // The NAME fallback, for a record that was stored before its identity was known — under the
    // id 2.x derived from the name, or the one the name gives today. Never across a contradicting
    // identity: another device that happens to carry the same name took the known record's address
    // and identity over, and with both answering, the real one vanished (audit 2026-09-24, A4).
    // And never from a find WITHOUT identity onto a record WITH one: a second device of the same
    // name that tells nothing about itself is not the one that did (3.0.0).
    const byName = byId.get(sanitizeId(label)) ?? byId.get(idSegment(label));
    const nameMatches =
      byName !== undefined &&
      !contradicts(byName.identity, device.identity) &&
      (byName.identity === undefined || device.identity !== undefined);
    const ipOwner = [...byId.values()].find(record => record.ip === device.ip);
    const atOwnAddress = ipOwner && sitsAt(ipOwner, device, byName) ? ipOwner : undefined;
    const silent = [...byId.values()].filter(record => !settled.has(record) && couldBe(record, device));
    // A serial no record carries names none of several silent ones either.
    const nameTells = hasNameOfItsOwn(device) || (device.identity !== undefined && silent.length < 2);
    const named = nameMatches && nameTells && !settled.has(byName) ? byName : undefined;
    const moved = device.identity === undefined && silent.length === 1 ? silent[0] : undefined;
    const remembered = twin ?? atOwnAddress ?? named ?? moved;
    if (remembered) {
      settled.add(remembered);
      // Same device, possibly at a new address — carry the address over, keep the id.
      remembered.ip = device.ip;
      const identity = mergeIdentity(remembered.identity, device.identity);
      if (identity) {
        remembered.identity = identity;
      }
      if (device.services) {
        remembered.services = device.services;
      }
      if (device.model) {
        remembered.model = device.model;
      }
      continue;
    }
    if (ipOwner) {
      onCollision?.(label, ipOwner.id);
      continue;
    }
    const id = deviceIdFor(
      { model: device.model, identity: device.identity, name: device.name, ip: device.ip },
      new Set([...byId.keys(), ...reserved]),
    );
    const added: DeviceRecord = {
      id,
      ip: device.ip,
      ...(device.identity ? { identity: device.identity } : {}),
      ...(device.model ? { model: device.model } : {}),
      ...(device.services ? { services: device.services } : {}),
    };
    byId.set(id, added);
    settled.add(added);
  }
  return [...byId.values()];
}

/**
 * Whether a find carries a name its owner gave it: receivers advertise their model as long as nobody named them.
 *
 * @param device the find
 * @returns whether the name says which device it is
 */
function hasNameOfItsOwn(device: DiscoveredDevice): boolean {
  return idSegment(device.name || device.ip) !== idSegment(device.model ?? "");
}

/**
 * Whether a record without identity goes by what a find tells, its name or its model. Such a find may be that device at
 * a new address, or another one of the same model — only the record's own address tells: does the device still answer?
 *
 * @param record the remembered device
 * @param device the find
 * @returns whether the find could be the record's device
 */
export function couldBe(record: DeviceRecord, device: DiscoveredDevice): boolean {
  const label = device.name || device.ip;
  return (
    record.identity === undefined &&
    (record.id === sanitizeId(label) || comesFrom(record.id, label) || comesFrom(record.id, device.model))
  );
}

/**
 * Whether a find that tells neither serial nor MAC is the record whose address it answers at. Receivers of one model
 * advertise the model as their name, so the name points every one of them at the first record — the address is what
 * tells them apart. It does so for a record of the find's model, or whose id comes from the find's model or name; a
 * name of its own that another record carries is stronger (two named receivers whose addresses the router swapped).
 *
 * @param record the record that holds the address
 * @param device the find
 * @param byName the record the find's name points at
 * @returns whether the find is that record
 */
function sitsAt(record: DeviceRecord, device: DiscoveredDevice, byName: DeviceRecord | undefined): boolean {
  if (device.identity) {
    return false; // it says who it is — the address proves nothing against that
  }
  const label = device.name || device.ip;
  if (record.model && device.model && idSegment(record.model) !== idSegment(device.model)) {
    return false;
  }
  if (comesFrom(record.id, label) || comesFrom(record.id, device.model)) {
    return true;
  }
  return record.model !== undefined && device.model !== undefined && !(byName && hasNameOfItsOwn(device));
}

/**
 * What a find is ordered by: its serial, its MAC, its address — the most stable key it has. The serial first: the id
 * rule gives the SECOND of two devices whose serials end alike the whole serial, "second" by serial (`serialId`,
 * the id move sorts the same way) — ordered by MAC, a search could hand the short id to the other one (review
 * 2026-10-05, A33).
 *
 * @param device the find
 * @returns the key
 */
function sortKey(device: DiscoveredDevice): string {
  return device.identity?.serial ?? device.identity?.mac ?? device.ip;
}

/**
 * From all object ids under the instance, pick the stale ones to delete on start:
 * everything that does not belong to a configured device and is outside the
 * adapter's own `info` branch. Removes the previous adapter's whole object tree
 * and any device dropped from the config. Keyed on the configured device ids
 * (not on what was created this run), so it works with the async connect where a
 * device's tree may only appear later — a configured device's subtree is kept
 * regardless of whether it has connected yet. Deepest first, so children go
 * before their parents.
 *
 * A device the discovery store still remembers is kept too, even when it is not part of
 * this run: switching the network search off is not a delete. Only the card's delete
 * button removes a device — it takes the record out of the store, and the id stops being
 * remembered here at the same moment. Without that a single hand-entered receiver used to
 * take every found one's tree with it, history and VIS bindings included.
 *
 * @param existing all object ids currently under the instance
 * @param deviceIds the ids of the currently configured devices
 * @param namespace the adapter namespace (e.g. `yamaha.0`)
 * @param remembered ids the discovery store still holds that are not running this time
 * @returns the stale ids to delete, deepest first
 */
export function staleObjects(
  existing: string[],
  deviceIds: Set<string>,
  namespace: string,
  remembered: ReadonlySet<string> = new Set(),
): string[] {
  // No configured devices → never wipe the whole tree (a user who cleared the
  // device table by accident would otherwise lose every object in one pass).
  // Anchored on the RUNNING set: a run with nothing to run deletes nothing at all.
  if (deviceIds.size === 0) {
    return [];
  }
  const isKept = (fullId: string): boolean => {
    const top = stripNamespace(fullId, namespace).split(".")[0];
    return RESERVED_DEVICE_IDS.has(top) || deviceIds.has(top) || remembered.has(top);
  };
  return existing.filter(id => !isKept(id)).sort((a, b) => b.length - a.length);
}

/**
 * The per-source playback-block states of the pre-2.0.0 tree — the same 19 states
 * used to sit under every player source folder, almost all permanently empty. In
 * 2.0.0 ONE flat block per zone replaces them; these copies are removed on the
 * first start (the sources that keep genuinely own states keep those untouched).
 */
const V2_PLAYER_BLOCK_STATES = [
  "playback",
  "artist",
  "album",
  "track",
  "station",
  "channelName",
  "totalTime",
  "elapsedTime",
  "repeat",
  "shuffle",
  "albumArt",
  "source",
  "play",
  "pause",
  "stop",
  "next",
  "prev",
  "repeatToggle",
  "shuffleToggle",
];

/** The source folders that stay in 2.0.0 (own states remain) but lose their block copy. */
const V2_SLIMMED_SOURCES = [
  "netPlayer",
  "cd",
  "netRadio",
  "server",
  "usb",
  "napster",
  "pandora",
  "rhapsody",
  "sirius",
  "pc",
  "airplay",
  "bluetooth",
  // Folders that came back with own content after the 2.0.0 cut (iPod/iPod USB: MODE, 2026-09-06;
  // Spotify: the RX-A850 presets, 2026-09-09) — their 1.x playback copies still have to go.
  "ipod",
  "ipodUsb",
  "spotify",
];

/**
 * Relative state ids an earlier version created under a different path and that this
 * version has renamed or moved. On start-up the old object is deleted so it does not
 * linger orphaned beside the new one — {@link staleObjects} only removes whole
 * non-configured device trees, not renamed states inside a device that is kept.
 */
export const RENAMED_STATE_IDS = [
  // v2.8.0: the volume datapoint now carries the scale the receiver itself displays, so the two
  // derived states are gone — `actualVolume` was an exact duplicate of `volume` on every device
  // declaring a single scale, and `actualVolumeMode` a dropdown with one entry there. `inputText`
  // repeated the label the `input` dropdown carries since 2.7.2, and only on MusicCast devices.
  "actualVolume",
  "actualVolumeMode",
  "inputText",
  "hdmiOut",
  "directMode",
  "masterPower",
  "party",
  "partyMute",
  "distributionEnable",
  "partyEnable",
  "remoteCode",
  // v1.0.0 multiroom regroup: the MusicCast-Link states moved into their own
  // multiroom.group folder, so the tree itself tells device-group from all-zones scope.
  "multiroom.distributionEnable",
  // Short-lived v1.0.0 pre-cut id — mislabeled "active", the field means "enabled for use".
  "multiroom.group.streamingActive",
  "multiroom.role",
  "multiroom.groupId",
  "multiroom.groupName",
  "multiroom.serverZone",
  "multiroom.clientList",
  "multiroom.linkClient",
  "multiroom.leaveGroup",
  // ---- v2.0.0 tree rework ------------------------------------------------------
  // Player unification: the per-source copies of the playback block are gone (the
  // slimmed folders keep only their own preset/pairing/drive states).
  ...V2_SLIMMED_SOURCES.flatMap(source => V2_PLAYER_BLOCK_STATES.map(state => `player.${source}.${state}`)),
  // Scenes: the twelve per-name datapoints became the recall dropdown + scene.list.
  ...Array.from({ length: 12 }, (_unused, i) => `scene.name${i + 1}`),
  // Tuner unification: ONE band/frequency/preset; the DAB subunit's FM half moved
  // onto the flat tuner ids, the two per-band frequencies became tuner.frequency.
  "tuner.amFrequency",
  "tuner.fmFrequency",
  "tuner.dab.band",
  "tuner.dab.preset",
  "tuner.dab.fmPreset",
  "tuner.dab.fmFrequency",
  "tuner.dab.fmSearchMode",
  "tuner.dab.fmRdsService",
  "tuner.dab.fmRdsProgramType",
  "tuner.dab.fmRdsText",
  "tuner.dab.fmRdsClock",
  "tuner.dab.fmStereo",
  "tuner.dab.fmTuned",
  "tuner.dab.audioMode",
  // Sound polish: equalizer and signal info each moved into their own subfolder.
  "sound.equalizerMode",
  "sound.equalizerLow",
  "sound.equalizerMid",
  "sound.equalizerHigh",
  "sound.signalFormat",
  "sound.signalSampling",
  "sound.signalBits",
  "sound.signalBitrate",
  // HDMI polish: the lip-sync offsets moved into the hdmi folder (the lipSync
  // channel itself is in RENAMED_CHANNELS); the A/B toggles joined the speakers.
  "advanced.speakerA",
  "advanced.speakerB",
  // v3.1.0: the 2010/2011 receivers' lip-sync output joined the one id the 2012+ ones use.
  "hdmi.lipSyncSource",
  // 3.3.0: Zone B's name sits under `zoneName` like every zone's (krobi 2026-10-05 23:15, Y-35).
  "multiroom.zoneB.name",
  // The YNCA control port only ever showed the port the adapter connects on (krobi 2026-10-31).
  "advanced.yncaPort",
];

/**
 * Old channel prefixes whose whole subtree this version moved out — the `system`
 * grab-bag is gone (model/firmware → info, HDMI outputs → hdmi, speaker patterns →
 * speakers, input names → inputNames, master power → multiroom.masterPower). The channel and
 * every state under it are removed.
 */
export const RENAMED_CHANNELS = [
  // pre-0.11 system folder
  "system",
  // v0.19.0 multiroom regroup: zone2/3/4, zoneB, flat multiroom states moved under multiroom/.
  "zone2",
  "zone3",
  "zone4",
  "zoneB",
  // v1.0.0: stray per-zone copies of the device-global YXC states (the zone loop used to
  // prefix them too, yielding multiroom.zoneN.multiroom.* junk) are swept away.
  "multiroom.zone2.multiroom",
  "multiroom.zone3.multiroom",
  "multiroom.zone4.multiroom",
  // Regrouping: media sources moved under player/, DAB under tuner/, dist → multiroom. The old
  // flat channels (and their whole subtree) are deleted so the new grouped ones do not sit
  // beside orphaned copies on an upgraded instance.
  "netRadio",
  "server",
  "usb",
  "spotify",
  "deezer",
  "tidal",
  "napster",
  "pandora",
  "rhapsody",
  "sirius",
  "airplay",
  "bluetooth",
  "pc",
  "musicCastLink",
  "ipod",
  "ipodUsb",
  "netPlayer",
  "cd",
  "dab",
  "dist",
  // Sound/Advanced regroup: DSP/tone-tuning states moved under sound.*, setup-only states
  // (+ the speakers/initialVolume/inputNames subtrees, already dotted before) under advanced.*.
  // {@link renamedObjectIds} also checks these against a stripped zone2/3/4 prefix, so one
  // entry here catches a MAIN state and its zoned copies (e.g. "straight" and "zone2.straight").
  "straight",
  "enhancer",
  "pureDirect",
  "direct",
  "adaptiveDrc",
  "surroundAI",
  "surroundDecoder",
  "cinemaDsp3d",
  "extraBass",
  "bass",
  "treble",
  "subwooferTrim",
  "balance",
  "dialogueLevel",
  "dialogueLift",
  "dtsDialogueControl",
  "monaural",
  "surround3d",
  "adaptiveDspLevel",
  "audioSelect",
  "linkControl",
  "linkAudioDelay",
  "linkAudioQuality",
  "contentsDisplay",
  "equalizerLow",
  "equalizerMid",
  "equalizerHigh",
  "clearVoice",
  "bassExtension",
  "ypaoVolume",
  "maxVolume",
  "speakerA",
  "speakerB",
  "speakers",
  "initialVolume",
  "inputNames",
  // ---- v2.0.0 tree rework: the always-empty source channels are gone entirely
  // (their playback lives in the flat per-zone block), lip sync moved into hdmi.
  // `player.ipod`/`player.ipodUsb` came BACK on 2026-09-06: the official command list gives
  // both sources an own `MODE` (Normal/Extended), so the folders carry genuine content again
  // and must not be deleted on every start — the migration-table guard in pure-helpers.test.ts
  // is what caught the contradiction. `player.spotify` followed on 2026-09-09: the RX-A850 list
  // gives Spotify a preset recall and store, so its folder carries content again.
  "player.deezer",
  "player.tidal",
  "player.musicCastLink",
  "lipSync",
  // Review 2026-10-05 (decision C2, Y-25): the 29 read-only YNCA input names are gone — the input dropdown carries the
  // names the user gave the inputs in the receiver, on all three protocols.
  "advanced.inputNames",
];

/**
 * Read-capable state objects under a configured device whose state NEVER carried a
 * value (no value, no last-change). They are over-declarations of an earlier adapter
 * version — today's claim-with-proof creation would not make them — and deleting them
 * is lossless: there is no value and no history to lose, and anything a transport
 * legitimately claims is recreated right after, when the device connects. The caller
 * examines a device once per adapter version and while it holds recorded candidates, and
 * deletes an id only when a later process start still finds it untouched (or a transport's
 * declaration proves it absent) — so a state merely waiting for its first value, or refused
 * with `@RESTRICTED` in standby, is not deleted. Excluded: buttons
 * and other write-only states (naturally valueless) and the `info.` header the adapter
 * itself maintains for every device, connected or not. A recording setting
 * (`common.custom`) is deliberately NO factor: whether anyone records a datapoint is
 * the user's business and says nothing about whether the datapoint belongs in the
 * tree — that is solely the adapter's responsibility (krobi, 2.0.3). On a never-filled
 * state there is nothing recorded to lose anyway.
 *
 * @param objects all objects under the instance, keyed by full id
 * @param states all states under the instance, keyed by full id
 * @param deviceIds the ids of the devices to sweep
 * @param namespace the adapter namespace (e.g. `yamaha.0`)
 * @returns the full ids of never-filled read-capable states
 */
export function neverWrittenStateIds(
  objects: Record<string, { type?: string; common?: unknown } | undefined>,
  states: Record<string, { val?: unknown; lc?: number } | null | undefined>,
  deviceIds: Set<string>,
  namespace: string,
): string[] {
  const ids: string[] = [];
  for (const [fullId, object] of Object.entries(objects)) {
    const common = object?.common as { read?: boolean } | undefined;
    if (object?.type !== "state" || common?.read === false) {
      continue;
    }
    const relative = stripNamespace(fullId, namespace);
    const top = relative.split(".")[0];
    if (!deviceIds.has(top) || relative.slice(top.length + 1).startsWith("info.")) {
      continue;
    }
    const state = states[fullId];
    if (
      !state ||
      ((state.val === null || state.val === undefined) && !state.lc) ||
      isBlankSceneTitle(relative, top, state)
    ) {
      ids.push(fullId);
    }
  }
  return ids;
}

/**
 * The write-only states (keys: `common.read === false`) under the given devices, the `info.` header left out. They never
 * carry a value, so "never written" cannot tell a stale one; the completion of a read-in removes the ones no transport
 * built (upgrade suite 2026-10-06: 3.3.0 builds no player block for a zone without a network source — the RX-A2A's
 * zone 4 — and its seven keys stayed behind the removed values).
 *
 * @param objects all objects under the instance, keyed by full id
 * @param deviceIds the ids of the devices to look at
 * @param namespace the adapter namespace (e.g. `yamaha.0`)
 * @returns the full ids of the write-only states
 */
export function writeOnlyStateIds(
  objects: Record<string, { type?: string; common?: unknown } | undefined>,
  deviceIds: Set<string>,
  namespace: string,
): string[] {
  return Object.entries(objects)
    .filter(([fullId, object]) => {
      if (object?.type !== "state" || (object.common as { read?: boolean } | undefined)?.read !== false) {
        return false;
      }
      const relative = stripNamespace(fullId, namespace);
      const top = relative.split(".")[0];
      return deviceIds.has(top) && !relative.slice(top.length + 1).startsWith("info.");
    })
    .map(([fullId]) => fullId);
}

/** A scene title datapoint, relative to its device and its zone folder. */
const SCENE_TITLE = /^scene\.title\d+$/;

/**
 * A scene title that only ever held a blank: until 3.2.0 the XML transport kept the blank titles a receiver declares
 * (the RX-V6A declares all eight empty) and built a `scene.titleN` datapoint for each — 16 of them on the RX-V6A. The
 * transports no longer build them, so at the completion of a read-in such a datapoint is one "never written" — a blank is
 * no title (review 2026-10-05, A23).
 *
 * @param relative the state id relative to the namespace
 * @param deviceId the device it belongs to
 * @param state its state
 * @param state.val its value
 * @returns whether it is a scene title holding nothing but a blank
 */
function isBlankSceneTitle(relative: string, deviceId: string, state: { val?: unknown }): boolean {
  const rel = relative.slice(deviceId.length + 1);
  const template = rel.slice((ANY_ZONE_PREFIX.exec(rel)?.[0] ?? "").length);
  return SCENE_TITLE.test(template) && typeof state.val === "string" && state.val.trim() === "";
}

/**
 * Channels under a connected device that carry no datapoint anywhere below them — the folders a
 * tree rework empties but never removes.
 *
 * Both existing sweeps miss these on purpose: {@link staleObjects} only knows whole device trees
 * and named paths, and {@link neverWrittenStateIds} filters on `type === "state"`. So a folder
 * whose datapoints a migration deleted (`player.server` after v2.0.0, until the RX-A850 presets
 * gave the SERVER source datapoints of its own again) survives as an empty promise in the object tree, and every future
 * rework that empties a folder instead of listing it would leave the same kind of leftover.
 *
 * Nested empties resolve by themselves: a channel counts as filled only when a STATE exists
 * somewhere beneath it, so a folder holding nothing but other empty folders goes too. Deepest
 * first, so children are deleted before their parents.
 *
 * @param objects all objects currently under the instance
 * @param deviceIds the devices that have connected in this run (an offline device is left alone)
 * @param namespace the adapter namespace (e.g. `yamaha.0`)
 * @returns the full channel ids to delete, deepest first
 */
export function childlessChannelIds(
  objects: Record<string, { type?: string } | undefined>,
  deviceIds: Set<string>,
  namespace: string,
): string[] {
  // Every path segment that has a datapoint below it, collected once over all objects.
  const filled = new Set<string>();
  for (const [fullId, object] of Object.entries(objects)) {
    if (object?.type !== "state") {
      continue;
    }
    for (let cut = fullId.lastIndexOf("."); cut > 0; cut = fullId.lastIndexOf(".", cut - 1)) {
      filled.add(fullId.slice(0, cut));
    }
  }
  const ids: string[] = [];
  for (const [fullId, object] of Object.entries(objects)) {
    if (object?.type !== "channel" || filled.has(fullId)) {
      continue;
    }
    const relative = stripNamespace(fullId, namespace);
    if (deviceIds.has(relative.split(".")[0])) {
      ids.push(fullId);
    }
  }
  return ids.sort((a, b) => b.length - a.length);
}

/**
 * The full ids of renamed old states (and old channel subtrees) that still exist
 * under a configured device, to be deleted on start-up so no orphan lingers beside
 * the new object. Deepest first, so children go before their parents.
 *
 * @param existing all object ids currently under the instance
 * @param deviceIds the ids of the currently configured devices
 * @param namespace the adapter namespace (e.g. `yamaha.0`)
 * @returns the full old ids to delete, deepest first
 */
export function renamedObjectIds(existing: string[], deviceIds: Set<string>, namespace: string): string[] {
  const stale: string[] = [];
  for (const deviceId of deviceIds) {
    const base = `${namespace}.${deviceId}.`;
    for (const full of existing) {
      if (!full.startsWith(base)) {
        continue;
      }
      const rel = full.slice(base.length);
      // Strip an optional zone prefix before matching too, so one RENAMED_CHANNELS entry
      // (e.g. "straight") catches both the MAIN state and its zoned copies — the old flat
      // "zone2." form and today's "multiroom.zone2." form alike (v2.0.0 renames live in
      // zoned folders, e.g. multiroom.zone2.scene.name1).
      const zone = ANY_ZONE_PREFIX.exec(rel)?.[0] ?? "";
      const template = rel.slice(zone.length);
      const renamedState = RENAMED_STATE_IDS.includes(rel) || RENAMED_STATE_IDS.includes(template);
      const underRenamedChannel = RENAMED_CHANNELS.some(
        ch => rel === ch || rel.startsWith(`${ch}.`) || template === ch || template.startsWith(`${ch}.`),
      );
      if (renamedState || underRenamedChannel) {
        stale.push(full);
      }
    }
  }
  return stale.sort((a, b) => b.length - a.length);
}

/**
 * The device row to carry over from the previous adapter's single-device config,
 * or undefined if nothing needs migrating. The old yamaha stored one receiver as
 * `config.ip` (older installs: `config.IP`); the new adapter uses a `devices`
 * table. Only migrates when the table is still empty, so it runs once.
 *
 * The old value could be a hostname (its HTTP client resolved names) and could
 * carry a `:port` suffix (its HTTP library split host:port). A port suffix would
 * break every transport here — YNCA is TCP :50000, YXC/XML build `http://<ip>…`
 * — so it is stripped; the host/IP itself is carried over as-is.
 *
 * @param config the instance's native config
 * @returns the row to add to the devices table, or undefined
 */
export function legacyDeviceRow(config: Record<string, unknown>): { name: string; ip: string } | undefined {
  if (Array.isArray(config.devices) && config.devices.length > 0) {
    return undefined;
  }
  const raw =
    typeof config.ip === "string" && config.ip
      ? config.ip
      : typeof config.IP === "string" && config.IP
        ? config.IP
        : undefined;
  if (!raw) {
    return undefined;
  }
  const ip = raw.trim().replace(/:\d+$/, "");
  return ip ? { name: ip, ip } : undefined;
}

/**
 * How trustworthy a display-name candidate is. A name the device carries for itself
 * (the MusicCast zone name a user typed in the app) beats its model designation, and the
 * name a user typed into the device card's edit dialog beats both — that one is a decision
 * about THIS installation, not a report from the device.
 */
export const LABEL_RANK = { model: 1, deviceName: 2, user: 3 } as const;

/** Rank of a display-name candidate — see {@link LABEL_RANK}. */
export type LabelRank = (typeof LABEL_RANK)[keyof typeof LABEL_RANK];

/**
 * The rank a stored marker carries, with anything unusable read as the weakest one. A device
 * object written by an older version has no rank beside its name, and the admin lets anything
 * be typed into `native` by hand — treating that as the STRONGEST rank would freeze the name.
 *
 * @param stored the value found at the device object
 * @returns a rank that is safe to compare
 */
export function labelRankOf(stored: unknown): LabelRank {
  const ranks: readonly LabelRank[] = Object.values(LABEL_RANK);
  return ranks.find(rank => rank === stored) ?? LABEL_RANK.model;
}

/**
 * Zone names that say nothing about the device — a receiver ships with these and a
 * user who never renamed the zone would end up with "Main Zone" as the device name.
 */
const GENERIC_ZONE_NAMES = new Set(["main", "main zone", "mainzone", "zone", "zone 1", "zone1"]);

/**
 * Is this candidate worth showing as a device name?
 *
 * @param candidate the reported name
 * @returns true when it carries information about this particular device
 */
export function isUsefulDeviceName(candidate: string | undefined): boolean {
  const trimmed = (candidate ?? "").trim();
  return trimmed.length > 0 && !GENERIC_ZONE_NAMES.has(trimmed.toLowerCase());
}

/**
 * The display name to write onto a device object, or undefined to leave it alone.
 *
 * An upgraded instance carries the IP as its device name: the previous adapter knew
 * only an IP, so the migration had nothing else to call the device, and the object id
 * became that address (dots as underscores) — since 3.0.0 it moves once to model and
 * serial, with every binding carried along. This decides when the adapter may replace that placeholder with
 * something a user recognises.
 *
 * Two things must never be overwritten: a name the user typed, and a better name by a
 * weaker source. The adapter therefore only writes over its own placeholder (the id
 * itself) or over what it wrote last, and only when the new candidate ranks at least
 * as high as the one behind the current name.
 *
 * @param current the device object's present `common.name`
 * @param deviceId the object id, which is also the placeholder name
 * @param candidate the newly reported name
 * @param rank how trustworthy the candidate is
 * @param ownName the name this adapter wrote last for the device, if any
 * @param ownRank the rank behind {@link ownName}
 * @returns the name to write, or undefined when the current name stays
 */
export function nextDeviceLabel(
  current: string | undefined,
  deviceId: string,
  candidate: string | undefined,
  rank: LabelRank,
  ownName?: string,
  ownRank?: LabelRank,
): string | undefined {
  const wanted = (candidate ?? "").trim();
  if (!isUsefulDeviceName(wanted) || wanted === current) {
    return undefined;
  }
  const isPlaceholder = current === undefined || current === deviceId;
  const isOurs = ownName !== undefined && current === ownName;
  if (!isPlaceholder && !isOurs) {
    return undefined; // the user named this device — theirs wins
  }
  // Do not fall back from a device name to its model — also while the name the adapter chose is still on its way to
  // the object (the write is batched), where the object still shows the placeholder: MusicCast's zone name and the
  // model arrive within a second of each other since every protocol reports the model (review 2026-10-05, A5).
  if (ownRank !== undefined && rank < ownRank) {
    return undefined;
  }
  return wanted;
}

/** The numeric bounds an ioBroker state object can carry. */
export interface BoundFields {
  /** The smallest value the datapoint declares. */
  min?: number;
  /** The largest value the datapoint declares. */
  max?: number;
  /** The grid the datapoint's values sit on. */
  step?: number;
}

/** The parts of an object's `common` that make its form. */
type FormFields = { type?: unknown; unit?: unknown; min?: unknown; max?: unknown; step?: unknown };

/**
 * Whether the stored object of a datapoint has another FORM than the one the transports build now — another value type,
 * or for a number another unit, bound or step. While a read-in is open (an adapter update with the receiver switched
 * off) the objects keep their stored form (Y-01), and the transports already report in the new one: a `boolean` for a
 * datapoint that is still text (`sound.adaptiveDrc`), half-decibel steps for a bass still declared −12…12 in steps of 1
 * (server test 2026-10-06). Such a datapoint gets no value until the switched-on read gives it its new form (krobi
 * 2026-10-06 15:30: only a switched-on receiver changes datapoints). A field one side does not declare is no
 * difference — a read may lack a bound the object carries.
 *
 * @param stored the stored object's `common`
 * @param next the `common` the transports build now
 * @returns true when a value in the new form would not fit the stored object
 */
export function formDiffers(stored: FormFields | undefined, next: FormFields): boolean {
  if (!stored) {
    return false;
  }
  if (stored.type !== next.type) {
    return true;
  }
  if (next.type !== "number") {
    return false;
  }
  return (["unit", "min", "max", "step"] as const).some(
    field => stored[field] !== undefined && next[field] !== undefined && stored[field] !== next[field],
  );
}

/**
 * The bound fields, in the order a clearing write lists them. Kept as one list so the snapshot,
 * the comparison and the clearing write can never drift apart.
 */
export const BOUND_FIELDS = ["min", "max", "step"] as const;

/**
 * The bounds a stored object carries, with anything that is not a number treated as absent — an
 * object written by an older version, or by hand in the admin, can hold a string there.
 *
 * @param common the stored object's `common` part
 * @returns its numeric bounds
 */
export function boundsOfCommon(common: { min?: unknown; max?: unknown; step?: unknown } | undefined): BoundFields {
  const bounds: BoundFields = {};
  for (const field of BOUND_FIELDS) {
    const value = common?.[field];
    if (typeof value === "number") {
      bounds[field] = value;
    }
  }
  return bounds;
}
