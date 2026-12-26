/* global describe, it, before, after */
"use strict";
// test/inventory.js — the adapter's part of the object inventory (round 203, R203-1). The fixed part — every helper,
// every suite, the root hook — is the fleet master test/inventory-core.js, byte-identical in every adapter; this file
// holds only what the adapter knows: the places below, each with its contract, and suites of its own. It calls the
// fixed part once, at its end. Suites of its own go into `suites(suite)` of that call, with `suiteState`/`restoreState`
// for the bindings they write outside a suite (the D06 contract); a helper of the fixed part is read by name —
// `const { NS, dumpObjects } = require("./inventory-core.js");`.
const inventory = require("./inventory-core.js");
// Round 165: every wait of this file through the master's one helper — each is its own line in the D06 protocol
const { waitWindow } = require("./fleet-suites.js");
// Round 165: the hook waitForAdapterWork through the master's measurement — every call is one "work-wait" line of the
// D06 protocol with its seconds
const { workWaitOf } = require("./fleet-suites.js");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
// R203-3: what the adapter's code reads of the fixed part
const {
  ADAPTER,
  ADAPTER_DIR,
  FIRST_LANGUAGE,
  INVENTORY,
  NS,
  REPORT_DEADLINE_MS,
  REPORT_POLL_MS,
  adapterEnv,
  askDiagnostics,
  canonical,
  clearInstanceData,
  dumpObjects,
  dumpStates,
  internals,
  playControllerRestarts,
  resetInstanceNative,
  restartAsTheHost,
  seedPrevious,
  setSystemLanguage,
  watchObjectWrites,
} = require("./inventory-core.js");

const {
  startFixtureDevices,
  loadFixtures,
  declaredListsOf,
  declaredVolumeRangesOf,
  DROP_DEVICE_SWITCH,
  TYPED_ROW,
} = require("./inventory-fixtures.cjs");

// Round 171: the device id and the name rank the card gives a typed device (seedInstanceObjects)
const { deviceIdFor } = /** @type {typeof import("../src/lib/device-id.js")} */ (require("../build/lib/device-id.js"));

const { DEVICE_TYPE_ICONS } = /** @type {typeof import("../src/lib/device-type.js")} */ (
  require("../build/lib/device-type.js")
);
const { translateDeclaredStates } = /** @type {typeof import("../src/lib/catalog/musiccast-vocabulary.js")} */ (
  require("../build/lib/catalog/musiccast-vocabulary.js")
);

/** The rank of a name the user typed (`LABEL_RANK.user` in src/lib/pure-helpers.ts). */
const LABEL_RANK_USER = 3;

/**
 * Round 113: adapter-specific — the `--require` hooks that route the adapter to its fixtures inside its own process.
 * adapterEnv puts them into EVERY start; no suite names a hook of its own. yamaha's one hook rewrites the device
 * addresses to the fixture servers. The routing table reaches it through `YAMAHA_FIXTURE_ROUTES` in the environment —
 * set in THIS process before a start (fixtureNative), because @iobroker/testing hands `process.env` on to the adapter
 * (`{ ...process.env, ...env }`), the restart the harness plays included. The adapter has no test seam.
 */
const FIXTURE_HOOKS = [path.join(__dirname, "inventory-hook.cjs")];

/**
 * Round 123 (homeconnect 2026-10-15: the fetch hook widened the request budget in every start, so the limit suites judged
 * a limiter that was switched off): adapter-specific — the `--require` hooks that change only the adapter's own pace (a
 * budget widened so a thousand fixture calls take seconds, not twenty minutes), each `path.join(__dirname, "<file>")`.
 * adapterEnv drops them from the installations the limit tests judge (countThisInstallation); the limit tests then judge
 * only those. B02 holds a fixture hook that sets an environment variable `src/` reads: it belongs here.
 */
const PACING_HOOKS = [];

/** A table row whose name is the adapter's own `info` (suite "a name that is the adapter's own"); nothing answers there. */
const RESERVED_ROW = { name: "info", ip: "127.0.0.252" };

/** How many fixture devices devices.json lists — every one of them must build a tree. */
const FIXTURE_DEVICES = loadFixtures().length;

/** The English texts, to prove a datapoint carries the explanation its MODE deserves. */
const EN = JSON.parse(fs.readFileSync(path.join(ADAPTER_DIR, "admin", "i18n", "en.json"), "utf8"));

/** The ids removed in 2.8.0 — none of them may exist anywhere, in main or in any zone. */
const REMOVED_IN_2_8_0 = ["actualVolume", "actualVolumeMode", "inputText"];

/** A device-relative `volume` id: the main zone's, one of zones 2-4, or Zone B's. */
// Zone B is a zone too (audit 2026-09-29, D13).
const VOLUME_ID = /^(?:multiroom\.(?:zone[234]|zoneB)\.)?volume$/;

/** The instance settings every start of the manifest carries, next to what a suite configures. */
const MANIFEST_NATIVE = require(path.join(ADAPTER_DIR, "io-package.json")).native ?? {};

/**
 * The config the fixtures need: the manifest's settings with the network search on; the devices are added per run
 * (fixtureNative). Round 172: every start of `fixtureNative()` reaches every counterpart src/lib/api-limits.json declares
 * — the press suite of test/fleet-suites.js calibrates and presses with it, and an unreached window is red. Under the
 * manifest's "auto" the entered devices keep the search off; the fixture hook drops every datagram outside the run, so
 * nothing on the network answers it.
 */
const FIXTURE_NATIVE = { ...MANIFEST_NATIVE, discovery: "always" };

/**
 * Round 66: every datapoint of the previous release this release moves under a new id — previous full id → current
 * full id. The recording is the user's and goes on with the moved datapoint (krobi 2026-09-02); the upgrade suite
 * checks that it arrived there. This release moves no datapoint.
 */
const MOVES = {};

/**
 * Round 87: adapter-specific like FIXTURE_NATIVE — the states that show an outage of EVERY counterpart, each with the
 * value it takes then: the instance's `info.connection` and its device count, and every fixture device's
 * `info.connection`, per protocol too. Round 96: every state that shows the outage belongs here — the value test exempts
 * only these.
 */
const OUTAGE_SHOWN = {
  "info.connection": false,
  "info.devicesOnline": 0,
  "info.devicesAllOnline": false,
  ...Object.fromEntries(
    loadFixtures().flatMap(fixture => [
      [`${fixture.deviceId}.info.connection`, false],
      ...["ynca", "yxc", "xml"]
        .filter(protocol => fixture[protocol])
        .map(protocol => [`${fixture.deviceId}.info.transports.${protocol}`, false]),
    ]),
  ),
};

/**
 * Round 104: adapter-specific like FIXTURE_NATIVE — the writable states (ids below the namespace) that are the adapter's
 * own setting and never go to a counterpart, so `ack: true` right away is right for them. Every other writable state
 * stays unconfirmed while no counterpart answers (krobi 2026-10-07 15:54: never `ack: true` unless the device confirmed).
 * B02 checks each id is a writable state of the inventory.
 */
const LOCAL_STATES = [];

/**
 * Round 107 (krobi 2026-10-08 09:31, an exception to the fleet rule for one adapter: "in this particular case a small
 * exception"): adapter-specific like LOCAL_STATES — the writable states (ids below the namespace, `*` for one
 * segment) whose protocol has no answer from the device at all, so a command that went out without waiting for an answer
 * may be confirmed. Only what krobi granted: B02 checks every pattern against `commandConfirmation.sendOnly.states` in the
 * adapter's decision register (gate A14) and that it matches a writable state of the inventory; without that grant the
 * list stays empty.
 */
const SEND_CONFIRMED = [];

/**
 * Round 104: adapter-specific like FIXTURE_NATIVE — for an adapter with a diagnostics report, every value the fixtures
 * give that is the user's own and must never stand in a report in plain text: the names a user gives (DB-05, krobi
 * 2026-10-06 15:20: replace the input names a user sets, 17:21: the newer decision holds), account names, tokens and
 * serial numbers (DB-04, krobi 2026-09-22 19:42: the report keeps the privacy it promises). Each value stands in a fixture
 * file under test/ (B02 checks it), so the list cannot name something the run never sees.
 */
const REPORT_PERSONAL = [
  // the MusicCast network name and WLAN a user sets (wx030.json, ysp1600.json; the scrubbed ones of the later captures)
  "Badezimmer",
  "shootingrange 4",
  "Living Room",
  "Home Network",
  // the serial numbers (system_id, XML System_ID) and MACs (device_id) of the fixture receivers
  "0B23E7D3",
  "0B587073",
  "0E897553",
  "0CE4E483",
  "06EB9093",
  "04843D43",
  "03715C73",
  "0D555663",
  "054E5023",
  "0FFFFFFF",
  "00A0DED15025",
  "00A0DED4F504",
  "AC44F241D7D9",
  "00A0DEEB9093",
  "00A0DE843D43",
  "00A0DE715C73",
  "00A0DE555663",
  // the room name the typed row of the device table carries — its device id falls back to it (inventory-fixtures.cjs)
  "Kueche",
];

/**
 * Drive the adapter with the fixtures. yamaha's fixtures are the device table (fixtureNative, set before the start):
 * the adapter connects to them on its own, so feeding them is waiting until every fixture device is built.
 *
 * Not every protocol: the hang and fault suites feed while a counterpart gives no answer, and a protocol a fresh
 * installation never heard from is not asked again before the next connect — waitForAdapterWork asks for it.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function feedFixtures(harness) {
  await refreshesEnded(harness, await devicesConnected(harness));
  await treeQuiet(harness);
}

/**
 * Round 87 (krobi 2026-10-03 00:04): the adapter meets a device named `info` (RESERVED_ROW) — a settings page opened
 * before 3.5.0 saves its device table back while the instance runs, and the host starts it again for that. The start drops
 * the row with a warning naming the id it would have taken, then takes the table off the settings. A device id the adapter
 * builds from a model is guarded by the same reserved list (`RESERVED_DEVICE_IDS`).
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function feedReservedNames(harness) {
  const id = `system.adapter.${ADAPTER}.0`;
  const instance = await harness.objects.getObjectAsync(id);
  await harness.objects.setObjectAsync(id, {
    ...instance,
    from: "system.adapter.admin.0",
    native: { ...instance.native, devices: [RESERVED_ROW] },
  });
  await restartAsTheHost(harness, null, "after the user saved the settings");
  const dropped = () =>
    harness.getLogs().some(l => l.from === `${ADAPTER}.0` && l.level === "warn" && l.message.includes('"info"'));
  assert.ok(
    await waitWindow("the warning that drops the table row named info", 60000, dropped, 250),
    "the adapter never said it dropped the table row named info",
  );
  const takenOver = async () => !(await harness.objects.getObjectAsync(id))?.native?.devices;
  assert.ok(
    await waitWindow("the device table leaves the settings", 60000, takenOver, 250),
    "the adapter never took the device table over",
  );
}

/** The room a user put every previous device and one of its datapoints into (upgrade suite). */
const SEEDED_ROOM = "enum.rooms.inventory_upgrade";

/** The object id of the typed device (seedInstanceObjects): its id comes from the room name. */
const TYPED = `${NS}${deviceIdFor(TYPED_ROW, new Set())}`;

let fixtures;

/** Round 171: the fixture devices of the next fresh start, as fixtureNative set them up — seedInstanceObjects writes them. */
let seedRows = [];

/** Stop the fake devices; the next fixtureNative brings up new ones. */
async function stopFixtures() {
  const running = fixtures;
  fixtures = undefined;
  await running?.stop();
}

/**
 * Round 113: adapter-specific — the instance's native for one start. Brings up the fake devices once for the whole run —
 * they answer from their captures, a write holds until the next start, which finds them as captured and switched on — and routes the
 * adapter to them. Since 3.5.0 the devices are device objects, which seedInstanceObjects writes before a fresh start.
 * `typedRow` adds the typed device whose id comes from its room name (DB-04); every other key of `extra` is an instance
 * setting on top of the fixture config.
 *
 * @param {{ typedRow?: boolean, [key: string]: unknown }} [extra] what this suite sets on top
 * @returns {Promise<Record<string, unknown>>} the native for resetInstanceNative
 */
async function fixtureNative(extra = {}) {
  const { typedRow = false, ...settings } = extra;
  fixtures ??= await startFixtureDevices();
  fixtures.power(true);
  process.env.YAMAHA_FIXTURE_ROUTES = JSON.stringify(fixtures.routes);
  seedRows = [...fixtures.devices, ...(typedRow ? [TYPED_ROW] : [])];
  return { ...FIXTURE_NATIVE, ...settings };
}

/**
 * Step of {@link waitForAdapterWork}: every fixture device built a tree and reported connected in the running process.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness the harness
 * @returns {Promise<string[]>} the connected devices' ids
 */
async function devicesConnected(harness) {
  // The fleet suite "one device gone while the channel lives" lets one fixture answer nothing — it never connects.
  const deviceCount = fixtures.devices.length - (process.env[DROP_DEVICE_SWITCH] === "1" ? 1 : 0);
  // Built and connected in the running process. The adapter's OWN `yamaha.0.info.*` branch sits at the same
  // depth as a device's header and must be excluded by its first segment; a device that has ONLY its header is
  // not connected.
  /** @type {string[]} */
  let connected = [];
  const allConnected = async () => {
    connected = [];
    const alive = await harness.states.getStateAsync(`system.adapter.${ADAPTER}.0.alive`);
    if (alive?.val !== true || !harness.isAdapterRunning()) {
      return false;
    }
    const list = await harness.objects.getObjectListAsync({ startkey: NS, endkey: `${NS}香` });
    const devices = new Set();
    for (const row of list.rows) {
      const rest = row.id.slice(NS.length).split(".");
      if (rest.length > 1 && rest[0] !== "info" && rest[1] !== "info" && row.value?.type === "state") {
        devices.add(rest[0]);
      }
    }
    for (const id of devices) {
      const state = await harness.states.getStateAsync(`${NS}${id}.info.connection`);
      if (state?.val === true && typeof state.lc === "number" && state.lc >= alive.lc) {
        connected.push(id);
      }
    }
    return connected.length >= deviceCount;
  };
  if (!(await waitWindow("every fixture device connected", 300000, allConnected))) {
    throw new Error(`only ${connected.length} of ${deviceCount} fixture devices connected`);
  }
  return connected;
}

/**
 * Step of {@link waitForAdapterWork}: every YNCA background refresh of the running process ended.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness the harness
 * @param {string[]} connected the connected devices' ids
 */
async function refreshesEnded(harness, connected) {
  // A YNCA device that came up on its remembered shape re-asks every function in the background (100 ms per line,
  // the specification's pace) and writes its device object when that taught it something — the tree is final only
  // after it (measured 2026-09-30: a refresh that learned something wrote the device object after the upgrade
  // verdict). The refresh brackets itself with two debug lines, and its "started" line comes before the device's
  // "ready (YNCA)" line of the same start. Only the running process's lines count (the pid in the line): a refresh a
  // stopped process left open never ends.
  /** @type {string[]} */
  let open = [];
  const refreshed = async () => {
    const own = `${ADAPTER}.0 (${harness.adapterProcess?.pid}) `;
    const lines = harness
      .getLogs()
      .filter(l => l.raw.includes(own))
      .map(l => l.message);
    open = [];
    for (const id of connected) {
      const said = text => lines.filter(m => m.startsWith(`${id}: `) && m.endsWith(text)).length;
      const ynca = await harness.states.getStateAsync(`${NS}${id}.info.transports.ynca`);
      if (ynca?.val === true && said(" ready (YNCA)") === 0) {
        open.push(`${id} (no ready line)`);
      } else if (said(": background value refresh started (YNCA)") > said(": background value refresh ended (YNCA)")) {
        open.push(`${id} (refresh running)`);
      }
    }
    return open.length === 0;
  };
  if (!(await waitWindow("every YNCA background refresh ended", 180000, refreshed, 500))) {
    throw new Error(`YNCA not done in the running process: ${open.join(", ")}`);
  }
}

/**
 * Step of {@link waitForAdapterWork}: nothing in the tree changes any more.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness the harness
 */
async function treeQuiet(harness) {
  // Then quiet, over all the inventory records — whole objects (`native` too) and every value: the first values are
  // written without anybody waiting for them, the datapoint balance settles five seconds after the last device, and a
  // device object the refresh taught something is written within 4.5 s after it (the device patch window). Eight
  // unchanged readings a second apart cover both.
  let previous = "";
  let stable = 0;
  const quiet = async () => {
    const objects = await dumpObjects(harness);
    const fingerprint = JSON.stringify([objects, await dumpStates(harness)]);
    stable = fingerprint === previous && Object.keys(objects).length > 0 ? stable + 1 : 0;
    previous = fingerprint;
    return stable >= 8;
  };
  if (!(await waitWindow("the tree falls quiet", 120000, quiet))) {
    assert.ok(previous.length > "[{},{}]".length, "no objects created — the fixture devices did not reach the adapter");
    throw new Error("the object tree did not stay unchanged for eight seconds within two minutes");
  }
}

/**
 * Wait until the adapter has DONE its work: every fixture device built a tree and reported connected in the CURRENT
 * process, over every protocol its capture answers, every YNCA background refresh of that process ended, every device id
 * is decided, and the tree is quiet. Each step ends at what it observes; its cap is only the limit, and running into it
 * is red.
 *
 * ⚠️ On a SEEDED tree (the upgrade suite) the old conditions were true one second after the start: every device
 * already had its states, and the row count of an existing tree does not grow when the adapter merely refreshes
 * it. Three conditions close that: a device counts only once it REPORTS connected, the report must come from the
 * running process (its `info.connection` changed after the instance's `alive` last turned true — a start the
 * harness plays after an instance-object write, or a second start, leaves the previous process's `true` behind),
 * and the quiet tree compares object CONTENT, not the row count.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness the harness
 */
const waitForAdapterWork = workWaitOf(async function (harness) {
  const connected = await devicesConnected(harness);
  // `info.connection` is true with the FIRST protocol that answers; one that missed its first attempt is brought back on
  // a backoff and adds its datapoints then. Every protocol the capture answers must be up in the running process: the
  // start and the stop both write false, so a `true` of this process is newer than its `alive`.
  /** @type {string[]} */
  let missing = [];
  const everyProtocol = async () => {
    const alive = await harness.states.getStateAsync(`system.adapter.${ADAPTER}.0.alive`);
    missing = [];
    for (const { id, transports } of fixtures.devices.filter(device => connected.includes(device.id))) {
      for (const protocol of transports) {
        const state = await harness.states.getStateAsync(`${NS}${id}.info.transports.${protocol}`);
        if (state?.val !== true || !(state.lc >= alive?.lc)) {
          missing.push(`${id} (${protocol})`);
        }
      }
    }
    return missing.length === 0;
  };
  if (!(await waitWindow("every protocol of every fixture device connected", 120000, everyProtocol))) {
    throw new Error(`protocols that never connected: ${missing.join(", ")}`);
  }
  await refreshesEnded(harness, connected);
  // The id decision runs beside the connect report and reaches the device object with its last coalesced write, at a
  // moment nothing else shows: the mark itself is the end of it.
  /** @type {string[]} */
  let undecided = [];
  const idsDecided = async () => {
    undecided = [];
    for (const id of connected) {
      if ((await harness.objects.getObjectAsync(`${NS}${id}`))?.native?.idScheme !== 3) {
        undecided.push(id);
      }
    }
    return undecided.length === 0;
  };
  if (!(await waitWindow("every device id decided", 60000, idsDecided))) {
    throw new Error(`devices without a decided id (native.idScheme): ${undecided.join(", ")}`);
  }
  await treeQuiet(harness);
});

/**
 * The room a user built on the previous release: every previous device and its first datapoint. A device-id move
 * deletes the old tree, and js-controller takes every deleted id out of every enum (7.2.2 `_deleteObjects` →
 * `removeIdFromAllEnums`) — the move has to carry each membership to the new id, and an interrupted move (the
 * restart its own device-table write causes) must not lose them.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {Record<string, ioBroker.Object>} previous the previous release's inventory
 * @param {Record<string, ioBroker.Object>} kept the tree the current release builds — a datapoint the release removes
 *   (3.3.0: `advanced.inputNames.*`) leaves the room with its object, which is no lost membership
 * @returns {Promise<string[]>} the seeded members
 */
async function seedRoom(harness, previous, kept) {
  const members = [];
  for (const [id, obj] of Object.entries(previous)) {
    if (obj.type !== "device") {
      continue;
    }
    members.push(id);
    const first = Object.keys(previous)
      .filter(other => other.startsWith(`${id}.`) && previous[other].type === "state" && other in kept)
      .sort()[0];
    if (first) {
      members.push(first);
    }
  }
  await harness.objects.setObjectAsync(SEEDED_ROOM, {
    type: "enum",
    common: { name: "Inventory upgrade room", members },
    native: {},
  });
  return members;
}

/**
 * The device objects of a dump that do not run under their final 3.0.0 id — a missing mark
 * (`native.idScheme`), an id decided for the next start (`native.nextId`) or a move under way (`native.movingTo`, the
 * journal of `datapoint-move.ts`). Empty when every id is final.
 *
 * @param {Record<string, any>} objects a dump of the object tree
 * @returns {string[]} one line per device that is not final
 */
function devicesNotFinal(objects) {
  const out = [];
  for (const [id, obj] of Object.entries(objects)) {
    if (obj.type !== "device") {
      continue;
    }
    const { idScheme, nextId, movingTo } = obj.native ?? {};
    if (idScheme !== 3 || nextId || movingTo) {
      out.push(`${id}: ${JSON.stringify({ idScheme, nextId, movingTo })}`);
    }
  }
  return out;
}

/**
 * Join the fixtures to the device objects the adapter built for them — the `info.ip` datapoint the adapter
 * writes for every device is the one reliable join.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness the harness
 * @param {Record<string, any>} objects a dump of the object tree
 * @returns {Promise<Map<string, string>>} configured address → device object id
 */
async function deviceIdByIp(harness, objects) {
  const map = new Map();
  for (const [id, obj] of Object.entries(objects)) {
    if (obj.type === "device") {
      const ip = await harness.states.getStateAsync(`${id}.info.ip`);
      if (typeof ip?.val === "string") {
        map.set(ip.val, id);
      }
    }
  }
  return map;
}

/**
 * Every amplifier `volume` state in a dump, grouped by the device it belongs to — the main
 * zone's, zones 2–4 and Zone B. `advanced.maxVolume`, `sound.subwooferTrim` and the rest are other
 * datapoints on other scales and are none of this grouping's business.
 *
 * @param {Record<string, any>} objects a dump of the object tree
 * @returns {Map<string, {id: string, common: any}[]>} device object id → its volume states
 */
function volumeStatesOf(objects) {
  const byDevice = new Map();
  for (const [id, obj] of Object.entries(objects)) {
    const device = id.split(".").slice(0, 3).join(".");
    const relative = id.slice(device.length + 1);
    if (obj.type !== "state" || !VOLUME_ID.test(relative)) {
      continue;
    }
    byDevice.set(device, [...(byDevice.get(device) ?? []), { id, common: obj.common ?? {} }]);
  }
  return byDevice;
}

/**
 * Round 67: adapter-specific like the fixture feed. The previous release's dump carries ENCRYPTED_MARKER wherever the
 * adapter stored a secret encrypted with its installation's secret — no other controller can read that cipher. This
 * adapter stores no secret, its dump masks nothing: empty.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function restoreMaskedSecrets(harness) {}

/**
 * The capability profiles the adapter keeps in its data folder (`profiles.json`, one entry per device).
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @returns {Record<string, string>} device id → its profile as text
 */
function storedProfiles(harness) {
  const file = path.join(internals(harness).testDir, "iobroker-data", `${ADAPTER}.0`, "profiles.json");
  return Object.fromEntries(
    Object.entries(JSON.parse(fs.readFileSync(file, "utf8"))).map(([id, profile]) => [
      id,
      typeof profile === "string" ? profile : JSON.stringify(profile),
    ]),
  );
}

/**
 * A device the user of the previous release deleted from its card: the delete writes it to `excluded.json` in the
 * instance data folder (id, address, identity — the 3.4.0 form), and it must stay deleted after the update. Not a
 * fixture device — nothing answers at its address.
 */
const EXCLUDED_BEFORE = { id: "rx-v685-0a1b", ip: "127.0.0.250", identity: { serial: "0a1b2c3d" } };

/**
 * Round 75: adapter-specific like the fixture feed. The previous release's dump carries objects only; what it kept in
 * the instance data folder is not in it, and clearInstanceData has just emptied the folder. The fixture devices are
 * table rows of 3.4.0, which found none by searching (`discovered.json` stays unwritten) — what it does hold
 * is the exclusion list of a user who deleted a device.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 * @param {object} previous the previous release's dump
 */
async function seedInstanceData(harness, previous) {
  void previous;
  const dir = path.join(internals(harness).testDir, "iobroker-data", `${ADAPTER}.0`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "excluded.json"), JSON.stringify([EXCLUDED_BEFORE]));
}

/**
 * Round 171 (reported by yamaha): adapter-specific like feedFixtures. Since 3.5.0 the device list lives in the device
 * objects (krobi 2026-11-05 22:46, Werkbank round 170): every fixture device fixtureNative set up for this start gets its
 * device object the way this release stores a device entered by hand — `native.entered`, the id as its name
 * (`putEntered`); the typed row as the card's add dialog writes a device that does not answer (`addDevice`): the id
 * from the name the user typed (DB-04), that name as its display name, and the percent answer left unticked. Called
 * right after resetInstanceNative before every fresh start, never in the upgrade suites (their device table is the
 * previous release's, previousNative) and never on a running installation.
 *
 * @param {import("@iobroker/testing").IntegrationTestHarness} harness
 */
async function seedInstanceObjects(harness) {
  for (const row of seedRows) {
    const typed = row.id === undefined;
    const id = typed ? deviceIdFor({ name: row.name, ip: row.ip }, new Set()) : row.id;
    await harness.objects.setObjectAsync(`${NS}${id}`, {
      type: "device",
      common: { name: typed ? row.name : id },
      native: {
        ...(typed ? { volumeAsPercent: false, label: row.name, labelRank: LABEL_RANK_USER } : {}),
        entered: { name: id, ip: row.ip },
      },
    });
  }
}

/**
 * Round 173: adapter-specific like FIXTURE_NATIVE — the native fields the adapter stores encrypted with its installation's
 * secret (encrypt(); a test writes that form with harness.encryptValue()). Their cipher differs from controller to controller; dumpObjects writes
 * ENCRYPTED_MARKER in their place (maskEncrypted). Empty where the adapter encrypts nothing. What goes into a file in
 * the instance data folder instead says CLAUDE_PATTERNS.md, section native „Wohin“.
 *
 * @type {string[]}
 */
const ENCRYPTED_NATIVE = [];

/**
 * Adapter-specific: every object id the fixtures produce (parcelapp derives them from its fixture packages).
 *
 * @returns {string[]} the ids
 */
function expectedObjectIds() {
  return [];
}

/**
 * Round 189 (R189-33): adapter-specific like fixtureNative — the native 3.4.0 stored for the fixture devices: the device
 * table in the settings (the id beside the address, as 3.0.0 to 3.4.0 wrote it), the interface under its second key, and
 * without the two deletion options this release adds. The start takes the table over into the device objects.
 *
 * @returns {Promise<Record<string, unknown>>} the native for the upgrade suite's resetInstanceNative
 */
async function previousNative() {
  const { deleteRecordedStates, deleteRecordedHistory, ...native } = await fixtureNative();
  void deleteRecordedStates;
  void deleteRecordedHistory;
  return { ...native, networkInterface: "0.0.0.0", devices: fixtures.devices };
}

inventory({
  ENCRYPTED_NATIVE,
  FIXTURE_HOOKS,
  FIXTURE_NATIVE,
  LOCAL_STATES,
  MOVES,
  OUTAGE_SHOWN,
  PACING_HOOKS,
  REPORT_PERSONAL,
  SEND_CONFIRMED,
  expectedObjectIds,
  feedFixtures,
  feedReservedNames,
  fixtureNative,
  previousNative,
  restoreMaskedSecrets,
  seedInstanceData,
  seedInstanceObjects,
  waitForAdapterWork,
  suites(suite) {
    const previousFile = process.env.INVENTORY_PREVIOUS;
    // The second switch position, on the same fixtures. Unit tests cover the mapping; only
    // a full run proves that EVERY device class — dB receiver, numeric receiver, speaker,
    // soundbar, CD system, and the YNCA-only and XML-only receivers — actually reaches the
    // percent presentation, in every zone.
    //
    // Since 2.9.0 the switch is a DEVICE setting; the instance-wide one this suite writes is the
    // UPGRADE path, inherited once by a device that has no answer of its own. So the run proves
    // both at once: the inheritance, and the presentation on every device class.
    suite("volume as percent", getHarness => {
      let harness;
      let restarts;
      before(async function () {
        this.timeout(600000);
        harness = getHarness();
        clearInstanceData(harness);
        await resetInstanceNative(harness, await fixtureNative({ volumeAsPercent: true, typedRow: true }));
        await seedInstanceObjects(harness);
        await setSystemLanguage(harness, FIRST_LANGUAGE);
        restarts = playControllerRestarts(harness, null);
        await harness.startAdapterAndWait(false, adapterEnv());
        await waitForAdapterWork(harness);
        await restarts.done;
        await waitForAdapterWork(harness);
      });

      it("restarts at most once for its own instance object", function () {
        assert.deepStrictEqual(restarts.again, [], "the instance object changed again after the restart it caused");
      });

      it("every device took the inherited switch down as its own answer", async function () {
        this.timeout(60000);
        // Written down, not merely inherited: turning ONE device back later must not be undone
        // by the instance value still sitting in the instance object.
        const objects = await dumpObjects(harness);
        const devices = Object.entries(objects).filter(([id, obj]) => obj.type === "device" && id !== TYPED);
        assert.ok(devices.length > 0, "no device objects in the dump");
        for (const [id, obj] of devices) {
          assert.strictEqual(obj.native?.volumeAsPercent, true, `${id} did not record the switch`);
        }
      });

      it("turns every volume datapoint of every device into 0-100 %", async function () {
        this.timeout(60000);
        const objects = await dumpObjects(harness);
        const want = {
          role: "level.volume",
          unit: "%",
          min: 0,
          max: 100,
          step: 0.5,
          desc: EN.descVolumePercent,
        };
        const wrong = [];
        for (const states of volumeStatesOf(objects).values()) {
          for (const { id, common } of states) {
            const got = {
              role: common.role,
              unit: common.unit,
              min: common.min,
              max: common.max,
              step: common.step,
              desc: common.desc?.en,
            };
            if (JSON.stringify(got) !== JSON.stringify(want)) {
              wrong.push(`${id}: ${JSON.stringify(got)}`);
            }
          }
        }
        assert.deepStrictEqual(wrong, [], `volume datapoints not presented as percent:\n${wrong.join("\n")}`);
      });

      // The checks on the tree a fresh installation builds: the default-mode inventory the first suite wrote, held
      // against the same fixture devices running here (the values, the addresses, the data folder).
      it("runs every device under its final id — model and serial, the model alone without one", async function () {
        this.timeout(60000);
        const objects = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
        const devices = Object.keys(objects)
          .filter(id => objects[id].type === "device")
          .sort();
        const expected = fixtures.devices.map(device => `${NS}${device.id}`).sort();
        assert.deepStrictEqual(devices, expected, "the device ids are not the ones the 3.0.0 rule gives");
        assert.deepStrictEqual(devicesNotFinal(objects), [], "devices whose id is not final");
      });

      it("gives every device object one of the five pictograms, as an inline data URL", async function () {
        this.timeout(60000);
        // The value the admin gets is the SVG itself (data URL) — a path would land in a bare
        // <img> that keeps a fixed colour; the five constants are the only allowed values.
        const allowed = new Set(Object.values(DEVICE_TYPE_ICONS));
        const objects = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
        const devices = Object.entries(objects).filter(([, object]) => object.type === "device");
        assert.ok(devices.length > 0, "no device objects in the inventory");
        for (const [id, object] of devices) {
          const icon = object.common && object.common.icon;
          assert.ok(typeof icon === "string" && icon.startsWith("data:image/svg+xml;base64,"), `${id}: no inline icon`);
          assert.ok(allowed.has(icon), `${id}: common.icon is not one of the five pictograms`);
        }
      });

      it("every dropdown contains the value the device currently reports", async function () {
        this.timeout(60000);
        // A dropdown that lacks the value the receiver reports right now is the worst form of
        // the #619 class: the admin shows a raw value nobody can select back. Measured over
        // every string datapoint with a `states` map, against the live state the fixture seeded.
        const objects = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
        const misses = [];
        for (const [id, obj] of Object.entries(objects)) {
          const states = obj.common?.states;
          if (obj.type !== "state" || !states || typeof states !== "object" || obj.common.type !== "string") {
            continue;
          }
          const state = await harness.states.getStateAsync(id);
          const value = state?.val;
          if (typeof value === "string" && value.length > 0 && !(value in states)) {
            misses.push(`${id}: reports ${JSON.stringify(value)}, dropdown lacks it`);
          }
        }
        assert.deepStrictEqual(misses, [], `dropdowns that miss the live value:\n${misses.join("\n")}`);
      });

      it("no dropdown offers a value the device did not declare (where it declares one)", async function () {
        this.timeout(60000);
        // Where a fixture declares a list (XML Input_Sel_Item, desc.xml programs, MusicCast
        // getFeatures lists), the built dropdown must be a subset of it. A MusicCast list reaches
        // a YNCA-owned datapoint in the classic spelling, through the SAME dictionary the adapter
        // uses — an id the dictionary refuses fails here loudly instead of passing by vacuity.
        const objects = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
        const byIp = await deviceIdByIp(harness, objects);
        const violations = [];
        for (const fixture of loadFixtures()) {
          const deviceId = byIp.get(fixture.ip);
          assert.ok(deviceId, `no device object reports info.ip ${fixture.ip} (fixture ${fixture.id})`);
          for (const [relativeId, list] of Object.entries(declaredListsOf(fixture))) {
            const states = objects[`${deviceId}.${relativeId}`]?.common?.states;
            if (!states) {
              continue; // the datapoint does not exist on this device — not this assertion's question
            }
            const key = relativeId.replace(/^multiroom\.zone[234]\./, "");
            const translated = translateDeclaredStates(key, Object.fromEntries(list.map(v => [v, v]))) ?? {};
            const allowed = new Set([...list, ...Object.keys(translated)]);
            // What the device REPORTS is as good as declared: a receiver that lists only
            // "manual" as tone-control mode and answers "auto" (RX-A2070 capture) contradicts
            // itself, and the value it reports must stay selectable.
            const live = await harness.states.getStateAsync(`${deviceId}.${relativeId}`);
            if (typeof live?.val === "string") {
              allowed.add(live.val);
            }
            for (const value of Object.keys(states)) {
              if (!allowed.has(value)) {
                violations.push(`${fixture.id}.${relativeId}: offers ${JSON.stringify(value)}, not declared`);
              }
            }
          }
        }
        assert.deepStrictEqual(violations, [], `undeclared dropdown values:\n${violations.join("\n")}`);
      });

      it("no device mixes two volume scales across its zones", async function () {
        this.timeout(60000);
        // The BOUNDS may differ from zone to zone — a receiver declares its range per zone and
        // the RX-V6A really does say main 0…97 and zone 2 0…90.5, so a zone that reports its
        // own range is computed on that range. What must NOT differ is the SCALE the numbers
        // are in, and until 2.8.0 the RX-A2070 carried decibels in main and zone 2 and a raw
        // step count in zone 3 — one device, two scales.
        const objects = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
        const mixed = [];
        for (const [device, states] of volumeStatesOf(objects)) {
          const scales = new Set(states.map(s => `${s.common.unit || "(none)"} step ${s.common.step}`));
          if (scales.size > 1) {
            mixed.push(`${device}: ${[...scales].join(" vs ")}`);
          }
        }
        assert.deepStrictEqual(mixed, [], `devices carrying two volume scales:\n${mixed.join("\n")}`);
      });

      it("every volume datapoint carries the bounds its zone declares", async function () {
        this.timeout(60000);
        const objects = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
        const bare = [];
        for (const states of volumeStatesOf(objects).values()) {
          for (const { id, common } of states) {
            const usable =
              typeof common.min === "number" &&
              typeof common.max === "number" &&
              typeof common.step === "number" &&
              common.max > common.min;
            if (!usable) {
              bare.push(`${id}: min=${common.min} max=${common.max} step=${common.step}`);
            }
          }
        }
        assert.deepStrictEqual(bare, [], `volume datapoints without usable bounds:\n${bare.join("\n")}`);

        // And those bounds are the DECLARED ones — taken, never derived: the display range where
        // the zone declares a display of its own (decibels, or the plain number scale), the raw
        // wire range where it declares none. A fixture that speaks no MusicCast declares nothing
        // here; its volume comes from the YNCA or XML catalog and is not this assertion's question.
        const byIp = await deviceIdByIp(harness, objects);
        const wrong = [];
        for (const fixture of loadFixtures()) {
          const deviceId = byIp.get(fixture.ip);
          assert.ok(deviceId, `no device object reports info.ip ${fixture.ip} (fixture ${fixture.id})`);
          for (const [relative, ranges] of Object.entries(declaredVolumeRangesOf(fixture))) {
            const common = objects[`${deviceId}.${relative}`]?.common;
            if (!common) {
              continue; // the zone builds no volume datapoint at all
            }
            const want = common.unit === "dB" ? ranges.db : (ranges.numeric ?? ranges.raw);
            const got = { min: common.min, max: common.max, step: common.step };
            if (!want || JSON.stringify(got) !== JSON.stringify(want)) {
              wrong.push(`${fixture.id}.${relative}: carries ${JSON.stringify(got)}, declares ${JSON.stringify(want)}`);
            }
          }
        }
        assert.deepStrictEqual(wrong, [], `volume bounds that are not the declared ones:\n${wrong.join("\n")}`);
      });

      it("the datapoints 2.8.0 removed are gone from the whole tree", async function () {
        this.timeout(60000);
        // Removal by attrition would leave them here on the FIRST start after the update, which
        // reads like a failure; they go through the explicit removal path instead.
        const objects = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
        const leftovers = Object.keys(objects).filter(id => REMOVED_IN_2_8_0.includes(id.split(".").pop() ?? ""));
        assert.deepStrictEqual(leftovers, [], `removed datapoints still in the tree:\n${leftovers.join("\n")}`);
      });

      it("input survived the removal of inputText, with its labels", async function () {
        this.timeout(60000);
        // `inputText` carried the plain-text source name. It went because `input` has carried the
        // same names as its dropdown LABELS since 2.7.2 — so a regression that took the labels
        // away would turn this removal into a loss of information.
        const objects = JSON.parse(fs.readFileSync(INVENTORY, "utf8"));
        const devices = Object.keys(objects).filter(id => objects[id].type === "device");
        assert.strictEqual(devices.length, FIXTURE_DEVICES, `only ${devices.length} devices in the dump`);
        const bare = [];
        for (const device of devices) {
          const states = objects[`${device}.input`]?.common?.states;
          const labelled = states && typeof states === "object" && Object.keys(states).length > 0;
          if (!labelled) {
            bare.push(`${device}.input: ${states ? "no labels" : "missing"}`);
          }
        }
        assert.deepStrictEqual(bare, [], `input datapoints without labels:\n${bare.join("\n")}`);
      });

      // The profile is the one persisted memory per device: parsed declarations only, never raw XML (desc.xml is
      // 90–160 KB). Since 3.5.0 it lives in the data folder, and nothing of it stays in the device object.
      it("keeps every device's capability profile small and out of the device object", async function () {
        this.timeout(60000);
        const objects = await dumpObjects(harness);
        const profiles = storedProfiles(harness);
        const wrong = [];
        for (const { id } of fixtures.devices) {
          const size = profiles[id]?.length ?? 0;
          if (size === 0 || size >= 40000) {
            wrong.push(`${id}: a profile of ${size} bytes (limit 40000)`);
          }
          for (const key of ["capabilityProfile", "probeCache", "yncaAvail", "purgeVersion"]) {
            if ((objects[`${NS}${id}`]?.native?.[key] ?? null) !== null) {
              wrong.push(`${id}: native.${key} is still in the device object`);
            }
          }
        }
        assert.deepStrictEqual(wrong, [], `capability profiles:\n${wrong.join("\n")}`);
      });

      // DB-04, round 105: the id of a typed device that never answered falls back to the room name the user gave it — neither
      // the file name nor the content of its report may carry that name.
      it("keeps the name of a typed device out of its report", async function () {
        this.timeout(REPORT_DEADLINE_MS + 60000);
        await harness.enableSendTo();
        const started = await askDiagnostics(harness, { action: "start", device: TYPED.slice(NS.length) });
        assert.ok(typeof started?.job === "string", `the start answered ${JSON.stringify(started)}`);
        /** @type {{ pending?: boolean, fileName?: string, content?: string } | undefined} */
        let answer;
        const done = async () => {
          answer = await askDiagnostics(harness, { action: "result", job: started.job });
          return !answer?.pending;
        };
        assert.ok(
          await waitWindow("the report of the typed device", REPORT_DEADLINE_MS, done, REPORT_POLL_MS),
          "no report",
        );
        assert.ok(answer?.fileName && answer?.content, `no report: ${JSON.stringify(answer).slice(0, 300)}`);
        const name = new RegExp(TYPED_ROW.name, "i");
        assert.ok(!name.test(answer.fileName), `the file name carries the name: ${answer.fileName}`);
        const at = answer.content.search(name);
        assert.strictEqual(
          at,
          -1,
          `the content carries the name: …${answer.content.slice(Math.max(0, at - 80), at + 80)}…`,
        );
      });

      it("covers exactly the datapoints the default mode builds", async function () {
        this.timeout(60000);
        // Without this the assertion above could pass by vacuity: a device class that silently
        // stopped building `volume` in percent mode would simply not be checked.
        const ids = tree =>
          [...volumeStatesOf(tree).values()]
            .flat()
            .map(state => state.id)
            .sort();
        const truth = ids(JSON.parse(fs.readFileSync(INVENTORY, "utf8")));
        const percent = ids(await dumpObjects(harness));
        assert.ok(truth.length > 0, "the default-mode inventory carries no volume datapoint");
        assert.deepStrictEqual(percent, truth, "the percent tree carries other volume datapoints than the default one");
      });
    });
    if (previousFile && fs.existsSync(previousFile)) {
      // Y-01 (krobi 2026-10-02, 2026-10-06 15:30): datapoints change only with the receiver switched on. The RX-V6A and
      // RX-V473 captures are standby: updated in that state, their read-in stays open — no object may change, and no
      // value may arrive in a form its stored object does not have (server test 2026-10-06: a boolean in the text
      // datapoint sound.adaptiveDrc).
      suite("upgrade with the receivers switched off", getHarness => {
        let harness;
        let restarts;
        /** @type {string[]} */
        let roomMembers = [];
        const previous = JSON.parse(fs.readFileSync(previousFile, "utf8"));
        before(async function () {
          this.timeout(900000);
          harness = getHarness();
          clearInstanceData(harness);
          const watch = await watchObjectWrites(harness);
          await seedPrevious(harness, previous);
          await seedInstanceData(harness, previous);
          await restoreMaskedSecrets(harness);
          roomMembers = await seedRoom(harness, previous, JSON.parse(fs.readFileSync(INVENTORY, "utf8")));
          await resetInstanceNative(harness, await previousNative());
          // Back to the state the captures show — the fixtures start switched on.
          fixtures.power(false);
          await setSystemLanguage(harness, FIRST_LANGUAGE);
          restarts = playControllerRestarts(harness, watch);
          await harness.startAdapterAndWait(false, adapterEnv());
          await waitForAdapterWork(harness);
          await restarts.done;
          await waitForAdapterWork(harness);
        });

        it("a receiver read switched off keeps every object as it was, and every value fits its object", async function () {
          this.timeout(60000);
          const live = await dumpObjects(harness);
          const states = await dumpStates(harness);
          // MusicCast and XML read standby-independent, so a device of theirs alone completes its read-in switched off;
          // only the YNCA receivers in standby stay open.
          const profiles = storedProfiles(harness);
          const open = fixtures.devices
            .filter(({ id }) => !(profiles[id] ?? "").includes("settledVersion"))
            .map(({ id }) => `${NS}${id}`);
          assert.ok(open.length > 0, "no device kept its read-in open — the suite would prove nothing");
          const under = id => open.some(device => id.startsWith(`${device}.`));
          const changed = [];
          for (const [id, before] of Object.entries(previous)) {
            if (before.type !== "state" || !under(id)) {
              continue;
            }
            const now = live[id];
            if (!now) {
              changed.push(`${id}: deleted`);
              continue;
            }
            for (const field of ["type", "role", "unit", "min", "max", "step"]) {
              if (
                before.common?.[field] !== undefined &&
                canonical(now.common?.[field]) !== canonical(before.common[field])
              ) {
                changed.push(
                  `${id}: ${field} ${JSON.stringify(before.common[field])} became ${JSON.stringify(now.common?.[field])}`,
                );
              }
            }
            for (const key of Object.keys(before.common?.states ?? {})) {
              if (!now.common?.states || !(key in now.common.states)) {
                changed.push(`${id}: list entry ${key} gone`);
              }
            }
          }
          for (const [id, state] of Object.entries(states)) {
            const type = live[id]?.common?.type;
            if (
              under(id) &&
              ["boolean", "number", "string"].includes(type) &&
              state.val !== null &&
              typeof state.val !== type
            ) {
              changed.push(`${id}: a ${typeof state.val} value in a ${type} datapoint`);
            }
          }
          assert.deepStrictEqual(changed, [], `a switched-off receiver changed:\n${changed.join("\n")}`);
        });

        // The discovery-schema jump of an update drops every device's learned memory
        // (`native.capabilityProfile`) — the device's own settings and what it is known by live in their
        // own keys next to it and must come through unchanged; the model is kept outside the
        // memory so an offline migrated receiver is still recognised by it (audit 2026-09-24, A22).
        it("every device keeps its settings, identity and label, and carries its model", async function () {
          this.timeout(60000);
          const live = await dumpObjects(harness);
          const lost = [];
          for (const [id, obj] of Object.entries(previous)) {
            if (obj.type !== "device") {
              continue;
            }
            if (live[id]?.type !== "device") {
              lost.push(`${id}: gone after the update`);
              continue;
            }
            // No `source`: since Y-27 a device carries no marker of how it got into the list. An identity stores an
            // unknown field as `null` (both fields always present) — the same identity as one without the field.
            const known = (key, value) =>
              key === "identity" && value && typeof value === "object"
                ? Object.fromEntries(Object.entries(value).filter(([, field]) => field !== null))
                : value;
            for (const key of ["volumeAsPercent", "identity", "label", "labelRank"]) {
              if (
                obj.native?.[key] !== undefined &&
                canonical(known(key, live[id]?.native?.[key])) !== canonical(known(key, obj.native[key]))
              ) {
                lost.push(
                  `${id}: native.${key} ${JSON.stringify(obj.native[key])} became ${JSON.stringify(live[id]?.native?.[key])}`,
                );
              }
            }
            const model = await harness.states.getStateAsync(`${id}.info.model`);
            if (typeof model?.val === "string" && model.val !== "" && live[id]?.native?.model !== model.val) {
              lost.push(
                `${id}: reports model ${model.val} but native.model is ${JSON.stringify(live[id]?.native?.model)}`,
              );
            }
          }
          assert.deepStrictEqual(lost, [], `device settings an update did not keep:\n${lost.join("\n")}`);
        });

        it("every device runs under its final id", async function () {
          this.timeout(60000);
          const live = await dumpObjects(harness);
          assert.deepStrictEqual(devicesNotFinal(live), [], "devices whose id is not final");
          const devices = Object.keys(live)
            .filter(id => live[id].type === "device")
            .sort();
          const expected = fixtures.devices.map(device => `${NS}${device.id}`).sort();
          assert.deepStrictEqual(devices, expected, "the device ids after the update are not the 3.0.0 ones");
        });

        // The room a user built keeps every member, and every one of them exists (audit 2026-09-29, A23).
        it("keeps every room assignment of the user", async function () {
          this.timeout(60000);
          const room = await harness.objects.getObjectAsync(SEEDED_ROOM);
          const members = room?.common?.members ?? [];
          const live = await dumpObjects(harness);
          const dead = members.filter(id => !(id in live));
          assert.deepStrictEqual(dead, [], `room members that point nowhere:\n${dead.join("\n")}`);
          assert.strictEqual(
            members.length,
            roomMembers.length,
            `the room lists ${members.length} of the ${roomMembers.length} seeded members`,
          );
        });

        it("keeps a device the user deleted before the update deleted", function () {
          const file = path.join(internals(harness).testDir, "iobroker-data", `${ADAPTER}.0`, "excluded.json");
          const excluded = JSON.parse(fs.readFileSync(file, "utf8"));
          assert.ok(
            excluded.some(entry => entry.id === EXCLUDED_BEFORE.id),
            `the exclusion of ${EXCLUDED_BEFORE.id} did not survive the update: ${JSON.stringify(excluded)}`,
          );
        });
      });
    }
  },
  suiteState: () => ({ fixtures: fixtures !== undefined, seedRows: seedRows.map(row => ({ ...row })) }),
  restoreState: state => {
    seedRows = state.seedRows.map(row => ({ ...row }));
    if (!state.fixtures && fixtures !== undefined) {
      void stopFixtures();
    }
  },
});
