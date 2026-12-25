import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { catalogToObjects } from "./catalog/build-objects";
import { YNCA_CATALOG } from "./ynca/catalog";
import { XML_AMP_CATALOG } from "./xml/catalog";
import { parseYxcFeatures } from "./yxc/capability";
import { mapYxcToObjects } from "./yxc/object-mapper";
import type { DiscoveredDevice } from "./discovery";
import type { DeviceRecord } from "./types";
import {
  formDiffers,
  boundsOfCommon,
  isDottedQuad,
  isUsefulDeviceName,
  LABEL_RANK,
  legacyDeviceRow,
  mergeDiscovered,
  childlessChannelIds,
  deviceRows,
  neverWrittenStateIds,
  labelRankOf,
  nextDeviceLabel,
  parseDevices,
  unionDevices,
  RENAMED_CHANNELS,
  RENAMED_STATE_IDS,
  renamedObjectIds,
  rowDeviceId,
  sanitizeId,
  staleObjects,
  stripNamespace,
  writeOnlyStateIds,
} from "./pure-helpers";

describe("legacyDeviceRow", () => {
  test("carries over the old single ip when the table is empty", () => {
    expect(legacyDeviceRow({ ip: "1.2.3.4" })).toEqual({ name: "1.2.3.4", ip: "1.2.3.4" });
  });

  test("handles the capitalized legacy IP key", () => {
    expect(legacyDeviceRow({ IP: "1.2.3.4" })).toEqual({ name: "1.2.3.4", ip: "1.2.3.4" });
  });

  test("does nothing when the devices table is already populated", () => {
    expect(legacyDeviceRow({ ip: "1.2.3.4", devices: [{ name: "a", ip: "5.6.7.8" }] })).toBeUndefined();
  });

  test("does nothing without a legacy ip", () => {
    expect(legacyDeviceRow({ devices: [] })).toBeUndefined();
  });

  test("strips a :port suffix (the old HTTP lib accepted host:port; our transports must not)", () => {
    expect(legacyDeviceRow({ ip: "1.2.3.4:80" })).toEqual({ name: "1.2.3.4", ip: "1.2.3.4" });
  });

  test("carries a hostname over unchanged (the old adapter resolved names too)", () => {
    expect(legacyDeviceRow({ ip: "receiver.fritz.box" })).toEqual({
      name: "receiver.fritz.box",
      ip: "receiver.fritz.box",
    });
    expect(legacyDeviceRow({ ip: " receiver.fritz.box:8080 " })).toEqual({
      name: "receiver.fritz.box",
      ip: "receiver.fritz.box",
    });
  });
});

describe("upgrade path from the original 0.5.4 adapter (the ~800 existing installs)", () => {
  // The COMPLETE object tree the original adapter created: all 46 unique ids from its
  // io-package.json instanceObjects (verified against the live community master), plus the
  // ids its soef layer created dynamically at runtime (inputEnum, SystemConfig.features,
  // Realtime.online/reconnect/raw and one Realtime.<SUBUNIT>.<FUNC> per received YNCA line).
  const NS = "yamaha.0";
  const legacyRelativeIds = [
    // channels/devices
    "Commands",
    "Realtime",
    "SystemConfig",
    // instanceObjects states
    "Realtime.MAIN.PWR",
    "SystemConfig.name",
    "SystemConfig.version",
    "Commands.xmlCommand",
    "Commands.command",
    "Commands.webradio",
    "Commands.volumeUp",
    "Commands.volumeDown",
    "Commands.adjustVolume",
    "Commands.toggleMute",
    "Commands.stop",
    "Commands.pause",
    "Commands.skip",
    "Commands.rewind",
    "Commands.partyModeVolumeUp",
    "Commands.partyModeVolumeDown",
    "Commands.InputTo",
    "Commands.zone",
    "volume",
    "input",
    "surround",
    "mute",
    "power",
    "refresh",
    "YPAOVolume",
    "extraBass",
    "adaptiveDRC",
    "partyMode",
    "hdmiOut1",
    "hdmiOut2",
    "pureDirect",
    "bass",
    "treble",
    "subwooferLevel",
    "dialogLift",
    "dialogLevel",
    "scene",
    "zone1",
    "zone2",
    "zone3",
    "zone4",
    "powerAllZones",
    "sleep",
    // runtime-created by the old soef layer
    "inputEnum",
    "SystemConfig.features",
    "Realtime.online",
    "Realtime.reconnect",
    "Realtime.raw",
    "Realtime.MAIN",
    "Realtime.MAIN.VOL",
    "Realtime.ZONE2",
    "Realtime.ZONE2.PWR",
    "Realtime.SYS",
    "Realtime.SYS.MODELNAME",
  ];

  test("migrating the old config and cleaning up removes EVERY legacy object and keeps info", () => {
    // Step 1: the old native config carries one receiver ip — it becomes the device table row.
    const row = legacyDeviceRow({ ip: "192.168.1.50", intervall: 120, useRealtime: true });
    expect(row).toEqual({ name: "192.168.1.50", ip: "192.168.1.50" });
    const devices = parseDevices([row]);
    expect(devices).toEqual([
      // Its name is the address the migration wrote: a MIGRATED row, which follows the device
      // to a new address like a discovered one (nobody typed that address).
      { id: "192_168_1_50", ip: "192.168.1.50", source: "migrated" },
    ]);

    // Step 2: start-up cleanup sees the full legacy tree plus our own info objects.
    const existing = [`${NS}.info`, `${NS}.info.connection`, ...legacyRelativeIds.map(id => `${NS}.${id}`)];
    const deviceIds = new Set(devices.map(d => d.id));
    const stale = staleObjects(existing, deviceIds, NS);

    // EVERY legacy object is removed — none survives, none is missed…
    expect(new Set(stale)).toEqual(new Set(legacyRelativeIds.map(id => `${NS}.${id}`)));
    // …the adapter's own info branch is untouched…
    expect(stale).not.toContain(`${NS}.info`);
    expect(stale).not.toContain(`${NS}.info.connection`);
    // …and children are deleted before their parents (deepest first).
    expect(stale.indexOf(`${NS}.Realtime.MAIN.PWR`)).toBeLessThan(stale.indexOf(`${NS}.Realtime.MAIN`));
    expect(stale.indexOf(`${NS}.Realtime.MAIN`)).toBeLessThan(stale.indexOf(`${NS}.Realtime`));
  });

  test("the migrated device's new subtree is never touched by the cleanup", () => {
    const existing = [
      `${NS}.192_168_1_50`,
      `${NS}.192_168_1_50.power`,
      `${NS}.192_168_1_50.info.connection`,
      `${NS}.power`, // legacy leftover
    ];
    const stale = staleObjects(existing, new Set(["192_168_1_50"]), NS);
    expect(stale).toEqual([`${NS}.power`]);
  });

  test("an empty old ip migrates nothing and the cleanup deletes nothing (no-wipe guard)", () => {
    // ip "" was the old default before its discovery filled it — no row, no devices, and
    // the empty-table guard must keep the whole tree until discovery finds the receiver.
    expect(legacyDeviceRow({ ip: "" })).toBeUndefined();
    const existing = legacyRelativeIds.map(id => `${NS}.${id}`);
    expect(staleObjects(existing, new Set(), NS)).toEqual([]);
  });
});

describe("mergeDiscovered", () => {
  test("turns a fresh discovery into device records", () => {
    // A find without model or serial: its advertised name, as an id segment (3.0.0 id rule).
    expect(mergeDiscovered([], [{ ip: "1.1.1.1", name: "Living" }])).toEqual([{ id: "living", ip: "1.1.1.1" }]);
    expect(
      mergeDiscovered([], [{ ip: "1.1.1.1", name: "Living", model: "RX-V6A", identity: { serial: "0A1B2C3D" } }]),
    ).toEqual([{ id: "rx-v6a-2c3d", ip: "1.1.1.1", model: "RX-V6A", identity: { serial: "0A1B2C3D" } }]);
  });

  test("keeps a known device the scan did not find this run (standby)", () => {
    expect(mergeDiscovered([{ id: "Living", ip: "1.1.1.1" }], [])).toEqual([{ id: "Living", ip: "1.1.1.1" }]);
  });

  test("keeps the known id when the device renamed itself — the id carries the whole object tree", () => {
    // The address is already claimed by the remembered record, so the new name does not open a
    // second tree; renaming a receiver must not orphan its history and visualisation bindings.
    expect(mergeDiscovered([{ id: "Living", ip: "1.1.1.1" }], [{ ip: "1.1.1.1", name: "Renamed" }])).toEqual([
      { id: "Living", ip: "1.1.1.1" },
    ]);
  });

  test("adds a newly discovered address to the known ones", () => {
    expect(mergeDiscovered([{ id: "Living", ip: "1.1.1.1" }], [{ ip: "2.2.2.2", name: "Kitchen" }])).toEqual([
      { id: "Living", ip: "1.1.1.1" },
      { id: "kitchen", ip: "2.2.2.2" },
    ]);
  });

  test("falls back to the ip as id when a device advertises no name", () => {
    expect(mergeDiscovered([], [{ ip: "3.3.3.3", name: "" }])).toEqual([{ id: "3-3-3-3", ip: "3.3.3.3" }]);
  });

  test("carries a new address over when the same device moved (DHCP), instead of dropping it", () => {
    // Keyed by address this was a dead end: the remembered record kept 1.1.1.1, the same
    // receiver found at 9.9.9.9 produced the same id, and the id clash dropped it — the device
    // stayed offline for good. Identity is the id, so the address simply follows.
    const collisions: Array<[string, string]> = [];
    expect(
      mergeDiscovered([{ id: "Living", ip: "1.1.1.1" }], [{ ip: "9.9.9.9", name: "Living" }], (dropped, takenId) =>
        collisions.push([dropped, takenId]),
      ),
    ).toEqual([{ id: "Living", ip: "9.9.9.9" }]);
    expect(collisions).toEqual([]);
  });

  test("a remembered device found at an address another remembered record holds keeps its id and takes the address", () => {
    // Identity is the id: the remembered record wins over the address owner. Without the
    // `remembered` lookup the found device would be treated as a stranger on Kitchen's address,
    // reported as a collision and dropped — Living would stay at its dead 1.1.1.1 forever
    // (mutation S4, 2026-09-08).
    const collisions: Array<[string, string]> = [];
    expect(
      mergeDiscovered(
        [
          { id: "Living", ip: "1.1.1.1" },
          { id: "Kitchen", ip: "2.2.2.2" },
        ],
        [{ ip: "2.2.2.2", name: "Living" }],
        (dropped, takenId) => collisions.push([dropped, takenId]),
      ),
    ).toEqual([
      { id: "Living", ip: "2.2.2.2" },
      { id: "Kitchen", ip: "2.2.2.2" },
    ]);
    expect(collisions).toEqual([]);
  });

  test("does not mutate the remembered records handed in", () => {
    const known = [{ id: "Living", ip: "1.1.1.1" }];
    mergeDiscovered(known, [{ ip: "9.9.9.9", name: "Living" }]);
    expect(known).toEqual([{ id: "Living", ip: "1.1.1.1" }]);
  });

  test("skips a DIFFERENT device sitting on an address another record already claims — and reports it", () => {
    const collisions: Array<[string, string]> = [];
    expect(
      mergeDiscovered([{ id: "Living", ip: "1.1.1.1" }], [{ ip: "1.1.1.1", name: "Kitchen" }], (dropped, takenId) =>
        collisions.push([dropped, takenId]),
      ),
    ).toEqual([{ id: "Living", ip: "1.1.1.1" }]);
    expect(collisions).toEqual([["Kitchen", "Living"]]);
  });

  test("never lets a discovery claim the adapter's own info channel", () => {
    const collisions: Array<[string, string]> = [];
    expect(
      mergeDiscovered([], [{ ip: "4.4.4.4", name: "info" }], (dropped, takenId) => collisions.push([dropped, takenId])),
    ).toEqual([{ id: "info-2", ip: "4.4.4.4" }]);
    expect(collisions).toEqual([]);
  });
});

describe("staleObjects", () => {
  test("keeps info and configured devices, deletes the rest deepest-first", () => {
    const existing = [
      "yamaha.0.info",
      "yamaha.0.info.connection",
      "yamaha.0.living",
      "yamaha.0.living.power",
      "yamaha.0.oldDevice",
      "yamaha.0.oldDevice.legacyState",
    ];
    expect(staleObjects(existing, new Set(["living"]), "yamaha.0")).toEqual([
      "yamaha.0.oldDevice.legacyState",
      "yamaha.0.oldDevice",
    ]);
  });

  test("keeps a configured device even before its subtree exists, and never touches info", () => {
    expect(staleObjects(["yamaha.0.info", "yamaha.0.living"], new Set(["living"]), "yamaha.0")).toEqual([]);
  });

  test("deletes nothing when no devices are configured (never wipe on an empty table)", () => {
    const existing = ["yamaha.0.info", "yamaha.0.living.power", "yamaha.0.old.state"];
    expect(staleObjects(existing, new Set(), "yamaha.0")).toEqual([]);
  });

  // Switching the network search off is a configuration change, not a delete. Before 2.9.1 the
  // first hand-entered receiver took every found one's tree with it — history and VIS bindings
  // included — because the run only ever knew the devices it was starting.
  test("keeps the tree of a device the discovery store still remembers, even though it is idle", () => {
    const existing = [
      "yamaha.0.info",
      "yamaha.0.living",
      "yamaha.0.living.power",
      "yamaha.0.found",
      "yamaha.0.found.volume",
      "yamaha.0.gone",
      "yamaha.0.gone.volume",
    ];
    expect(staleObjects(existing, new Set(["living"]), "yamaha.0", new Set(["found"]))).toEqual([
      "yamaha.0.gone.volume",
      "yamaha.0.gone",
    ]);
  });

  // The other half of the same rule: deleting a device on its card takes the record out of the
  // discovery store, so the id stops being remembered and the next start clears the tree.
  test("a device the store no longer holds is stale again", () => {
    const existing = ["yamaha.0.living", "yamaha.0.found", "yamaha.0.found.volume"];
    expect(staleObjects(existing, new Set(["living"]), "yamaha.0", new Set())).toEqual([
      "yamaha.0.found.volume",
      "yamaha.0.found",
    ]);
  });
});

describe("mergeDiscovered by identity", () => {
  const v6a = { serial: "0A1B2C3D", mac: "00A0DE0A1B2C" };

  // Review 2026-10-05, A33 (proof test merge-discovered): a record stored before its identity was known went to the
  // first same-named find in MAC order — the speaker at ANOTHER address took the tree, the one at the record's own
  // address got a fresh one.
  test("a record without identity goes to the same-named find at its own address", () => {
    const known = [{ id: "Wohnzimmer", ip: "192.168.1.20" }];
    const merged = mergeDiscovered(known, [
      {
        ip: "192.168.1.20",
        name: "Wohnzimmer",
        model: "WX-030",
        identity: { serial: "0E897553", mac: "FF00DED4F504" },
      },
      {
        ip: "192.168.1.21",
        name: "Wohnzimmer",
        model: "WX-030",
        identity: { serial: "0A1B2B3C", mac: "00A0DED4F505" },
      },
    ]);
    expect(merged.find(r => r.id === "Wohnzimmer")).toMatchObject({
      ip: "192.168.1.20",
      identity: { serial: "0E897553" },
    });
    expect(merged.find(r => r.identity?.serial === "0A1B2B3C")?.id).toBe("wx-030-2b3c");
  });

  test("two new devices whose serials end alike: the one with the lower SERIAL gets the short id", () => {
    // Ordered by MAC, the higher serial (lower MAC) took the short id — the id move orders by serial.
    const merged = mergeDiscovered(
      [],
      [
        { ip: "10.0.0.6", name: "B", model: "WX-030", identity: { serial: "0F112B3C", mac: "00A0DE000001" } },
        { ip: "10.0.0.5", name: "A", model: "WX-030", identity: { serial: "0E1A2B3C", mac: "00A0DE000009" } },
      ],
    );
    expect(merged.map(r => [r.ip, r.id])).toEqual([
      ["10.0.0.5", "wx-030-2b3c"],
      ["10.0.0.6", "wx-030-0f112b3c"],
    ]);
  });

  test("a renamed device at a new address keeps its id when the identity matches", () => {
    // The serial survives what the name and the address do not — the id (and the tree) stays.
    const known = [{ id: "Yamaha_RX-V6a", ip: "1.1.1.10", identity: v6a }];
    const found = [{ ip: "1.1.1.20", name: "Wohnzimmer", identity: v6a, services: { yxc: true, xml: true } }];
    expect(mergeDiscovered(known, found)).toEqual([
      { id: "Yamaha_RX-V6a", ip: "1.1.1.20", identity: v6a, services: { yxc: true, xml: true } },
    ]);
  });

  test("learns the identity and the services onto a record that matched by id", () => {
    const known = [{ id: "Living", ip: "1.1.1.1" }];
    expect(
      mergeDiscovered(known, [{ ip: "1.1.1.1", name: "Living", identity: v6a, services: { yxc: false, xml: true } }]),
    ).toEqual([{ id: "Living", ip: "1.1.1.1", identity: v6a, services: { yxc: false, xml: true } }]);
  });

  test("a new device carries its identity and services from the first find on", () => {
    expect(
      mergeDiscovered([], [{ ip: "2.2.2.2", name: "Kitchen", identity: v6a, services: { yxc: true, xml: false } }]),
    ).toEqual([{ id: "kitchen", ip: "2.2.2.2", identity: v6a, services: { yxc: true, xml: false } }]);
  });

  // Another device with the same (sanitised) name took the record's address and identity over,
  // and with both answering in one search the real one vanished (audit 2026-09-24, A4).
  test("a different device with the same name gets its own id, not the known one's", () => {
    const known = [{ id: "Living", ip: "1.1.1.10", identity: v6a }];
    const stranger = { ip: "1.1.1.30", name: "Living", identity: { serial: "0E897553" } };
    const collisions: string[] = [];
    const merged = mergeDiscovered(known, [stranger], (dropped, taken) => collisions.push(`${dropped}→${taken}`));
    expect(merged).toEqual([
      { id: "Living", ip: "1.1.1.10", identity: v6a },
      { id: "living", ip: "1.1.1.30", identity: { serial: "0E897553" } },
    ]);
    expect(collisions).toEqual([]);
    // Both answering in one search: the real one keeps its record, the stranger gets its own.
    const both = mergeDiscovered(known, [stranger, { ip: "1.1.1.10", name: "Living", identity: v6a }]);
    expect(both).toEqual([
      { id: "Living", ip: "1.1.1.10", identity: v6a },
      { id: "living", ip: "1.1.1.30", identity: { serial: "0E897553" } },
    ]);
  });

  test("identity wins over a name that maps to another record's id", () => {
    // Device A was renamed to what B is called: the serial says it is A, so A moves and B stays.
    const known = [
      { id: "A", ip: "1.1.1.1", identity: v6a },
      { id: "B", ip: "2.2.2.2", identity: { serial: "0E897553" } },
    ];
    const merged = mergeDiscovered(known, [{ ip: "3.3.3.3", name: "B", identity: v6a }]);
    expect(merged.find(r => r.id === "A")?.ip).toBe("3.3.3.3");
    expect(merged.find(r => r.id === "B")?.ip).toBe("2.2.2.2");
  });

  test("without identity a different device with a used address is still a collision", () => {
    const collisions: Array<[string, string]> = [];
    mergeDiscovered([{ id: "Living", ip: "1.1.1.1", identity: v6a }], [{ ip: "1.1.1.1", name: "Kitchen" }], (d, t) =>
      collisions.push([d, t]),
    );
    expect(collisions).toEqual([["Kitchen", "Living"]]);
  });

  test("a remembered identity is kept when this find carries none", () => {
    expect(
      mergeDiscovered([{ id: "Living", ip: "1.1.1.1", identity: v6a }], [{ ip: "1.1.1.1", name: "Living" }]),
    ).toEqual([{ id: "Living", ip: "1.1.1.1", identity: v6a }]);
  });
});

// 2026-12-25: receivers without serial and MAC advertise their model as their name. The name pointed every one of them at
// the first record, so the second one's address went into it — both records stood at one address.
describe("mergeDiscovered: receivers of one model without an identity", () => {
  const model = "RX-V473";
  const known = [
    { id: "rx-v473", ip: "192.168.1.51", model },
    { id: "rx-v473-2", ip: "192.168.1.60", model },
  ];
  const at = (ip: string, name = model): { ip: string; name: string; model: string } => ({ ip, name, model });
  const places = (records: Array<{ id: string; ip: string }>): string[][] => records.map(({ id, ip }) => [id, ip]);

  test("each keeps its own address, whoever answers and in whatever order", () => {
    for (const found of [
      [at("192.168.1.51"), at("192.168.1.60")],
      [at("192.168.1.60"), at("192.168.1.51")],
      [at("192.168.1.60")],
      [at("192.168.1.51")],
    ]) {
      const collisions: string[] = [];
      const merged = mergeDiscovered(known, found, dropped => collisions.push(dropped));
      expect(places(merged)).toEqual([
        ["rx-v473", "192.168.1.51"],
        ["rx-v473-2", "192.168.1.60"],
      ]);
      expect(collisions).toEqual([]);
    }
  });

  test("the same for records that do not carry their model — the counted id says whose twin they are", () => {
    const bare = known.map(({ id, ip }) => ({ id, ip }));
    expect(places(mergeDiscovered(bare, [at("192.168.1.60")]))).toEqual(places(known));
    // A record of the 2.x rule and one of today's, both of one name.
    const named = [
      { id: "Living", ip: "192.168.1.51" },
      { id: "living", ip: "192.168.1.60" },
    ];
    expect(places(mergeDiscovered(named, [{ ip: "192.168.1.60", name: "Living" }]))).toEqual(places(named));
  });

  test("a receiver with a name of its own at the address of a record of its model is that record", () => {
    const collisions: string[] = [];
    const services = { yxc: false, xml: true };
    const merged = mergeDiscovered(known, [{ ...at("192.168.1.60", "Bad"), services }], dropped =>
      collisions.push(dropped),
    );
    expect(merged[1]).toEqual({ id: "rx-v473-2", ip: "192.168.1.60", model, services });
    expect(collisions).toEqual([]);
  });

  test("two receivers whose names tell them apart follow their names when the router swaps their addresses", () => {
    const named = [
      { id: "Bad", ip: "192.168.1.51", model },
      { id: "Flur", ip: "192.168.1.60", model },
    ];
    expect(places(mergeDiscovered(named, [at("192.168.1.60", "Bad"), at("192.168.1.51", "Flur")]))).toEqual([
      ["Bad", "192.168.1.60"],
      ["Flur", "192.168.1.51"],
    ]);
  });

  test("another model at the address is not that record", () => {
    const collisions: string[] = [];
    const merged = mergeDiscovered(known, [{ ip: "192.168.1.60", name: "Büro", model: "WX-030" }], dropped =>
      collisions.push(dropped),
    );
    expect(merged[1]).toEqual(known[1]);
    expect(collisions).toEqual(["Büro"]);
  });

  const merge = (found: DiscoveredDevice[], answering: string[], records: DeviceRecord[] = known): string[][] =>
    places(mergeDiscovered(records, found, undefined, new Set(), new Set(answering)));
  const third = [...places(known), ["rx-v473-3", "192.168.1.70"]];

  test("a receiver at a new address is the one that no longer answers at its old one", () => {
    const secondMoved = [
      ["rx-v473", "192.168.1.51"],
      ["rx-v473-2", "192.168.1.70"],
    ];
    // The first answered in the same search, or when it was asked.
    expect(merge([at("192.168.1.51"), at("192.168.1.70")], [])).toEqual(secondMoved);
    expect(merge([at("192.168.1.70")], ["rx-v473"])).toEqual(secondMoved);
    expect(merge([at("192.168.1.70")], ["rx-v473-2"])).toEqual([
      ["rx-v473", "192.168.1.70"],
      ["rx-v473-2", "192.168.1.60"],
    ]);
  });

  test("with every known one answering, or with several silent, it is a new device", () => {
    expect(merge([at("192.168.1.70")], ["rx-v473", "rx-v473-2"])).toEqual(third);
    expect(merge([at("192.168.1.70")], [])).toEqual(third);
  });

  test("a name of its own goes first, unless that device itself still answers", () => {
    const named = [
      { id: "Bad", ip: "192.168.1.51", model },
      { id: "rx-v473", ip: "192.168.1.60", model },
    ];
    expect(merge([at("192.168.1.70", "Bad")], [], named)).toEqual([
      ["Bad", "192.168.1.70"],
      ["rx-v473", "192.168.1.60"],
    ]);
    expect(merge([at("192.168.1.70", "Bad")], ["Bad"], named)).toEqual([
      ["Bad", "192.168.1.51"],
      ["rx-v473", "192.168.1.70"],
    ]);
  });

  test("a record under a name of its own is no receiver that goes by its model", () => {
    const named = [{ id: "Bad", ip: "192.168.1.51", model }];
    expect(merge([at("192.168.1.70")], [], named)).toEqual([
      ["Bad", "192.168.1.51"],
      ["rx-v473", "192.168.1.70"],
    ]);
  });

  test("one that tells a serial takes no record of one that still answers, nor by its model alone", () => {
    const serial = { ...at("192.168.1.70"), identity: { serial: "0E897553" } };
    const added = [...places(known), ["rx-v473-7553", "192.168.1.70"]];
    expect(merge([serial], ["rx-v473"])).toEqual(added);
    expect(merge([at("192.168.1.51"), serial], [])).toEqual(added);
  });

  test("one that tells a serial is the only silent one, and a new device when two are silent", () => {
    const serial = { ...at("192.168.1.70"), identity: { serial: "0E897553" } };
    expect(merge([serial], ["rx-v473-2"])).toEqual([
      ["rx-v473", "192.168.1.70"],
      ["rx-v473-2", "192.168.1.60"],
    ]);
    expect(merge([serial], [])).toEqual([...places(known), ["rx-v473-7553", "192.168.1.70"]]);
  });

  test("a name of its own takes a serial's find to its record, however many are silent", () => {
    const named = [{ id: "Bad", ip: "192.168.1.51", model }, ...known.slice(1)];
    const serial = { ...at("192.168.1.70", "Bad"), identity: { serial: "0E897553" } };
    expect(merge([serial], [], named)[0]).toEqual(["Bad", "192.168.1.70"]);
  });

  test("two new ones in one search are two devices", () => {
    expect(merge([at("192.168.1.51"), at("192.168.1.60")], [], [])).toEqual(places(known));
  });

  test("alone at a new address it is still found by its name", () => {
    expect(places(mergeDiscovered([known[0]], [at("192.168.1.70")]))).toEqual([["rx-v473", "192.168.1.70"]]);
  });
});

describe("parseDevices — migrated rows", () => {
  test("a row whose name is an IP address is a migrated one — only the 0.5.4 migration writes that", () => {
    expect(parseDevices([{ name: "192.168.1.10", ip: "192.168.1.10" }])).toEqual([
      { id: "192_168_1_10", ip: "192.168.1.10", source: "migrated" },
    ]);
  });

  test("a row still counts as migrated after it moved — the name keeps the old address", () => {
    expect(parseDevices([{ name: "192.168.1.10", ip: "192.168.1.20" }])[0].source).toBe("migrated");
  });

  test("a typed name is manual, a blank name too", () => {
    expect(parseDevices([{ name: "Living", ip: "1.1.1.1" }, { ip: "2.2.2.2" }]).map(d => d.source)).toEqual([
      "manual",
      "manual",
    ]);
  });
});

describe("deviceRows — the rows of a device list with their ids", () => {
  test("keeps the name a row carries, so the takeover can tell the 0.5.4 receiver from a typed row", () => {
    expect(
      deviceRows([
        { id: "rx-v685-2b3c", name: "rx-v685-2b3c", ip: "10.0.0.8" },
        { name: "192.168.1.10", ip: "192.168.1.20" },
        { ip: "10.0.0.9" },
      ]),
    ).toEqual([
      { id: "rx-v685-2b3c", name: "rx-v685-2b3c", ip: "10.0.0.8" },
      { id: "192_168_1_10", name: "192.168.1.10", ip: "192.168.1.20" },
      { id: "10_0_0_9", ip: "10.0.0.9" },
    ]);
  });

  test("drops invalid rows and the second row of an id, and says which", () => {
    const onCollision = vi.fn();
    expect(
      deviceRows(
        [
          { ip: "" },
          { name: "Info", ip: "10.0.0.1", id: "info" },
          { name: "a", ip: "10.0.0.2" },
          { name: "a", ip: "10.0.0.3" },
        ],
        onCollision,
      ),
    ).toEqual([{ id: "a", name: "a", ip: "10.0.0.2" }]);
    expect(onCollision.mock.calls).toEqual([
      ["Info", "info"],
      ["a", "a"],
    ]);
  });

  test("anything but a list holds no rows", () => {
    expect(deviceRows(undefined)).toEqual([]);
    expect(deviceRows({ ip: "10.0.0.1" })).toEqual([]);
  });
});

describe("isDottedQuad", () => {
  test("recognises an IPv4 address and nothing else", () => {
    expect(isDottedQuad("192.168.1.10")).toBe(true);
    expect(isDottedQuad("Living")).toBe(false);
    expect(isDottedQuad("192.168.1")).toBe(false);
    expect(isDottedQuad("")).toBe(false);
  });
});

describe("parseDevices", () => {
  test("maps a configured entry to a device record", () => {
    expect(parseDevices([{ name: "Living", ip: "1.2.3.4" }])).toEqual([
      { id: "Living", ip: "1.2.3.4", source: "manual" },
    ]);
  });

  test("drops a duplicate id and the reserved 'info' name (would share one object tree) — and reports them", () => {
    const collisions: Array<[string, string]> = [];
    const result = parseDevices(
      [
        { name: "Living Room", ip: "1.1.1.1" },
        { name: "Living.Room", ip: "2.2.2.2" }, // sanitises to the same id → dropped
        { name: "info", ip: "3.3.3.3" }, // reserved → dropped
      ],
      (dropped, takenId) => collisions.push([dropped, takenId]),
    );
    expect(result).toEqual([{ id: "Living_Room", ip: "1.1.1.1", source: "manual" }]);
    expect(collisions).toEqual([
      ["Living.Room", "Living_Room"],
      ["info", "info"],
    ]);
  });

  test("falls back to the ip as id when the name is blank, drops rows without an ip", () => {
    const result = parseDevices([
      { name: "ok", ip: "1.1.1.1" },
      { name: "", ip: "2.2.2.2" }, // blank name -> ip as id
      { name: "no-ip" }, // no ip -> dropped
      { ip: "3.3.3.3" }, // no name -> ip as id
      "garbage",
      null,
    ]);
    expect(result.map(d => d.id)).toEqual(["ok", "2_2_2_2", "3_3_3_3"]);
  });

  test("returns an empty array for non-array input", () => {
    expect(parseDevices(undefined)).toEqual([]);
    expect(parseDevices(null)).toEqual([]);
    expect(parseDevices("nope")).toEqual([]);
  });

  test("sanitizes the device name into an id-safe id", () => {
    expect(parseDevices([{ name: "Wohn AV", ip: "1.2.3.4" }])[0]?.id).toBe("Wohn_AV");
  });
});

describe("sanitizeId", () => {
  test("replaces id-unsafe characters with underscores", () => {
    expect(sanitizeId("Wohnzimmer AV")).toBe("Wohnzimmer_AV");
    expect(sanitizeId("a.b/c")).toBe("a_b_c");
  });

  test("leaves an already-safe id unchanged", () => {
    expect(sanitizeId("Living-Room_1")).toBe("Living-Room_1");
  });
});

describe("stripNamespace", () => {
  test("removes the adapter namespace prefix from a full state id", () => {
    expect(stripNamespace("yamaha.0.living.power", "yamaha.0")).toBe("living.power");
  });

  test("handles a nested state path", () => {
    expect(stripNamespace("yamaha.0.living.zone2.power", "yamaha.0")).toBe("living.zone2.power");
  });
});

describe("renamedObjectIds", () => {
  it("removes Zone B's old name id; its new zoneName and every zone's stay (Y-35)", () => {
    const existing = [
      "yamaha.0.living.multiroom.zoneB.name",
      "yamaha.0.living.multiroom.zoneB.zoneName",
      "yamaha.0.living.multiroom.zone2.zoneName",
      "yamaha.0.living.zoneName",
    ];
    expect(renamedObjectIds(existing, new Set(["living"]), "yamaha.0")).toEqual([
      "yamaha.0.living.multiroom.zoneB.name",
    ]);
  });

  it("removes the YNCA control port datapoint; the rest of advanced stays", () => {
    const existing = [
      "yamaha.0.living.advanced.yncaPort",
      "yamaha.0.living.advanced.speakers.speakerA",
      "yamaha.0.living.advanced.updateNotice",
    ];
    expect(renamedObjectIds(existing, new Set(["living"]), "yamaha.0")).toEqual(["yamaha.0.living.advanced.yncaPort"]);
  });

  it("removes the YNCA input names under advanced.inputNames, the folder included (C2, Y-25)", () => {
    const existing = [
      "yamaha.0.living.advanced.inputNames",
      "yamaha.0.living.advanced.inputNames.hdmi1",
      "yamaha.0.living.advanced.inputNames.av1",
      "yamaha.0.living.advanced.speakers.speakerA",
      "yamaha.0.living.input",
    ];
    expect(renamedObjectIds(existing, new Set(["living"]), "yamaha.0")).toEqual([
      "yamaha.0.living.advanced.inputNames.hdmi1",
      "yamaha.0.living.advanced.inputNames.av1",
      "yamaha.0.living.advanced.inputNames",
    ]);
  });

  // The three datapoints v2.8.0 removes exist per zone as well (measured in the fixture
  // inventory: actualVolume 2 bare + 3 zoned, actualVolumeMode likewise, inputText 5 + 4).
  // One list entry has to catch both forms — otherwise the zoned copies survive the update
  // and only the two-start purge would eventually notice them.
  test("one entry removes the state in the main zone AND in every zone folder", () => {
    const existing = [
      "yamaha.0.living.actualVolume",
      "yamaha.0.living.multiroom.zone2.actualVolume",
      "yamaha.0.living.multiroom.zone3.actualVolumeMode",
      "yamaha.0.living.inputText",
      "yamaha.0.living.multiroom.zone2.inputText",
      "yamaha.0.living.zone2.inputText", // the pre-2.0.0 flat zone form
      "yamaha.0.living.volume",
      "yamaha.0.living.multiroom.zone2.volume",
      "yamaha.0.living.input",
    ];
    const result = renamedObjectIds(existing, new Set(["living"]), "yamaha.0");
    expect(result).toEqual(
      expect.arrayContaining([
        "yamaha.0.living.actualVolume",
        "yamaha.0.living.multiroom.zone2.actualVolume",
        "yamaha.0.living.multiroom.zone3.actualVolumeMode",
        "yamaha.0.living.inputText",
        "yamaha.0.living.multiroom.zone2.inputText",
        "yamaha.0.living.zone2.inputText",
      ]),
    );
    // The datapoints that STAY must not be caught by the same entries.
    expect(result).not.toContain("yamaha.0.living.volume");
    expect(result).not.toContain("yamaha.0.living.multiroom.zone2.volume");
    expect(result).not.toContain("yamaha.0.living.input");
  });

  test("returns the old renamed states present under a configured device", () => {
    const existing = [
      "yamaha.0.living.system.model",
      "yamaha.0.living.system",
      "yamaha.0.living.hdmiOut",
      "yamaha.0.living.directMode",
      "yamaha.0.living.power",
      "yamaha.0.other.system.model",
    ];
    const result = renamedObjectIds(existing, new Set(["living"]), "yamaha.0");
    expect(result).toContain("yamaha.0.living.system.model"); // under the old system channel
    expect(result).toContain("yamaha.0.living.system"); // the old system channel itself
    expect(result).toContain("yamaha.0.living.hdmiOut"); // exact rename -> hdmi.output
    expect(result).toContain("yamaha.0.living.directMode"); // exact rename -> direct
    expect(result).not.toContain("yamaha.0.living.power"); // not renamed
    expect(result).not.toContain("yamaha.0.other.system.model"); // not a configured device
    // deepest first: the state under system before the system channel itself
    expect(result.indexOf("yamaha.0.living.system.model")).toBeLessThan(result.indexOf("yamaha.0.living.system"));
  });

  test("regroups old flat media/dab/dist channels away, keeping the new grouped ids", () => {
    const existing = [
      "yamaha.0.living.spotify.playback", // old flat source → gone
      "yamaha.0.living.spotify",
      "yamaha.0.living.dab.band", // old flat dab → gone
      "yamaha.0.living.dist.role", // old dist → gone
      "yamaha.0.living.cd.play", // old flat cd → gone
      "yamaha.0.living.player.spotify.playback", // 1.x per-source copy → gone in v2.0.0 too
      "yamaha.0.living.tuner.dab.band", // 1.x dab band → gone (unified onto tuner.band)
      "yamaha.0.living.tuner.band", // tuner core, unchanged → kept
      "yamaha.0.living.multiroom.group.role", // new multiroom group folder → kept
      "yamaha.0.living.power", // amp core → kept
    ];
    const result = renamedObjectIds(existing, new Set(["living"]), "yamaha.0");
    expect(result).toEqual(
      expect.arrayContaining([
        "yamaha.0.living.spotify.playback",
        "yamaha.0.living.dab.band",
        "yamaha.0.living.dist.role",
        "yamaha.0.living.cd.play",
        "yamaha.0.living.player.spotify.playback",
        "yamaha.0.living.tuner.dab.band",
      ]),
    );
    expect(result).not.toContain("yamaha.0.living.tuner.band");
    expect(result).not.toContain("yamaha.0.living.multiroom.group.role");
    expect(result).not.toContain("yamaha.0.living.power");
  });

  test("v2.0.0 cleanup: block copies, scene names, tuner doubles, equalizer/signal/lipSync moves", () => {
    const existing = [
      // Per-source block copies go; the folders' own states stay.
      "yamaha.0.living.player.netPlayer.playback",
      "yamaha.0.living.player.netPlayer.source",
      "yamaha.0.living.player.netRadio.artist",
      "yamaha.0.living.player.netRadio.preset",
      "yamaha.0.living.player.netRadio.bookmark",
      "yamaha.0.living.player.cd.tray",
      "yamaha.0.living.player.bluetooth.deviceName",
      // Fully-empty source channels vanish entirely.
      "yamaha.0.living.player.tidal",
      "yamaha.0.living.player.tidal.shuffleToggle",
      // Scene names (main and zoned) became the dropdown + scene.list.
      "yamaha.0.living.scene.name3",
      "yamaha.0.living.multiroom.zone2.scene.name1",
      "yamaha.0.living.scene.recall",
      // Tuner doubles and the DAB FM half.
      "yamaha.0.living.tuner.amFrequency",
      "yamaha.0.living.tuner.dab.fmFrequency",
      "yamaha.0.living.tuner.dab.serviceLabel",
      // Equalizer/signal moved into subfolders; lipSync moved into hdmi.
      "yamaha.0.living.sound.equalizerLow",
      "yamaha.0.living.multiroom.zone2.sound.equalizerLow",
      "yamaha.0.living.sound.signalFormat",
      "yamaha.0.living.lipSync.hdmiOut1",
      "yamaha.0.living.lipSync",
      "yamaha.0.living.advanced.speakerA",
      // The new v2 ids must survive.
      "yamaha.0.living.player.playback",
      "yamaha.0.living.multiroom.zone2.player.playback",
      "yamaha.0.living.tuner.frequency",
      "yamaha.0.living.sound.equalizer.low",
      "yamaha.0.living.sound.signal.format",
      "yamaha.0.living.hdmi.lipSyncOut1",
      "yamaha.0.living.advanced.speakers.speakerA",
    ];
    const result = renamedObjectIds(existing, new Set(["living"]), "yamaha.0");
    expect(result).toEqual(
      expect.arrayContaining([
        "yamaha.0.living.player.netPlayer.playback",
        "yamaha.0.living.player.netPlayer.source",
        "yamaha.0.living.player.netRadio.artist",
        "yamaha.0.living.player.tidal",
        "yamaha.0.living.player.tidal.shuffleToggle",
        "yamaha.0.living.scene.name3",
        "yamaha.0.living.multiroom.zone2.scene.name1",
        "yamaha.0.living.tuner.amFrequency",
        "yamaha.0.living.tuner.dab.fmFrequency",
        "yamaha.0.living.sound.equalizerLow",
        "yamaha.0.living.multiroom.zone2.sound.equalizerLow",
        "yamaha.0.living.sound.signalFormat",
        "yamaha.0.living.lipSync.hdmiOut1",
        "yamaha.0.living.lipSync",
        "yamaha.0.living.advanced.speakerA",
      ]),
    );
    for (const kept of [
      "yamaha.0.living.player.netRadio.preset",
      "yamaha.0.living.player.netRadio.bookmark",
      "yamaha.0.living.player.cd.tray",
      "yamaha.0.living.player.bluetooth.deviceName",
      "yamaha.0.living.scene.recall",
      "yamaha.0.living.tuner.dab.serviceLabel",
      "yamaha.0.living.player.playback",
      "yamaha.0.living.multiroom.zone2.player.playback",
      "yamaha.0.living.tuner.frequency",
      "yamaha.0.living.sound.equalizer.low",
      "yamaha.0.living.sound.signal.format",
      "yamaha.0.living.hdmi.lipSyncOut1",
      "yamaha.0.living.advanced.speakers.speakerA",
    ]) {
      expect(result).not.toContain(kept);
    }
  });

  test("returns nothing when the old renamed state is absent", () => {
    expect(renamedObjectIds(["yamaha.0.living.info.model"], new Set(["living"]), "yamaha.0")).toEqual([]);
  });

  test("prunes the old bare sound/advanced states, on MAIN and on a zoned copy alike", () => {
    const existing = [
      "yamaha.0.living.enhancer", // old bare MAIN state → gone (now sound.enhancer)
      "yamaha.0.living.zone2.enhancer", // old bare zoned state → gone (zone2 is renamed channel)
      "yamaha.0.living.maxVolume", // old bare state → gone (now advanced.maxVolume)
      "yamaha.0.living.speakers.pattern", // old subtree → gone (now advanced.speakers.pattern)
      "yamaha.0.living.sound.enhancer", // new grouped id → kept
      "yamaha.0.living.zone2.sound.enhancer", // old zone2 prefix → gone (zone2 renamed to multiroom.zone2)
      "yamaha.0.living.zone2.volume", // old zone2 prefix → gone (zone2 renamed to multiroom.zone2)
      "yamaha.0.living.advanced.maxVolume", // new grouped id → kept
      "yamaha.0.living.advanced.speakers.pattern", // new grouped id → kept
      "yamaha.0.living.multiroom.zone2.sound.enhancer", // new multiroom-prefixed zoned id → kept
      "yamaha.0.living.multiroom.zone2.volume", // new multiroom-prefixed zoned amp core → kept
    ];
    const result = renamedObjectIds(existing, new Set(["living"]), "yamaha.0");
    expect(result).toEqual(
      expect.arrayContaining([
        "yamaha.0.living.enhancer",
        "yamaha.0.living.zone2.enhancer",
        "yamaha.0.living.zone2.sound.enhancer",
        "yamaha.0.living.zone2.volume",
        "yamaha.0.living.maxVolume",
        "yamaha.0.living.speakers.pattern",
      ]),
    );
    expect(result).not.toContain("yamaha.0.living.sound.enhancer");
    expect(result).not.toContain("yamaha.0.living.advanced.maxVolume");
    expect(result).not.toContain("yamaha.0.living.advanced.speakers.pattern");
    expect(result).not.toContain("yamaha.0.living.multiroom.zone2.sound.enhancer");
    expect(result).not.toContain("yamaha.0.living.multiroom.zone2.volume");
  });

  test("moves the MusicCast-Link states into multiroom.group and sweeps the zone-junk copies", () => {
    const existing = [
      // v1.0.0 pre-group ids → gone (moved into multiroom.group)
      "yamaha.0.living.multiroom.role",
      "yamaha.0.living.multiroom.groupId",
      "yamaha.0.living.multiroom.groupName",
      "yamaha.0.living.multiroom.serverZone",
      "yamaha.0.living.multiroom.clientList",
      "yamaha.0.living.multiroom.linkClient",
      "yamaha.0.living.multiroom.leaveGroup",
      "yamaha.0.living.multiroom.distributionEnable",
      // short-lived pre-cut id (mislabeled "active") → gone
      "yamaha.0.living.multiroom.group.streamingActive",
      // stray per-zone copies of device-global states → gone (channel + states)
      "yamaha.0.living.multiroom.zone2.multiroom",
      "yamaha.0.living.multiroom.zone2.multiroom.party",
      "yamaha.0.living.multiroom.zone2.multiroom.distributionEnable",
      // the new ids and the untouched all-zones states → kept
      "yamaha.0.living.multiroom.group.role",
      "yamaha.0.living.multiroom.group.linkedDevices",
      "yamaha.0.living.multiroom.party",
      "yamaha.0.living.multiroom.masterPower",
      "yamaha.0.living.multiroom.zone2.power",
    ];
    const result = renamedObjectIds(existing, new Set(["living"]), "yamaha.0");
    expect(result).toEqual(
      expect.arrayContaining([
        "yamaha.0.living.multiroom.role",
        "yamaha.0.living.multiroom.groupId",
        "yamaha.0.living.multiroom.groupName",
        "yamaha.0.living.multiroom.serverZone",
        "yamaha.0.living.multiroom.clientList",
        "yamaha.0.living.multiroom.linkClient",
        "yamaha.0.living.multiroom.leaveGroup",
        "yamaha.0.living.multiroom.distributionEnable",
        "yamaha.0.living.multiroom.group.streamingActive",
        "yamaha.0.living.multiroom.zone2.multiroom",
        "yamaha.0.living.multiroom.zone2.multiroom.party",
        "yamaha.0.living.multiroom.zone2.multiroom.distributionEnable",
      ]),
    );
    expect(result).not.toContain("yamaha.0.living.multiroom.group.role");
    expect(result).not.toContain("yamaha.0.living.multiroom.group.linkedDevices");
    expect(result).not.toContain("yamaha.0.living.multiroom.party");
    expect(result).not.toContain("yamaha.0.living.multiroom.masterPower");
    expect(result).not.toContain("yamaha.0.living.multiroom.zone2.power");
    // children before their channel, so the deletes cascade cleanly
    expect(result.indexOf("yamaha.0.living.multiroom.zone2.multiroom.party")).toBeLessThan(
      result.indexOf("yamaha.0.living.multiroom.zone2.multiroom"),
    );
  });
});

describe("mergeDiscovered id collisions among the remembered devices", () => {
  it("drops a remembered device that would take another one's object id", () => {
    const merged = mergeDiscovered(
      [
        { id: "RX-V685", ip: "192.168.1.20" },
        { id: "RX-V685", ip: "192.168.1.21" },
      ],
      [],
    );
    // The store is written by earlier runs and can carry two entries that collapse
    // onto one id (a renamed receiver, a re-used name). Keeping both would put two
    // devices on one object tree, each overwriting the other's values.
    expect(merged).toEqual([{ id: "RX-V685", ip: "192.168.1.20" }]);
  });

  it("never lets a remembered device take the adapter's own info branch", () => {
    expect(mergeDiscovered([{ id: "info", ip: "192.168.1.20" }], [])).toEqual([]);
  });
});

describe("isUsefulDeviceName", () => {
  it("accepts a name a user gave the device", () => {
    expect(isUsefulDeviceName("Wohnzimmer")).toBe(true);
  });

  it("rejects the zone names a receiver ships with", () => {
    for (const generic of ["Main", "Main Zone", "main zone", "Zone 1", "ZONE1"]) {
      expect(isUsefulDeviceName(generic)).toBe(false);
    }
  });

  it("rejects nothing at all", () => {
    expect(isUsefulDeviceName("")).toBe(false);
    expect(isUsefulDeviceName("   ")).toBe(false);
    expect(isUsefulDeviceName(undefined)).toBe(false);
  });
});

describe("nextDeviceLabel", () => {
  it("keeps the MusicCast name over the model while that name is still on its way to the object", () => {
    // The zone name was chosen (rank 2) but the batched write has not landed: the object still shows the id.
    expect(
      nextDeviceLabel("wx-030-7553", "wx-030-7553", "WX-030", LABEL_RANK.model, "Badezimmer", LABEL_RANK.deviceName),
    ).toBeUndefined();
  });

  const id = "192_168_178_25";

  it("replaces the ip an upgraded instance carries as the device name", () => {
    // The whole point: after the migration the device is called by its ip.
    expect(nextDeviceLabel(id, id, "RX-V481", LABEL_RANK.model)).toBe("RX-V481");
  });

  it("names a device that has no name object yet", () => {
    expect(nextDeviceLabel(undefined, id, "RX-V481", LABEL_RANK.model)).toBe("RX-V481");
  });

  it("leaves a name the user typed alone", () => {
    expect(nextDeviceLabel("Wohnzimmer AVR", id, "RX-V481", LABEL_RANK.model)).toBeUndefined();
  });

  it("leaves the user's own ip spelling alone — it is not our placeholder", () => {
    // Our placeholder is the id (underscores); "192.168.178.25" with dots was typed.
    expect(nextDeviceLabel("192.168.178.25", id, "RX-V481", LABEL_RANK.model)).toBeUndefined();
  });

  it("upgrades its own model name to the name the device reports", () => {
    expect(nextDeviceLabel("RX-V481", id, "Wohnzimmer", LABEL_RANK.deviceName, "RX-V481", LABEL_RANK.model)).toBe(
      "Wohnzimmer",
    );
  });

  it("does not fall back from the device name to the model", () => {
    expect(
      nextDeviceLabel("Wohnzimmer", id, "RX-V481", LABEL_RANK.model, "Wohnzimmer", LABEL_RANK.deviceName),
    ).toBeUndefined();
  });

  it("writes nothing when the name is already what we would write", () => {
    expect(nextDeviceLabel("RX-V481", id, "RX-V481", LABEL_RANK.model, "RX-V481", LABEL_RANK.model)).toBeUndefined();
  });

  it("ignores a useless candidate", () => {
    expect(nextDeviceLabel(id, id, "Main Zone", LABEL_RANK.deviceName)).toBeUndefined();
    expect(nextDeviceLabel(id, id, "", LABEL_RANK.deviceName)).toBeUndefined();
  });

  it("lets no device report take back the name a user typed in the edit dialog", () => {
    // The dialog writes at the user rank. Both a model and a MusicCast zone name rank below it,
    // so neither can rename the device behind the user's back on the next model report.
    expect(nextDeviceLabel("Cinema", id, "RX-V481", LABEL_RANK.model, "Cinema", LABEL_RANK.user)).toBeUndefined();
    expect(
      nextDeviceLabel("Cinema", id, "Wohnzimmer", LABEL_RANK.deviceName, "Cinema", LABEL_RANK.user),
    ).toBeUndefined();
  });
});

describe("labelRankOf (the rank a stored marker carries)", () => {
  it("takes a rank it recognises", () => {
    expect(labelRankOf(LABEL_RANK.model)).toBe(LABEL_RANK.model);
    expect(labelRankOf(LABEL_RANK.deviceName)).toBe(LABEL_RANK.deviceName);
    expect(labelRankOf(LABEL_RANK.user)).toBe(LABEL_RANK.user);
  });

  it("reads anything else as the WEAKEST rank", () => {
    // A device object written before 2.11.0 carries a name without a rank beside it, and the
    // admin lets anything be typed into `native` by hand. Reading that as the strongest rank
    // would freeze the name against every later report — the weakest one only means the adapter
    // may improve on it.
    expect(labelRankOf(undefined)).toBe(LABEL_RANK.model);
    expect(labelRankOf("user")).toBe(LABEL_RANK.model);
    expect(labelRankOf(99)).toBe(LABEL_RANK.model);
    expect(labelRankOf(null)).toBe(LABEL_RANK.model);
  });
});

describe("childlessChannelIds (empty folders a tree rework left behind)", () => {
  const ns = "yamaha.0";
  const channel = { type: "channel", common: {} };
  const state = { type: "state", common: {} };

  test("finds folders without any datapoint below them, keeps filled ones and foreign trees", () => {
    const objects = {
      [`${ns}.living`]: { type: "device", common: {} },
      // The live case: v2.0.0 deleted the SERVER source's playback copies and the new tree
      // gives that source no datapoint of its own — the folder stayed behind empty.
      [`${ns}.living.player.server`]: channel,
      // A sibling that kept its own datapoints is untouched.
      [`${ns}.living.player.usb`]: channel,
      [`${ns}.living.player.usb.preset`]: state,
      [`${ns}.living.player`]: channel,
      [`${ns}.living.player.track`]: state,
      // Not this run's device — an offline device keeps its tree.
      [`${ns}.other.player.server`]: channel,
    };
    expect(childlessChannelIds(objects, new Set(["living"]), ns)).toEqual([`${ns}.living.player.server`]);
  });

  test("a folder counts as filled by a datapoint ANY number of levels below it", () => {
    // Only the direct parent being marked would delete `player` although `player.usb.preset`
    // lives under it.
    const objects = {
      [`${ns}.living.player`]: channel,
      [`${ns}.living.player.usb`]: channel,
      [`${ns}.living.player.usb.preset`]: state,
    };
    expect(childlessChannelIds(objects, new Set(["living"]), ns)).toEqual([]);
  });

  test("removes a folder that holds nothing but other empty folders, deepest first", () => {
    const objects = {
      [`${ns}.living.legacy`]: channel,
      [`${ns}.living.legacy.inner`]: channel,
      [`${ns}.living.legacy.inner.deeper`]: channel,
      [`${ns}.living.volume`]: state,
    };
    // Children before parents, so deleting one cannot orphan the next.
    expect(childlessChannelIds(objects, new Set(["living"]), ns)).toEqual([
      `${ns}.living.legacy.inner.deeper`,
      `${ns}.living.legacy.inner`,
      `${ns}.living.legacy`,
    ]);
  });

  test("keeps a device's info folder, which always carries its header datapoints", () => {
    const objects = {
      [`${ns}.living.info`]: channel,
      [`${ns}.living.info.connection`]: state,
      [`${ns}.living.info.transports`]: channel,
      [`${ns}.living.info.transports.ynca`]: state,
    };
    expect(childlessChannelIds(objects, new Set(["living"]), ns)).toEqual([]);
  });

  test("a device that has not connected in this run is left alone entirely", () => {
    const objects = { [`${ns}.living.player.server`]: channel };
    expect(childlessChannelIds(objects, new Set(), ns)).toEqual([]);
  });
});

describe("neverWrittenStateIds (one-time orphan purge per version)", () => {
  const ns = "yamaha.0";
  const stateObj = (read: boolean): { type: string; common: { read: boolean } } => ({
    type: "state",
    common: { read },
  });

  test("finds read-capable states that never carried a value; keeps buttons, filled states and foreign trees", () => {
    const objects = {
      [`${ns}.living.multiroom.zone2.soundProgram`]: stateObj(true), // orphan of an earlier version
      [`${ns}.living.sound.direct`]: stateObj(true), // orphan
      [`${ns}.living.player.play`]: stateObj(false), // button — naturally valueless
      [`${ns}.living.volume`]: stateObj(true), // filled
      [`${ns}.living.tuner.rdsText`]: stateObj(true), // filled with empty text (still a value)
      [`${ns}.living.player`]: { type: "channel", common: {} }, // not a state
      [`${ns}.other.sound.direct`]: stateObj(true), // not a swept device
      // A bulk-enabled history binding does NOT save a never-filled state — there is
      // nothing recorded to lose, junk with a checkbox is still junk (2.0.3).
      [`${ns}.living.multiroom.zone2.sound.ypaoVolume`]: {
        type: "state",
        common: { read: true, custom: { "influxdb.0": { enabled: true } } },
      },
    };
    const states = {
      [`${ns}.living.multiroom.zone2.soundProgram`]: { val: null },
      [`${ns}.living.sound.direct`]: null,
      [`${ns}.living.player.play`]: { val: null },
      [`${ns}.living.volume`]: { val: -40, lc: 123 },
      [`${ns}.living.tuner.rdsText`]: { val: "", lc: 456 },
    };
    expect(neverWrittenStateIds(objects, states, new Set(["living"]), ns).sort()).toEqual([
      `${ns}.living.multiroom.zone2.sound.ypaoVolume`,
      `${ns}.living.multiroom.zone2.soundProgram`,
      `${ns}.living.sound.direct`,
    ]);
  });

  // Review 2026-10-05 (shared report, A23): the XML transport built a scene.titleN for every blank title a receiver declares
  // (16 on the RX-V6A); the blank was a "value", so the completion of a read-in never removed them.
  test("a scene title holding only a blank counts as never written — in the main zone and under zone folders", () => {
    const objects = {
      [`${ns}.living.scene.title1`]: stateObj(true),
      [`${ns}.living.multiroom.zone2.scene.title3`]: stateObj(true),
      [`${ns}.living.scene.title2`]: stateObj(true), // a real title
      [`${ns}.living.scene.recall`]: stateObj(true), // not a title
      [`${ns}.living.tuner.rdsText`]: stateObj(true), // a blank elsewhere is still a value
    };
    const states = {
      [`${ns}.living.scene.title1`]: { val: "", lc: 1 },
      [`${ns}.living.multiroom.zone2.scene.title3`]: { val: "  ", lc: 1 },
      [`${ns}.living.scene.title2`]: { val: "Movie", lc: 1 },
      [`${ns}.living.scene.recall`]: { val: "", lc: 1 },
      [`${ns}.living.tuner.rdsText`]: { val: "", lc: 1 },
    };
    expect(neverWrittenStateIds(objects, states, new Set(["living"]), ns).sort()).toEqual([
      `${ns}.living.multiroom.zone2.scene.title3`,
      `${ns}.living.scene.title1`,
    ]);
  });

  test("edge shapes: missing common counts as readable; lc of 0 counts as never written", () => {
    const objects = {
      [`${ns}.living.hdmi.out2`]: { type: "state" }, // no common at all — still purgeable
      [`${ns}.living.tuner.dab.totalStations`]: stateObj(true),
    };
    const states = {
      [`${ns}.living.hdmi.out2`]: {}, // no val, no lc
      [`${ns}.living.tuner.dab.totalStations`]: { val: null, lc: 0 }, // lc 0 = never
    };
    expect(neverWrittenStateIds(objects, states, new Set(["living"]), ns).sort()).toEqual([
      `${ns}.living.hdmi.out2`,
      `${ns}.living.tuner.dab.totalStations`,
    ]);
    // A value of 0 with a real last-change is a WRITTEN state — never purged.
    expect(
      neverWrittenStateIds(
        objects,
        { [`${ns}.living.tuner.dab.totalStations`]: { val: 0, lc: 5 } },
        new Set(["living"]),
        ns,
      ),
    ).toEqual([`${ns}.living.hdmi.out2`]);
  });
});

describe("the migration tables never touch a datapoint that is still alive", () => {
  /**
   * Every state and channel id the three catalogs can build today. YXC is device-specific,
   * so its side is the union over all bundled capability captures.
   *
   * @returns every id today's object tree can contain
   */
  function liveIds(): Set<string> {
    const ids = new Set<string>();
    for (const object of catalogToObjects(YNCA_CATALOG.map(entry => entry))) {
      ids.add(object.id);
    }
    for (const entry of XML_AMP_CATALOG) {
      ids.add(entry.state);
    }
    const fixtures = join(__dirname, "yxc", "__fixtures__");
    for (const file of readdirSync(fixtures).filter(name => name.endsWith(".json"))) {
      let capabilities;
      try {
        capabilities = parseYxcFeatures(JSON.parse(readFileSync(join(fixtures, file), "utf8")));
      } catch {
        continue; // not a getFeatures capture
      }
      for (const object of mapYxcToObjects(capabilities)) {
        ids.add(object.id);
      }
    }
    // `renamedObjectIds` matches a zone-stripped form too, so both shapes have to be clean.
    for (const id of [...ids]) {
      const stripped = /^multiroom\.zone[234]\.(.*)$/.exec(id);
      if (stripped) {
        ids.add(stripped[1]);
      }
    }
    return ids;
  }

  it("no renamed state id and no renamed channel shadows a live one", () => {
    // These tables delete on EVERY start. An entry that matches an id the adapter still
    // builds would wipe that datapoint (or a whole folder) at every single start, recreate
    // it on connect, and say so in nothing louder than a debug line — the user would just
    // see datapoints and their history disappearing. The tables grow with every tree rework,
    // which is exactly when the mistake gets made.
    const live = liveIds();
    expect(RENAMED_STATE_IDS.filter(id => live.has(id))).toEqual([]);
    const shadowed = RENAMED_CHANNELS.filter(channel =>
      [...live].some(id => id === channel || id.startsWith(`${channel}.`)),
    );
    expect(shadowed).toEqual([]);
  });
});

// Server test 2026-10-06: after an update with the receiver switched off, the transports reported in the new form into
// objects of the old one. The form decides whether a value may go in before the switched-on read-in (Y-01).
describe("formDiffers — a value in the new form does not fit the stored object", () => {
  it("another value type differs (sound.adaptiveDrc: text → switch)", () => {
    expect(formDiffers({ type: "string" }, { type: "boolean" })).toBe(true);
  });

  it("a number on another scale differs: unit, bound or step (zone bass: −12…12 in 1 → dB, −6…6 in 0.5)", () => {
    const old = { type: "number", unit: "", min: -12, max: 12, step: 1 };
    expect(formDiffers(old, { type: "number", unit: "dB", min: -6, max: 6, step: 0.5 })).toBe(true);
    expect(formDiffers(old, { type: "number", unit: "", min: -12, max: 12, step: 0.5 })).toBe(true);
    expect(formDiffers(old, { type: "number", unit: "", min: -6, max: 12, step: 1 })).toBe(true);
  });

  it("the same form, a field one side does not declare, or nothing stored is no difference", () => {
    const old = { type: "number", unit: "dB", min: -6, max: 6, step: 0.5 };
    expect(formDiffers(old, { ...old })).toBe(false);
    expect(formDiffers(old, { type: "number", unit: "dB" })).toBe(false);
    expect(formDiffers({ type: "number" }, { type: "number", min: 0, max: 40, step: 1 })).toBe(false);
    expect(formDiffers({ type: "string", unit: "x" }, { type: "string", unit: "y" })).toBe(false);
    expect(formDiffers(undefined, { type: "boolean" })).toBe(false);
  });
});

describe("writeOnlyStateIds — the keys a completion may remove", () => {
  const key = { type: "state", common: { read: false, write: true } };
  const objects = {
    "yamaha.0.Living_room.player.play": key,
    "yamaha.0.Living_room.info.refresh": key,
    "yamaha.0.Living_room.volume": { type: "state", common: { read: true, write: true } },
    "yamaha.0.Living_room.player": { type: "channel", common: {} },
    "yamaha.0.Attic.player.play": key,
  };

  it("lists the write-only states under the given devices", () => {
    expect(writeOnlyStateIds(objects, new Set(["Living_room"]), "yamaha.0")).toEqual([
      "yamaha.0.Living_room.player.play",
    ]);
  });

  it("leaves the device's info header out — it belongs to the adapter", () => {
    expect(writeOnlyStateIds(objects, new Set(["Living_room"]), "yamaha.0")).not.toContain(
      "yamaha.0.Living_room.info.refresh",
    );
  });
});

describe("boundsOfCommon — what a stored object declares as its bounds", () => {
  it("reads the three numeric bounds and nothing else", () => {
    expect(boundsOfCommon({ min: 0, max: 100, step: 0.5 })).toEqual({ min: 0, max: 100, step: 0.5 });
    expect(boundsOfCommon({ min: -80.5, max: 16.5 })).toEqual({ min: -80.5, max: 16.5 });
  });

  it("treats a missing object and an absent bound the same way", () => {
    expect(boundsOfCommon(undefined)).toEqual({});
    expect(boundsOfCommon({})).toEqual({});
  });

  it("ignores a bound that is not a number", () => {
    // An object written by an older version or edited by hand in the admin can hold a string or a
    // `null` there. Counting that as a declared bound would make the clearing write fire forever.
    expect(boundsOfCommon({ min: "0" as unknown as number, max: null as unknown as number })).toEqual({});
  });
});

// Until 2.9.0 the device table and the discovery store were mutually exclusive: a filled table
// meant the search never ran, so turning ONE discovered device into a manual one dropped every
// other one from the run and cleanupStaleObjects deleted their trees.
describe("unionDevices", () => {
  const manual = { id: "Living", ip: "1.1.1.1", source: "manual" as const };
  const found = { id: "Kitchen", ip: "2.2.2.2" };

  test("runs the table and the store side by side", () => {
    expect(unionDevices([manual], [found])).toEqual([
      { id: "Living", ip: "1.1.1.1", source: "manual" },
      { id: "Kitchen", ip: "2.2.2.2", source: "discovered" },
    ]);
  });

  test("tags where every record came from, whichever list it was in", () => {
    expect(unionDevices([{ id: "Living", ip: "1.1.1.1" }], [found]).map(d => d.source)).toEqual([
      "manual",
      "discovered",
    ]);
  });

  test("the typed address wins over the found one for the same device", () => {
    // The user moved the receiver to a fixed address and entered it; the store still remembers
    // where the search last saw it. Letting the store win would undo the user's own edit.
    expect(unionDevices([manual], [{ id: "Living", ip: "9.9.9.9" }])).toEqual([
      { id: "Living", ip: "1.1.1.1", source: "manual" },
    ]);
  });

  test("a found device on an address a manual device already holds is not a second card", () => {
    // Same receiver, different id (the search reads the name off the device, the user typed
    // their own) — two records would talk to one device over one connection each.
    expect(unionDevices([manual], [{ id: "RX-V685", ip: "1.1.1.1" }])).toEqual([
      { id: "Living", ip: "1.1.1.1", source: "manual" },
    ]);
  });

  test("either side alone is the whole set", () => {
    expect(unionDevices([], [found])).toEqual([{ id: "Kitchen", ip: "2.2.2.2", source: "discovered" }]);
    expect(unionDevices([manual], [])).toEqual([manual]);
  });

  test("a migrated row stays migrated — it follows the device, a typed one does not", () => {
    expect(unionDevices([{ id: "192_168_1_10", ip: "192.168.1.10", source: "migrated" }], [])[0].source).toBe(
      "migrated",
    );
  });
});

describe("device ids since 3.0.0", () => {
  test("two speakers of the same model and the same name both get a tree", () => {
    const merged = mergeDiscovered(
      [],
      [
        {
          ip: "10.0.0.2",
          name: "Lautsprecher",
          model: "WX-010",
          identity: { serial: "0B33BB44", mac: "00A0DE000002" },
        },
        {
          ip: "10.0.0.1",
          name: "Lautsprecher",
          model: "WX-010",
          identity: { serial: "0B11AA22", mac: "00A0DE000001" },
        },
      ],
    );
    expect(merged.map(record => record.id)).toEqual(["wx-010-aa22", "wx-010-bb44"]);
    expect(merged[0]).toMatchObject({ ip: "10.0.0.1", model: "WX-010" });
  });

  test("the same finds give the same ids whatever order the network answered in", () => {
    const a = { ip: "10.0.0.1", name: "Bad", model: "RX-V473" };
    const b = { ip: "10.0.0.2", name: "Bad", model: "RX-V473" };
    expect(mergeDiscovered([], [a, b])).toEqual(mergeDiscovered([], [b, a]));
    expect(mergeDiscovered([], [b, a]).map(record => record.id)).toEqual(["rx-v473", "rx-v473-2"]);
  });

  test("a find without identity never takes over a record that has one", () => {
    const known = [{ id: "wx-030-2b3c", ip: "10.0.0.5", identity: { serial: "0E1A2B3C" } }];
    const merged = mergeDiscovered(known, [{ ip: "10.0.0.6", name: "wx-030-2b3c" }]);
    expect(merged.find(record => record.id === "wx-030-2b3c")?.ip).toBe("10.0.0.5");
    expect(merged).toHaveLength(2);
  });

  test("a record stored before its identity was known is still found by its 2.x name id", () => {
    const merged = mergeDiscovered(
      [{ id: "B_ro", ip: "10.0.0.5" }],
      [{ ip: "10.0.0.9", name: "Büro", model: "WX-030", identity: { serial: "0E1A2B3C" } }],
    );
    expect(merged).toEqual([{ id: "B_ro", ip: "10.0.0.9", identity: { serial: "0E1A2B3C" }, model: "WX-030" }]);
  });

  test("never hands out an id a table row holds", () => {
    const merged = mergeDiscovered(
      [],
      [{ ip: "10.0.0.1", name: "Küche", model: "RX-V473" }],
      undefined,
      new Set(["rx-v473"]),
    );
    expect(merged.map(record => record.id)).toEqual(["rx-v473-2"]);
  });

  test("a name id is trimmed and has its umlauts written out", () => {
    expect(mergeDiscovered([], [{ ip: "10.0.0.1", name: "Werkstatt " }]).map(record => record.id)).toEqual([
      "werkstatt",
    ]);
    expect(mergeDiscovered([], [{ ip: "10.0.0.1", name: "Gäste-WC" }]).map(record => record.id)).toEqual(["gaeste-wc"]);
  });
});

describe("rowDeviceId", () => {
  test("is the id a row stores", () => {
    expect(rowDeviceId({ id: "wx-030-2b3c", name: "Büro", ip: "10.0.0.5" })).toBe("wx-030-2b3c");
  });

  test("is the 2.x id for a row without one — the name, else the address", () => {
    expect(rowDeviceId({ name: "Büro", ip: "10.0.0.5" })).toBe("B_ro");
    expect(rowDeviceId({ name: "", ip: "10.0.0.5" })).toBe("10_0_0_5");
    expect(rowDeviceId({ ip: "10.10.0.11" })).toBe("10_10_0_11");
  });

  test("ignores a stored id that is no id", () => {
    expect(rowDeviceId({ id: "a b", name: "Bad", ip: "10.0.0.5" })).toBe("Bad");
    expect(rowDeviceId({ id: 7, name: "Bad", ip: "10.0.0.5" })).toBe("Bad");
  });

  test("parseDevices runs a row under the id it stores", () => {
    expect(parseDevices([{ id: "rx-v6a-2c3d", name: "Wohnzimmer", ip: "10.0.0.7" }])).toEqual([
      { id: "rx-v6a-2c3d", ip: "10.0.0.7", source: "manual" },
    ]);
  });

  test("a moved 0.5.4 row keeps following the device", () => {
    expect(parseDevices([{ id: "rx-v475-0001", name: "10.0.0.7", ip: "10.0.0.7" }])[0]?.source).toBe("migrated");
  });
});
