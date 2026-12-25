import { iconForModel, volumeIndicatorIcon } from "./lib/device-type";
import type { Mock } from "vitest";
import type * as DiscoveredStoreModule from "./lib/discovered-store";
// tName() returns the key (with its arguments when it has any) so the tests assert on
// the message CHOICE, not on wording.
vi.mock("./lib/i18n", () => ({ tName: (key: string, ...args: unknown[]) => (args.length ? { key, args } : key) }));

// The two exclusion lists are JSON files in the instance data dir — replaced by in-memory lists so the manager is testable
// without the disk. The found devices live in the device objects of the mock adapter (3.5.0).
type ExcludedEntry = { id: string; ip?: string; identity?: { serial?: string; mac?: string } };
const store = vi.hoisted(() => ({
  ignored: [] as string[],
  excluded: [] as Array<{ id: string; ip?: string; identity?: { serial?: string; mac?: string } }>,
  /** `excluded.json` cannot be read (a damaged file). */
  excludedUnreadable: false,
}));
vi.mock("./lib/discovered-store", async importOriginal => {
  // The matcher stays real. A read answers with a COPY, as a file does; a file that cannot be read answers empty and says
  // so through the reader's callback.
  const actual = await importOriginal<typeof DiscoveredStoreModule>();
  const read =
    <T>(list: () => T[], broken: () => boolean) =>
    (_deps: unknown, unreadable?: (problem: string) => void): T[] => {
      if (broken()) {
        unreadable?.("Unexpected end of JSON input");
        return [];
      }
      return structuredClone(list());
    };
  return {
    isExcluded: actual.isExcluded,
    readIgnored: vi.fn(
      read(
        () => store.ignored,
        () => false,
      ),
    ),
    writeIgnored: vi.fn((_deps: unknown, ids: string[]) => {
      store.ignored = [...ids];
      return true;
    }),
    readExcluded: vi.fn(
      read(
        () => store.excluded,
        () => store.excludedUnreadable,
      ),
    ),
    writeExcluded: vi.fn((_deps: unknown, entries: ExcludedEntry[]) => {
      store.excluded = [...entries];
      return true;
    }),
  };
});
// Asking a device who it is goes over the network — answered here, nothing by default (a device
// that is off, or speaks YNCA only).
const identify = vi.hoisted(() => ({
  report: {},
  asked: [] as string[],
}));
vi.mock("./lib/identify-device", () => ({
  identifyDevice: vi.fn((ip: string) => {
    identify.asked.push(ip);
    return Promise.resolve(identify.report);
  }),
}));
vi.mock("./lib/discovered-store-deps", () => ({
  discoveredStoreDeps: () => ({}),
  ignoredStoreDeps: () => ({}),
  excludedStoreDeps: () => ({}),
}));

import { buildDeviceForm, findClash } from "./device-management-helpers";
import { IPV4_RE } from "./lib/network-interfaces";
import { YamahaDeviceManagement } from "./device-management";
import { writeExcluded, writeIgnored } from "./lib/discovered-store";
import { deviceListsOf, storedFound } from "./lib/device-list";
import { deviceStoresOf } from "./lib/device-stores";
import { LABEL_RANK, parseDevices } from "./lib/pure-helpers";
import type { DeviceRecord } from "./lib/types";

/**
 * What a read stub answers with: a COPY of the stored value, never the stored object itself.
 *
 * With a shared reference, a change the adapter makes on what it just read would already sit in
 * the store — and no assertion could then tell a missing write from a done one (fleet rule
 * `read-stub-copy`, measured on hassemu 2026-09-17). Absent stays `null`, as the real API answers.
 *
 * @param value the stored value, if any
 * @returns a detached copy, or null
 */
function copyOf<T>(value: T | undefined): T | null {
  return value === undefined || value === null ? null : structuredClone(value);
}

describe("findClash", () => {
  const rows = [
    { name: "Living room", ip: "192.168.1.10" },
    { name: "Kitchen", ip: "192.168.1.11" },
  ];

  it("flags a duplicate ip", () => {
    expect(findClash(rows, { name: "New", ip: "192.168.1.11" }, -1)).toBe("duplicateDevice");
  });

  it("returns null when the ip is new and valid", () => {
    expect(findClash(rows, { name: "New", ip: "192.168.1.12" }, -1)).toBeNull();
  });

  it("excludes the edited row so its own ip does not clash with itself", () => {
    expect(findClash(rows, { name: "Living room", ip: "192.168.1.10" }, 0)).toBeNull();
  });

  it("rejects a malformed ip", () => {
    expect(findClash(rows, { name: "New", ip: "not-an-ip" }, -1)).toBe("invalidIp");
  });

  it("rejects a name that maps to the reserved 'info' object id — as a NAME problem, not an IP one", () => {
    expect(findClash(rows, { name: "info", ip: "192.168.1.12" }, -1)).toBe("invalidName");
  });

  it("rejects a different name that sanitizes to the same id as another row — as a duplicate", () => {
    // "Living room" and "Living*room" both sanitize to "Living_room": distinct names, same tree.
    expect(findClash(rows, { name: "Living*room", ip: "192.168.1.12" }, -1)).toBe("duplicateDevice");
  });

  it("flags an id a found device already holds — the table must not take its tree", () => {
    expect(findClash(rows, { id: "kueche", name: "kueche", ip: "192.168.1.12" }, -1, new Set(["kueche"]))).toBe(
      "duplicateDevice",
    );
    expect(findClash(rows, { id: "kueche", name: "kueche", ip: "192.168.1.12" }, -1, new Set(["bad"]))).toBeNull();
  });

  it("falls back to the ip as the id when the name is blank", () => {
    expect(findClash(rows, { name: "", ip: "192.168.1.12" }, -1)).toBeNull();
  });
});

describe("buildDeviceForm", () => {
  it("builds a name + ip panel and embeds the used ips into the ip validator", () => {
    const form = buildDeviceForm(["192.168.1.10"]) as unknown as {
      type: string;
      items: { name: { type: string }; ip: { type: string; validator: string } };
    };
    expect(form.type).toBe("panel");
    expect(form.items.name.type).toBe("text");
    expect(form.items.ip.type).toBe("text");
    // the already-used ip must be part of the "not in use" validator expression
    expect(form.items.ip.validator).toContain("192.168.1.10");
    // the embedded IP regex must be the correct single-backslash form, not an over-escaped copy
    // that would match a literal "\d" and permanently disable the OK button
    expect(form.items.ip.validator).toContain(IPV4_RE.toString());
    expect(form.items.ip.validator).not.toContain("\\\\d");
  });
});

// ---------------------------------------------------------------------------
// The device-manager backend. Everything above is pure; the class owns the
// read/modify/write cycle on the device objects (the entered and the found
// devices) and on the exclusion lists.
// ---------------------------------------------------------------------------

/**
 * A device object as the adapter keeps it since 3.5.0 — the device list lives in the device objects: `native.entered`
 * for a device typed by hand, `native.found` for one the search found.
 *
 * @param native the object's native
 * @param common the object's common
 * @returns the object
 */
function device(native: Record<string, unknown>, common: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "device", common, native };
}

/**
 * A device entered by hand: its entry carries the id as its name (the card's add, the takeover of the old table).
 *
 * @param id the device id
 * @param ip the address typed
 * @param common the object's common
 * @param native more of the object's native
 * @returns the object
 */
function entered(
  id: string,
  ip: string,
  common: Record<string, unknown> = {},
  native: Record<string, unknown> = {},
): Record<string, unknown> {
  return device({ ...native, entered: { name: id, ip } }, common);
}

/**
 * The 0.5.4 adapter's single receiver: its entry's name is its address — the device that follows its receiver.
 *
 * @param ip the address
 * @param common the object's common
 * @param native more of the object's native
 * @returns the object
 */
function migrated(
  ip: string,
  common: Record<string, unknown> = {},
  native: Record<string, unknown> = {},
): Record<string, unknown> {
  return device({ ...native, entered: { name: ip, ip } }, common);
}

/**
 * A device the search found.
 *
 * @param ip the address it answered at
 * @param more identity, model or services
 * @returns the object
 */
function found(ip: string, more: Record<string, unknown> = {}): Record<string, unknown> {
  return device({ found: { ip, ...more } });
}

/**
 * The adapter the manager runs in: its device objects and the owner methods. It offers no state read: a card takes
 * everything from the device object.
 *
 * @param devices the device objects, keyed by device id
 */
function mockAdapter(devices: Record<string, unknown> = {}): any {
  const objects: Record<string, any> = Object.fromEntries(
    Object.entries(devices).map(([id, obj]) => [`yamaha.0.${id}`, structuredClone(obj)]),
  );
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  // A merge into a device object, as `extendObject` does: an entry is always written whole (both keys).
  const merge = (full: string, patch: Record<string, any>): void => {
    const previous = (objects[full] ?? {}) as Record<string, any>;
    objects[full] = {
      ...previous,
      ...patch,
      common: { ...(previous.common ?? {}), ...(patch.common ?? {}) },
      native: { ...(previous.native ?? {}), ...(patch.native ?? {}) },
    };
  };
  const listed = (): Array<Record<string, unknown>> =>
    Object.entries(objects)
      .filter(([id, obj]) => obj?.type === "device" && id.startsWith("yamaha.0."))
      .map(([id, obj]) => ({ ...structuredClone(obj), _id: id }));
  const adapter: any = {
    namespace: "yamaha.0",
    log,
    on: vi.fn(),
    // The view `system/device` over the namespace: nested device objects too, which the reader skips.
    getDevicesAsync: vi.fn(() => Promise.resolve(listed())),
    // A COPY, never the stored object — see `read-stub-copy`: a shared reference would put a
    // change the code makes on what it read into the store before any write happened.
    getForeignObjectAsync: vi.fn((id: string) => Promise.resolve(copyOf(objects[id]))),
    // The adapter's one write chain per device object (A37).
    writeDeviceObject: vi.fn((id: string, patch: Record<string, any>) => {
      merge(`yamaha.0.${id}`, patch);
      return Promise.resolve();
    }),
    // The adapter methods the backend reaches for: stop a device and drop its tree (the device object with its entry),
    // follow the list, and switch one device's volume presentation while it runs.
    removeDevice: vi.fn((id: string) => {
      delete objects[`yamaha.0.${id}`];
      return Promise.resolve(true);
    }),
    deviceListChanged: vi.fn(() => Promise.resolve()),
    // The ids in use, as the adapter hands them to the step that gives a new device its id (main.test.ts proves them).
    assignDeviceId: vi.fn((assign: (taken: ReadonlySet<string>) => Promise<unknown>) => {
      const { entered, found } = deviceListsOf(listed(), "yamaha.0");
      return assign(new Set([...entered, ...found].map(({ id }) => id)));
    }),
    rediscoverNow: vi.fn(),
    setVolumePercent: vi.fn((id: string, on: boolean) => {
      merge(`yamaha.0.${id}`, { native: { volumeAsPercent: on } });
      return Promise.resolve();
    }),
    // The instance object's writers: a write there restarts the instance — a change of the list reaches neither.
    extendForeignObjectAsync: vi.fn(() => Promise.resolve()),
    setForeignObjectAsync: vi.fn(() => Promise.resolve()),
    _lists: () => deviceListsOf(listed(), "yamaha.0"),
  };
  // The adapter's store owner over the same objects: the found devices are their `native.found`.
  adapter.stores = deviceStoresOf(adapter, {
    read: async () => deviceListsOf(await adapter.getDevicesAsync(), "yamaha.0").found,
    put: (record: DeviceRecord) => {
      merge(`yamaha.0.${record.id}`, { type: "device", native: { found: storedFound(record) } });
      return Promise.resolve();
    },
    drop: (id: string) => {
      const previous = objects[`yamaha.0.${id}`];
      if (previous) {
        const { found: _gone, ...native } = previous.native ?? {};
        objects[`yamaha.0.${id}`] = { ...previous, native };
      }
      return Promise.resolve();
    },
  });
  return adapter;
}

/**
 * A mock ActionContext with configurable form / confirmation answers.
 *
 * @param opts Canned answers for the dialogs
 * @param opts.form What showForm resolves with
 * @param opts.confirm What showConfirmation resolves with (default true)
 */
function mockContext(opts: { form?: unknown; confirm?: boolean } = {}): {
  showForm: Mock;
  showConfirmation: Mock;
  showMessage: Mock;
} {
  return {
    showForm: vi.fn((_schema: unknown, _options: unknown) => Promise.resolve(opts.form)),
    showConfirmation: vi.fn((_text: unknown) => Promise.resolve(opts.confirm ?? true)),
    showMessage: vi.fn((_text: unknown) => Promise.resolve(undefined)),
  };
}

type MockCtx = ReturnType<typeof mockContext>;
interface DmAction {
  id: string;
  icon: string;
  confirmation?: unknown;
  handler: (...args: any[]) => Promise<unknown>;
}
interface Card {
  id: string;
  name: string;
  identifier: string;
  icon: string;
  model: { stateId: string };
  status: { connection: { stateId: string } };
  indicators: Array<{
    id: string;
    value: { stateId: string } | boolean;
    text?: unknown;
    hideIfEmpty?: boolean;
    icon?: string;
    tooltip?: unknown;
  }>;
  actions: DmAction[];
  controls?: unknown[];
}
/**
 * The state a state-bound indicator follows. Asserted, not assumed: since the percent badge
 * carries a literal value, the type is a union — and an indicator that lost its binding must
 * fail here instead of comparing `undefined` with `undefined`.
 *
 * @param indicator the indicator to read
 * @returns the bound state id
 */
function stateIdOf(indicator: Card["indicators"][number]): string {
  const value = indicator.value;
  if (typeof value !== "object" || typeof value.stateId !== "string") {
    throw new Error(`indicator ${indicator.id} is not bound to a state`);
  }
  return value.stateId;
}

interface DmInternals {
  loadDevices(ctx: { addDevice: (info: unknown) => void }): Promise<void>;
  getInstanceInfo(): { apiVersion: string; identifierLabel: unknown; actions: DmAction[] };
  addDevice(ctx: MockCtx): Promise<{ refresh: boolean }>;
  editDevice(cardId: string, ctx: MockCtx): Promise<{ refresh: "devices" }>;
  deleteDevice(cardId: string): Promise<{ delete: string }>;
  excludedDevices(ctx: MockCtx): Promise<{ refresh: boolean }>;
}
/** Subset of the generated jsonConfig panel the tests inspect. */
interface FormSchema {
  items: Record<string, { validator?: string }>;
}

describe("YamahaDeviceManagement", () => {
  let adapter: ReturnType<typeof mockAdapter>;
  let dm: YamahaDeviceManagement;

  function make(devices: Record<string, unknown> = {}): DmInternals {
    adapter = mockAdapter(devices);
    dm = new YamahaDeviceManagement(adapter);
    return dm as unknown as DmInternals;
  }

  async function cards(devices: Record<string, unknown>): Promise<Card[]> {
    const i = make(devices);
    const out: Card[] = [];
    await i.loadDevices({ addDevice: (c: unknown) => out.push(c as Card) });
    return out;
  }

  beforeEach(() => {
    store.ignored = [];
    store.excluded = [];
    store.excludedUnreadable = false;
    identify.report = {};
    identify.asked = [];
    vi.clearAllMocks();
  });

  const living = entered("Living_room", "192.168.1.10", { name: "Living room" });
  const kitchen = entered("Kitchen", "192.168.1.11", { name: "Kitchen" });

  it("shows the entered devices and the found ones together", async () => {
    const out = await cards({ Living_room: living, Kitchen: kitchen, "rx-v685": found("192.168.1.20") });
    // The list follows what the adapter RUNS, and since 2.9.0 that is the union of both —
    // an entered device no longer turns the network search off.
    expect(out.map(c => c.id)).toEqual(["Living_room", "Kitchen", "rx-v685"]);
    expect(out.map(c => c.identifier)).toEqual(["192.168.1.10", "192.168.1.11", "192.168.1.20"]);
  });

  it("the typed address wins when one device object carries both entries", async () => {
    const both = device({ entered: { name: "Living_room", ip: "192.168.1.10" }, found: { ip: "192.168.1.99" } });
    const out = await cards({ Living_room: both });
    expect(out).toHaveLength(1);
    expect(out[0].identifier).toBe("192.168.1.10");
  });

  it("shows the found devices when nothing is entered", async () => {
    const out = await cards({ "rx-v685": found("192.168.1.20") });
    // The card list has to follow what the adapter actually RUNS — nothing entered means
    // auto mode, and showing nothing would look like a broken instance.
    expect(out.map(c => c.id)).toEqual(["rx-v685"]);
    expect(out[0].identifier).toBe("192.168.1.20");
  });

  it("titles an entry without a name of its own by its address", async () => {
    const out = await cards({ "192-168-1-30": device({ entered: { ip: "192.168.1.30" } }) });
    expect(out[0].id).toBe("192-168-1-30");
    expect(out[0].name).toBe("192.168.1.30");
  });

  it("an entry without an address, the adapter's own info branch and a nested object give no card", async () => {
    const out = await cards({
      ghost: device({ entered: { name: "ghost" } }),
      empty: device({ entered: { name: "empty", ip: "" } }),
      info: entered("info", "192.168.1.40"),
      "Living_room.zone2": entered("zone2", "192.168.1.41"),
      Living_room: living,
    });
    // The address is the only thing that can be connected to; an entry without one would
    // become a card that can never work — and `info` is the adapter's own branch.
    expect(out.map(c => c.id)).toEqual(["Living_room"]);
  });

  it("binds every live line to that device's own states", async () => {
    const out = await cards({ Living_room: living });
    expect(out[0].model.stateId).toBe("yamaha.0.Living_room.info.model");
    expect(out[0].status.connection.stateId).toBe("yamaha.0.Living_room.info.connection");
    // hideIfEmpty is what makes the card show only the protocols this device is
    // connected over instead of three permanent grey badges.
    const transports = out[0].indicators.filter(i => i.id.startsWith("transport-"));
    expect(transports.map(stateIdOf)).toEqual([
      "yamaha.0.Living_room.info.transports.ynca",
      "yamaha.0.Living_room.info.transports.yxc",
      "yamaha.0.Living_room.info.transports.xml",
    ]);
    expect(transports.every(i => i.hideIfEmpty)).toBe(true);
  });

  it("paints the device-class silhouette from the reported model", async () => {
    const plain = await cards({ Living_room: living });
    const withModel = await cards({
      Living_room: { ...living, native: { ...(living.native as Record<string, unknown>), model: "WX-021" } },
    });
    expect(plain[0].icon).toBe(iconForModel(undefined));
    expect(withModel[0].icon).toBe(iconForModel("WX-021"));
    expect(withModel[0].icon).not.toBe(plain[0].icon);
  });

  it("the card's details name the id and what the device told about itself", async () => {
    const i = make({ "wx-030-2b3c": device({ identity: { serial: "0E1A2B3C", mac: "00A0DED4F504" } }) });
    const details = await (
      i as unknown as { getDeviceDetails(id: string): Promise<{ id: string; schema: unknown }> }
    ).getDeviceDetails("wx-030-2b3c");
    const line = (key: string, value: string): unknown => ({
      type: "staticText",
      text: { key, args: [value] },
      newLine: true,
      sm: 12,
    });
    expect(details).toEqual({
      id: "wx-030-2b3c",
      schema: {
        type: "panel",
        items: {
          id: line("dmDetailsId", "wx-030-2b3c"),
          mac: line("dmDetailsMac", "00:A0:DE:D4:F5:04"),
          serial: line("dmDetailsSerial", "0E1A2B3C"),
        },
      },
    });
  });

  it("the details say so when the device has not told its identity yet", async () => {
    const i = make();
    const details = (await (
      i as unknown as { getDeviceDetails(id: string): Promise<{ schema: unknown }> }
    ).getDeviceDetails("kueche")) as { schema: { items: Record<string, { text: unknown }> } };
    expect(details.schema.items.mac.text).toEqual({ key: "dmDetailsMac", args: ["–"] });
    expect(details.schema.items.serial.text).toEqual({ key: "dmDetailsSerial", args: ["–"] });
  });

  it("every card offers its details", async () => {
    const out = await cards({ Living_room: living });
    expect((out[0] as unknown as { hasDetails?: unknown }).hasDetails).toBe(true);
  });

  it("offers edit and delete on every card, however the device got into the list", async () => {
    expect((await cards({ Living_room: living }))[0].actions.map(a => a.id)).toEqual(["edit", "delete"]);
    // A found device can be given the fixed address the user just assigned it — that is what
    // makes it an entered device (editDevice writes the entry).
    expect((await cards({ "rx-v685": found("192.168.1.20") }))[0].actions.map(a => a.id)).toEqual(["edit", "delete"]);
  });

  it("carries no marker for where the address came from — the card is about the device, not the list", async () => {
    // 2.9.x showed a pencil or a magnifier; removed on request 2026-09-15.
    expect((await cards({ Living_room: living }))[0].indicators.map(i => i.id)).not.toContain("device-source");
    expect((await cards({ "rx-v685": found("192.168.1.20") }))[0].indicators.map(i => i.id)).not.toContain(
      "device-source",
    );
  });

  it("declares the v3 API and the add and excluded-devices actions", () => {
    const info = make().getInstanceInfo();
    expect(info.apiVersion).toBe("v3");
    expect(info.identifierLabel).toBe("ipLabel");
    expect(info.actions.map(a => a.id)).toEqual(["add", "excluded"]);
  });

  // 3.5.0 (Werkbank round 170): the list lives in the device objects — writing the instance object restarts the
  // instance, writing a device object restarts nothing.
  it("add, edit and delete write device objects only, never the instance object", async () => {
    const i = make({ "rx-v685": found("192.168.1.20") });
    await i.addDevice(mockContext({ form: { name: "Bedroom", ip: "192.168.1.50" } }));
    await i.editDevice("rx-v685", mockContext({ form: { name: "Lounge", ip: "192.168.1.99" } }));
    await i.deleteDevice("bedroom");
    expect(adapter._lists()).toEqual({ entered: [{ id: "rx-v685", name: "rx-v685", ip: "192.168.1.99" }], found: [] });
    expect(adapter.extendForeignObjectAsync).not.toHaveBeenCalled();
    expect(adapter.setForeignObjectAsync).not.toHaveBeenCalled();
  });

  // A database call failing inside an action rejected into dm-utils, which only logs — the admin's
  // progress bar ran until it gave up (audit 2026-09-24, A18).
  describe("a failing action answers the dialog", () => {
    it("add and the excluded list say what failed and answer with a reload", async () => {
      const i = make({ Living_room: living });
      adapter.writeDeviceObject.mockRejectedValue(new Error("objects db read-only"));
      const ctx = mockContext({ form: { name: "Bedroom", ip: "192.168.1.30" } });
      const add = i.getInstanceInfo().actions.find(action => action.id === "add");
      await expect(add?.handler(ctx)).resolves.toEqual({ refresh: true });
      expect(ctx.showMessage).toHaveBeenCalledTimes(1);
      expect(adapter.log.error).toHaveBeenCalledWith(expect.stringContaining("add failed (objects db read-only)"));
    });

    it("one card whose reads fail does not cost the others", async () => {
      const i = make({ Living_room: living, Kitchen: kitchen });
      adapter.getForeignObjectAsync.mockImplementation((id: string) =>
        id.includes("Living") ? Promise.reject(new Error("objects db gone")) : Promise.resolve(null),
      );
      const out: unknown[] = [];
      await i.loadDevices({ addDevice: (c: unknown) => out.push(c) });
      expect(out).toHaveLength(1);
      expect(adapter.log.error).toHaveBeenCalledWith(expect.stringContaining("could not be shown"));
    });
  });

  describe("add", () => {
    it("writes the device into its own object, trims what the user typed, and the adapter starts it", async () => {
      const i = make({ Living_room: living });
      const ctx = mockContext({ form: { name: "  Bedroom  ", ip: " 192.168.1.50 " } });
      await expect(i.addDevice(ctx)).resolves.toEqual({ refresh: true });
      // The id is decided now and stored: the typed name as an id segment, since this device
      // answered neither MusicCast nor XML.
      expect(adapter._lists().entered).toEqual([
        { id: "Living_room", name: "Living_room", ip: "192.168.1.10" },
        { id: "bedroom", name: "bedroom", ip: "192.168.1.50" },
      ]);
      expect(identify.asked).toEqual(["192.168.1.50"]);
      expect(adapter.deviceListChanged).toHaveBeenCalledWith(["bedroom"]);
    });

    // A name that is the address marks the 0.5.4 receiver, which follows the device; a typed one must stay where it
    // was typed (audit 2026-09-24, A6).
    it("stores a typed device whose name is its IP under the address id — it stays a typed device", async () => {
      const i = make();
      await i.addDevice(mockContext({ form: { name: "192.168.1.50", ip: "192.168.1.50" } }));
      expect(adapter._lists().entered).toEqual([{ id: "192-168-1-50", name: "192-168-1-50", ip: "192.168.1.50" }]);
      expect(parseDevices(adapter._lists().entered)[0]).toMatchObject({ id: "192-168-1-50", source: "manual" });
    });

    it("a device that tells its model and serial gets both as its id — and the typed name as its display name", async () => {
      identify.report = { model: "WX-030", identity: { serial: "0E1A2B3C", mac: "00A0DED4F504" } };
      const i = make();
      await i.addDevice(mockContext({ form: { name: "Büro", ip: "192.168.1.30" } }));
      expect(adapter._lists().entered).toEqual([{ id: "wx-030-2b3c", name: "wx-030-2b3c", ip: "192.168.1.30" }]);
      expect(adapter.writeDeviceObject).toHaveBeenCalledWith("wx-030-2b3c", {
        common: { name: "Büro" },
        native: { label: "Büro", labelRank: LABEL_RANK.user },
      });
    });

    it("a device that tells its model but no serial gets the model, counted on", async () => {
      identify.report = { model: "RX-V473" };
      const i = make({ "rx-v473": entered("rx-v473", "192.168.1.20") });
      await i.addDevice(mockContext({ form: { name: "Bad", ip: "192.168.1.21" } }));
      expect(adapter._lists().entered[1]).toEqual({ id: "rx-v473-2", name: "rx-v473-2", ip: "192.168.1.21" });
    });

    it("a device that tells nothing gets its typed name as the id — umlauts written out", async () => {
      const i = make();
      await i.addDevice(mockContext({ form: { name: "Küche", ip: "192.168.1.31" } }));
      expect(adapter._lists().entered).toEqual([{ id: "kueche", name: "kueche", ip: "192.168.1.31" }]);
    });

    it("counts on when a found device holds the typed name's id", async () => {
      const i = make({ kueche: found("192.168.1.40") });
      await i.addDevice(mockContext({ form: { name: "Küche", ip: "192.168.1.31" } }));
      expect(adapter._lists().entered).toEqual([{ id: "kueche-2", name: "kueche-2", ip: "192.168.1.31" }]);
    });

    it("refuses a device the search already runs — same serial", async () => {
      identify.report = { model: "WX-030", identity: { serial: "0E1A2B3C" } };
      const i = make({ "wx-030-2b3c": found("192.168.1.30", { identity: { serial: "0E1A2B3C", mac: null } }) });
      const ctx = mockContext({ form: { name: "Büro", ip: "192.168.1.99" } });
      await i.addDevice(ctx);
      expect(ctx.showMessage).toHaveBeenCalledWith("duplicateDevice");
      expect(adapter.writeDeviceObject).not.toHaveBeenCalled();
    });

    it("does not ask a malformed address who it is", async () => {
      const i = make();
      const ctx = mockContext({ form: { name: "X", ip: "not-an-ip" } });
      await i.addDevice(ctx);
      expect(ctx.showMessage).toHaveBeenCalledWith("invalidIp");
      expect(identify.asked).toEqual([]);
    });

    it("passes the IPs already in use into the dialog validator", async () => {
      const i = make({ Living_room: living, Kitchen: kitchen });
      const ctx = mockContext({ form: undefined });
      await i.addDevice(ctx);
      const schema = ctx.showForm.mock.calls[0][0] as FormSchema;
      expect(schema.items.ip.validator).toContain("192.168.1.10");
      expect(schema.items.ip.validator).toContain("192.168.1.11");
    });

    // Review 2026-10-05, E (proof test REVIEW E): the add dialog listed the table rows only, the edit dialog every card —
    // a found receiver's address could be typed in as a second card.
    it("refuses the found devices' addresses as well, like the edit dialog", async () => {
      const i = make({ Living_room: living, "rx-v685": found("192.168.1.20") });
      const ctx = mockContext({ form: undefined });
      await i.addDevice(ctx);
      const schema = ctx.showForm.mock.calls[0][0] as FormSchema;
      expect(schema.items.ip.validator).toContain("192.168.1.20");
      expect(schema.items.ip.validator).toContain("192.168.1.10");
    });

    it("writes nothing on cancel or a blank IP", async () => {
      for (const form of [undefined, { ip: "   " }, { name: "X" }, { ip: 42 }]) {
        const i = make({ Living_room: living });
        await i.addDevice(mockContext({ form }));
        expect(adapter.writeDeviceObject).not.toHaveBeenCalled();
        expect(adapter.deviceListChanged).not.toHaveBeenCalled();
      }
    });

    it("refuses a clash and says so instead of writing it", async () => {
      const i = make({ Living_room: living });
      const ctx = mockContext({ form: { name: "New", ip: "192.168.1.10" } });
      await i.addDevice(ctx);
      // The dialog validator can be bypassed; the backend check is what keeps two
      // cards off one receiver.
      expect(ctx.showMessage).toHaveBeenCalledWith("duplicateDevice");
      expect(adapter.writeDeviceObject).not.toHaveBeenCalled();
    });

    it("refuses a malformed IP", async () => {
      const i = make();
      const ctx = mockContext({ form: { name: "X", ip: "not-an-ip" } });
      await i.addDevice(ctx);
      expect(ctx.showMessage).toHaveBeenCalledWith("invalidIp");
      expect(adapter.writeDeviceObject).not.toHaveBeenCalled();
    });
  });

  describe("edit", () => {
    it("pre-fills the form and moves exactly that device to its new address", async () => {
      const i = make({ Living_room: living, Kitchen: kitchen });
      const ctx = mockContext({ form: { name: "Kitchen", ip: "192.168.1.99" } });
      await expect(i.editDevice("Kitchen", ctx)).resolves.toEqual({ refresh: "devices" });
      expect(ctx.showForm.mock.calls[0][1]).toMatchObject({ data: { name: "Kitchen", ip: "192.168.1.11" } });
      expect(adapter._lists().entered).toEqual([
        { id: "Living_room", name: "Living_room", ip: "192.168.1.10" },
        { id: "Kitchen", name: "Kitchen", ip: "192.168.1.99" },
      ]);
      expect(adapter.deviceListChanged).toHaveBeenCalledTimes(1);
    });

    it("leaves the edited device out of the dialog's in-use list", async () => {
      const i = make({ Living_room: living, Kitchen: kitchen });
      const ctx = mockContext({ form: undefined });
      await i.editDevice("Kitchen", ctx);
      const schema = ctx.showForm.mock.calls[0][0] as FormSchema;
      // Otherwise opening a device and pressing OK unchanged greys the button out:
      // it clashes with itself and the device can never be edited.
      expect(schema.items.ip.validator).not.toContain("192.168.1.11");
      expect(schema.items.ip.validator).toContain("192.168.1.10");
    });

    it("does not clash a device with its own IP, but still refuses another's", async () => {
      const i = make({ Living_room: living, Kitchen: kitchen });
      const ok = mockContext({ form: { name: "Kitchen", ip: "192.168.1.11" } });
      await i.editDevice("Kitchen", ok);
      expect(ok.showMessage).not.toHaveBeenCalled();

      const clash = make({ Living_room: living, Kitchen: kitchen });
      const ctx = mockContext({ form: { name: "Kitchen", ip: "192.168.1.10" } });
      await clash.editDevice("Kitchen", ctx);
      expect(ctx.showMessage).toHaveBeenCalledWith("duplicateDevice");
      expect(adapter.writeDeviceObject).not.toHaveBeenCalled();
    });

    it("a found device given a fixed address becomes an entered one and keeps its id", async () => {
      const i = make({ "rx-v685": found("192.168.1.20") });
      const ctx = mockContext({ form: { name: "Living room", ip: "192.168.1.99" } });
      await expect(i.editDevice("rx-v685", ctx)).resolves.toEqual({ refresh: "devices" });
      // Moved, not copied: left in both lists the next search would carry the found address
      // back over the typed one.
      expect(adapter._lists()).toEqual({
        entered: [{ id: "rx-v685", name: "rx-v685", ip: "192.168.1.99" }],
        found: [],
      });
      // The entry's name IS the id, so the object tree stays where it is; what the user typed
      // becomes the display name at the device object. The marker rides in the SAME write: it
      // tells the next start that this is the established name (so the header write does not put
      // the bare id back) and it carries the user rank, which no name a device reports for itself
      // can outrank.
      expect(adapter.writeDeviceObject).toHaveBeenCalledWith("rx-v685", {
        common: { name: "Living room" },
        native: { label: "Living room", labelRank: LABEL_RANK.user },
      });
      expect(adapter.deviceListChanged).toHaveBeenCalledTimes(1);
    });

    it("a found device WITHOUT a name keeps its id — the id is its old address", async () => {
      // The search reads the name off the device; a receiver that reports none gets its id from
      // the address it had then. Re-deriving the id on an address change would move the whole
      // object tree, and cleanupStaleObjects would delete the one left behind.
      const i = make({ "192_168_1_20": found("192.168.1.20") });
      await i.editDevice("192_168_1_20", mockContext({ form: { name: "", ip: "192.168.1.99" } }));
      expect(adapter._lists().entered).toEqual([{ id: "192_168_1_20", name: "192_168_1_20", ip: "192.168.1.99" }]);
    });

    it("a found device whose name alone changes stays found", async () => {
      const i = make({ "rx-v685": found("192.168.1.20") });
      await i.editDevice("rx-v685", mockContext({ form: { name: "Kitchen", ip: "192.168.1.20" } }));
      // Nothing about the address changed, so there is nothing to pin — only the label moves.
      expect(adapter._lists()).toEqual({ entered: [], found: [{ id: "rx-v685", ip: "192.168.1.20" }] });
      expect(adapter.writeDeviceObject).toHaveBeenCalledWith("rx-v685", {
        common: { name: "Kitchen" },
        native: { label: "Kitchen", labelRank: LABEL_RANK.user },
      });
      expect(adapter.deviceListChanged).not.toHaveBeenCalled();
    });

    it("renaming at the same address moves no tree and leaves the entry as it is", async () => {
      const i = make({ Living_room: living });
      await i.editDevice("Living_room", mockContext({ form: { name: "Lounge", ip: "192.168.1.10" } }));
      // The id comes from the entry, so the device keeps it and the new label goes to the device object — before 2.9.0
      // this renamed the id and left the whole tree behind.
      expect(adapter._lists().entered).toEqual([{ id: "Living_room", name: "Living_room", ip: "192.168.1.10" }]);
      expect(adapter.writeDeviceObject).toHaveBeenCalledTimes(1);
      expect(adapter.writeDeviceObject).toHaveBeenCalledWith("Living_room", {
        common: { name: "Lounge" },
        native: { label: "Lounge", labelRank: LABEL_RANK.user },
      });
      expect(adapter.deviceListChanged).not.toHaveBeenCalled();
    });

    // Review 2026-10-05, A10 (proof test REVIEW E): every edit rewrote the device list, even when only the percent switch
    // or the name changed; the 0.5.4 receiver came back as { id, name: id, ip }, counted as TYPED from then on, stopped
    // following the receiver and, under "Automatic", switched the network search off.
    it("toggling only the percent switch of the 0.5.4 receiver writes no entry, and it stays migrated", async () => {
      const i = make({ "192_168_1_10": migrated("192.168.1.10", {}, { volumeAsPercent: false }) });
      expect(parseDevices(adapter._lists().entered)[0].source).toBe("migrated");
      await i.editDevice(
        "192_168_1_10",
        mockContext({ form: { name: "192.168.1.10", ip: "192.168.1.10", volumeAsPercent: true } }),
      );
      expect(adapter.setVolumePercent).toHaveBeenCalledWith("192_168_1_10", true);
      expect(adapter.writeDeviceObject).not.toHaveBeenCalled();
      expect(adapter.deviceListChanged).not.toHaveBeenCalled();
      expect(parseDevices(adapter._lists().entered)[0].source).toBe("migrated");
    });

    it("the 0.5.4 receiver given a new address keeps its address name — it goes on following the receiver", async () => {
      const i = make({ "192_168_1_10": migrated("192.168.1.10") });
      await i.editDevice("192_168_1_10", mockContext({ form: { name: "", ip: "192.168.1.77" } }));
      expect(adapter._lists().entered).toEqual([{ id: "192_168_1_10", name: "192.168.1.10", ip: "192.168.1.77" }]);
      expect(parseDevices(adapter._lists().entered)[0]).toMatchObject({ id: "192_168_1_10", source: "migrated" });
    });

    it("does nothing for a card that is no longer in the list", async () => {
      const i = make({ Living_room: living });
      const ctx = mockContext({ form: { name: "Ghost", ip: "192.168.1.77" } });
      await expect(i.editDevice("ghost", ctx)).resolves.toEqual({ refresh: "devices" });
      // A stale manager view must not open a form that would then add a device.
      expect(ctx.showForm).not.toHaveBeenCalled();
      expect(adapter.writeDeviceObject).not.toHaveBeenCalled();
    });

    it("writes nothing on cancel or a blank IP", async () => {
      const i = make({ Living_room: living });
      await i.editDevice("Living_room", mockContext({ form: undefined }));
      await i.editDevice("Living_room", mockContext({ form: { ip: "  " } }));
      expect(adapter.writeDeviceObject).not.toHaveBeenCalled();
    });
  });

  describe("delete", () => {
    it("asks the UI for confirmation on the card itself, naming the datapoints", async () => {
      // dm-utils `confirmation` on the descriptor: the UI asks BEFORE the handler runs. No
      // message round-trip inside the handler — the one the restart of the manual branch
      // used to cut off, leaving the progress bar spinning.
      const out = await cards({ Living_room: living });
      const del = out[0].actions.find(a => a.id === "delete");
      expect(del?.confirmation).toEqual({ key: "dmDeleteConfirm", args: ["Living room"] });
    });

    it("an entered device: excludes first, removes the tree, and the adapter follows the list after", async () => {
      const i = make({
        Living_room: living,
        Kitchen: entered("Kitchen", "192.168.1.11", { name: "Kitchen" }, { identity: { serial: "0E897553" } }),
      });
      const order: string[] = [];
      vi.mocked(writeExcluded).mockImplementationOnce(() => {
        order.push("exclude");
        return true;
      });
      const remove = adapter.removeDevice.getMockImplementation();
      adapter.removeDevice.mockImplementationOnce((id: string) => {
        order.push("remove");
        return remove(id);
      });
      adapter.deviceListChanged.mockImplementationOnce(() => {
        order.push("list");
        return Promise.resolve();
      });
      // The SECOND device on purpose: deleting the first one cannot tell "the chosen
      // device" from "the first device" apart.
      await expect(i.deleteDevice("Kitchen")).resolves.toEqual({ delete: "Kitchen" });
      expect(order).toEqual(["exclude", "remove", "list"]);
      expect(writeExcluded).toHaveBeenCalledWith({}, [
        { id: "Kitchen", ip: "192.168.1.11", identity: { serial: "0E897553" } },
      ]);
      expect(adapter.removeDevice).toHaveBeenCalledWith("Kitchen");
    });

    it("the entry goes with the device object; the other devices stay", async () => {
      const i = make({ Living_room: living, Kitchen: kitchen, "rx-v685": found("192.168.1.20") });
      await i.deleteDevice("Kitchen");
      expect(adapter._lists()).toEqual({
        entered: [{ id: "Living_room", name: "Living_room", ip: "192.168.1.10" }],
        found: [{ id: "rx-v685", ip: "192.168.1.20" }],
      });
    });

    it("an entered device without a known identity is excluded by its address", async () => {
      const i = make({ Living_room: living, Kitchen: kitchen });
      await i.deleteDevice("Kitchen");
      expect(writeExcluded).toHaveBeenCalledWith({}, [{ id: "Kitchen", ip: "192.168.1.11" }]);
    });

    it("a found device: excludes first, then removes the tree — its entry goes with the object", async () => {
      const i = make({ "rx-v685": found("192.168.1.20"), "wx-021": found("192.168.1.21") });
      const order: string[] = [];
      vi.mocked(writeExcluded).mockImplementationOnce(() => {
        order.push("exclude");
        return true;
      });
      const remove = adapter.removeDevice.getMockImplementation();
      adapter.removeDevice.mockImplementationOnce((id: string) => {
        order.push("remove");
        return remove(id);
      });
      adapter.deviceListChanged.mockImplementationOnce(() => {
        order.push("list");
        return Promise.resolve();
      });
      await expect(i.deleteDevice("rx-v685")).resolves.toEqual({ delete: "rx-v685" });
      // Exclusion before anything slow: a search running right now must read it.
      expect(order).toEqual(["exclude", "remove", "list"]);
      expect(adapter._lists().found).toEqual([{ id: "wx-021", ip: "192.168.1.21" }]);
      expect(adapter.removeDevice).toHaveBeenCalledWith("rx-v685");
    });

    // An id this version writes to the 2.x list never matched on a rollback — 2.x derives its ids
    // from the name (audit 2026-09-29, A31). The list is read for what 2.x left, nothing adds to it.
    it("writes the exclusion only to excluded.json, never to the 2.x id list", async () => {
      store.ignored = ["Old"];
      const i = make({ "rx-v685": found("192.168.1.20") });
      await i.deleteDevice("rx-v685");
      expect(writeExcluded).toHaveBeenCalled();
      expect(writeIgnored).not.toHaveBeenCalled();
    });

    it("an unknown card id changes nothing", async () => {
      const i = make({ Living_room: living });
      await expect(i.deleteDevice("Ghost")).resolves.toEqual({ delete: "Ghost" });
      expect(writeExcluded).not.toHaveBeenCalled();
      expect(writeIgnored).not.toHaveBeenCalled();
      expect(adapter.removeDevice).not.toHaveBeenCalled();
      expect(adapter.deviceListChanged).not.toHaveBeenCalled();
    });

    // Y-13: the device object stood, and its place in the list with it — the next start would run the device again.
    it("a tree that could not be deleted is said, not hidden behind a card that vanishes", async () => {
      const i = make({ Living_room: living });
      adapter.removeDevice.mockResolvedValueOnce(false);
      await expect(i.deleteDevice("Living_room")).rejects.toThrow(
        /the objects of Living_room could not be deleted — it stays in the list/,
      );
      expect(adapter.deviceListChanged).toHaveBeenCalledTimes(1);
    });

    it("adding the same device by hand lifts an earlier exclusion, by id or by address", async () => {
      store.ignored = ["Bedroom"];
      store.excluded = [
        { id: "Bedroom", ip: "192.168.1.30" },
        { id: "Other", ip: "192.168.1.30" },
        { id: "Keep", ip: "192.168.1.31" },
      ];
      const i = make();
      await i.addDevice(mockContext({ form: { name: "Bedroom", ip: "192.168.1.30" } }));
      expect(writeIgnored).toHaveBeenCalledWith({}, []);
      expect(writeExcluded).toHaveBeenCalledWith({}, [{ id: "Keep", ip: "192.168.1.31" }]);
    });

    it("adding a device that was never excluded writes no exclusion file", async () => {
      store.excluded = [{ id: "Keep", ip: "192.168.1.31" }];
      const i = make();
      await i.addDevice(mockContext({ form: { name: "Bedroom", ip: "192.168.1.30" } }));
      expect(writeExcluded).not.toHaveBeenCalled();
    });
  });

  // Review 2026-10-05, A28/A31: a broken excluded.json read as empty — the next delete wrote ONE entry over all the earlier
  // ones and those devices came back with the next search; and a deleted device whose objects stayed came back as a card.
  describe("the lists that cannot be read, or are out of step", () => {
    it("a deleted device whose objects stayed gets no card", async () => {
      store.excluded = [{ id: "rx-v685", ip: "192.168.1.20" }];
      const out = await cards({ "rx-v685": found("192.168.1.20"), "wx-021": found("192.168.1.21") });
      expect(out.map(card => card.id)).toEqual(["wx-021"]);
    });

    it("a delete whose exclusion cannot be recorded deletes nothing and says why", async () => {
      store.excludedUnreadable = true;
      const i = make({ "rx-v685": found("192.168.1.20") });
      await expect(i.deleteDevice("rx-v685")).rejects.toThrow(/excluded\.json cannot be read.*not deleted/);
      expect(writeExcluded).not.toHaveBeenCalled();
      expect(adapter._lists().found).toEqual([{ id: "rx-v685", ip: "192.168.1.20" }]);
      expect(adapter.removeDevice).not.toHaveBeenCalled();
      // Through the card's action the user reads it, and the list reloads.
      const ctx = mockContext();
      const del = (await cards({ "rx-v685": found("192.168.1.20") }))[0].actions.find(action => action.id === "delete");
      await expect(del?.handler("rx-v685", ctx)).resolves.toEqual({ refresh: "devices" });
      expect(ctx.showMessage).toHaveBeenCalledTimes(1);
    });

    it("a delete whose exclusion write fails deletes nothing either", async () => {
      vi.mocked(writeExcluded).mockImplementationOnce(() => false); // a full disk
      const i = make({ "rx-v685": found("192.168.1.20") });
      await expect(i.deleteDevice("rx-v685")).rejects.toThrow(/could not be written.*not deleted/);
      expect(adapter._lists().found).toEqual([{ id: "rx-v685", ip: "192.168.1.20" }]);
      expect(adapter.removeDevice).not.toHaveBeenCalled();
    });

    it("the excluded-devices dialog does not show a list it cannot read as empty", async () => {
      store.excludedUnreadable = true;
      const i = make();
      const ctx = mockContext({ form: {} });
      await expect(i.excludedDevices(ctx)).rejects.toThrow(/excluded\.json cannot be read/);
      expect(ctx.showForm).not.toHaveBeenCalled();
    });

    it("device objects that cannot be read show no card, write nothing, and say why", async () => {
      const i = make({ Living_room: living });
      adapter.getDevicesAsync.mockRejectedValue(new Error("objects db gone"));
      const out: unknown[] = [];
      await i.loadDevices({ addDevice: (c: unknown) => out.push(c) });
      expect(out).toEqual([]);
      expect(adapter.log.error).toHaveBeenCalledWith("device manager: could not list the devices (objects db gone)");
      expect(adapter.writeDeviceObject).not.toHaveBeenCalled();
    });
  });

  describe("excluded devices", () => {
    it("lists every exclusion, lifts the ticked ones from both stores, and searches again", async () => {
      store.excluded = [{ id: "Kitchen", ip: "192.168.1.11" }];
      store.ignored = ["Kitchen", "Old"];
      const i = make();
      const ctx = mockContext({ form: { Kitchen: true, Old: false } });
      await expect(i.excludedDevices(ctx)).resolves.toEqual({ refresh: true });
      const schema = ctx.showForm.mock.calls[0][0] as { items: Record<string, { type: string; label: string }> };
      expect(Object.keys(schema.items)).toEqual(["Kitchen", "Old"]);
      expect(schema.items.Kitchen).toMatchObject({ type: "checkbox", label: "Kitchen (192.168.1.11)" });
      expect(schema.items.Old).toMatchObject({ type: "checkbox", label: "Old" });
      expect(ctx.showForm.mock.calls[0][1]).toMatchObject({ title: "dmExcludedTitle" });
      expect(writeExcluded).toHaveBeenCalledWith({}, []);
      expect(writeIgnored).toHaveBeenCalledWith({}, ["Old"]);
      // The running adapter forgets the session's delete and searches at once — otherwise the
      // device came back only at the next restart (or never, with `always` and every device online).
      expect(adapter.rediscoverNow).toHaveBeenCalledWith(["Kitchen"]);
    });

    it("says so when nothing is excluded", async () => {
      const i = make();
      const ctx = mockContext({});
      await expect(i.excludedDevices(ctx)).resolves.toEqual({ refresh: false });
      expect(ctx.showMessage).toHaveBeenCalledWith("dmExcludedNone");
      expect(ctx.showForm).not.toHaveBeenCalled();
    });

    it("cancel, and a form with nothing ticked, change nothing", async () => {
      store.ignored = ["Old"];
      const i = make();
      await i.excludedDevices(mockContext({ form: undefined }));
      await i.excludedDevices(mockContext({ form: { Old: false } }));
      expect(writeIgnored).not.toHaveBeenCalled();
      expect(writeExcluded).not.toHaveBeenCalled();
      expect(adapter.rediscoverNow).not.toHaveBeenCalled();
    });
  });

  it("titles the card with the device object's name, not the address in the entry", async () => {
    // The upgrade from the previous adapter enters the receiver under its address; the
    // object carries the readable name the adapter learned from the device.
    const [card] = await cards({ "192_168_178_25": migrated("192.168.178.25", { name: "Wohnzimmer" }) });
    expect(card.name).toBe("Wohnzimmer");
    // The entry itself stays put — its address name marks the receiver the adapter follows.
    expect(adapter._lists().entered).toEqual([{ id: "192_168_178_25", name: "192.168.178.25", ip: "192.168.178.25" }]);
  });

  it("keeps the entry's name when the object carries nothing better", async () => {
    const [card] = await cards({ "192_168_178_25": migrated("192.168.178.25") });
    expect(card.name).toBe("192.168.178.25");
  });
  // 2.8.0 shipped this as ONE instance checkbox, so it hit every receiver on the instance at once.
  // It is a per-device decision now, and it lives in ONE place: the add/edit dialog. 2.9.1 also
  // put a switch control on the card itself; that one showed the wrong position while the dialog
  // showed the right one, and two ways to set one value is one too many.
  describe("volume in percent, per device", () => {
    const livingAt = (native: Record<string, unknown>): Record<string, unknown> =>
      entered("Living_room", "192.168.1.10", { name: "Living room" }, native);

    it("the card carries no switch control of its own", async () => {
      const on = await cards({ Living_room: livingAt({ volumeAsPercent: true }) });
      // The switch is set where name and address are set. A control here would be a second,
      // independently-read copy of the same value — exactly what went wrong in 2.9.1.
      expect(on[0].controls ?? []).toEqual([]);
    });

    it("but the card SHOWS the setting: a speaker with a percent sign and the live volume as 'NN %'", async () => {
      const on = await cards({ Living_room: livingAt({ volumeAsPercent: true }) });
      const volume = on[0].indicators.find(i => i.id === "volume");
      expect(volume).toMatchObject({
        value: { stateId: "yamaha.0.Living_room.volume" },
        showValue: true,
        unit: "%",
        hideIfEmpty: false,
        tooltip: "volumeAsPercent",
      });
      expect(volume?.icon).toBe(volumeIndicatorIcon(true));
      expect(volume?.icon).toMatch(/^data:image\/svg\+xml;base64,/);
      // 0 % is a value, not "nothing": the glyph must not grey out at the bottom of the scale.
      expect(volume).toMatchObject({ color: "primary", colorOn: "primary" });
    });

    it("and in the device's own scale it shows the plain speaker, without a number", async () => {
      const off = await cards({ Living_room: livingAt({}) });
      const volume = off[0].indicators.find(i => i.id === "volume");
      expect(volume).toMatchObject({ value: true, hideIfEmpty: false, tooltip: "volumeDeviceScale" });
      expect(volume?.icon).toBe(volumeIndicatorIcon(false));
      expect(volume).not.toHaveProperty("showValue");
      expect(volume).not.toHaveProperty("unit");
      expect(off[0].indicators.map(i => i.id)).not.toContain("volume-percent");
    });

    it("a device added through the dialog starts with the answer the user gave", async () => {
      const i = make();
      const ctx = mockContext({ form: { name: "Bedroom", ip: "192.168.1.50", volumeAsPercent: true } });
      await i.addDevice(ctx);
      // No object exists yet, so the dialog seeds one instead of asking the adapter to rebuild
      // datapoints that are not there.
      expect(adapter.writeDeviceObject).toHaveBeenCalledWith("bedroom", {
        type: "device",
        common: { name: "bedroom" },
        native: { volumeAsPercent: true },
      });
    });

    it("the edit dialog shows the current setting and applies a change", async () => {
      const i = make({ Living_room: livingAt({ volumeAsPercent: true }) });
      const ctx = mockContext({ form: { name: "Living room", ip: "192.168.1.10", volumeAsPercent: false } });
      await i.editDevice("Living_room", ctx);
      expect(ctx.showForm.mock.calls[0][1]).toMatchObject({ data: { volumeAsPercent: true } });
      expect(adapter.setVolumePercent).toHaveBeenCalledWith("Living_room", false);
    });

    it("an unchanged switch is not written again", async () => {
      const i = make({ Living_room: livingAt({ volumeAsPercent: false }) });
      await i.editDevice(
        "Living_room",
        mockContext({ form: { name: "", ip: "192.168.1.10", volumeAsPercent: false } }),
      );
      expect(adapter.setVolumePercent).not.toHaveBeenCalled();
    });
  });
});

describe("the device manager's own writes (audit 2026-09-29, A37/A38)", () => {
  // Two extendObject at the same moment each write what they read — a name typed in the dialog could
  // vanish under a profile write. The device object goes through the adapter's chain, and the entry that
  // puts the device on the list is written last.
  it("adds through the write chain: the percent answer and the name first, the entry last", async () => {
    const adapter = mockAdapter();
    const i = new YamahaDeviceManagement(adapter) as unknown as DmInternals;
    identify.report = { model: "WX-030", identity: { serial: "0E1A2B3C", mac: "00A0DED4F504" } };
    await i.addDevice(mockContext({ form: { name: "Büro", ip: "192.168.1.30" } }));
    expect(adapter.writeDeviceObject.mock.calls).toEqual([
      ["wx-030-2b3c", { type: "device", common: { name: "wx-030-2b3c" }, native: { volumeAsPercent: false } }],
      ["wx-030-2b3c", { common: { name: "Büro" }, native: { label: "Büro", labelRank: LABEL_RANK.user } }],
      ["wx-030-2b3c", { native: { entered: { name: "wx-030-2b3c", ip: "192.168.1.30" } } }],
    ]);
    // The adapter follows the list once the entry stands.
    expect(adapter.deviceListChanged).toHaveBeenCalledWith(["wx-030-2b3c"]);
    expect(adapter.writeDeviceObject.mock.invocationCallOrder[2]).toBeLessThan(
      adapter.deviceListChanged.mock.invocationCallOrder[0],
    );
  });

  it("a failing read answers the details window with the failure instead of nothing", async () => {
    const adapter = mockAdapter();
    adapter.getForeignObjectAsync.mockRejectedValue(new Error("objects db gone"));
    const i = new YamahaDeviceManagement(adapter) as unknown as {
      getDeviceDetails(id: string): Promise<{ id: string; schema: { items: Record<string, unknown> } }>;
    };
    const details = await i.getDeviceDetails("living");
    expect(details.id).toBe("living");
    expect(Object.keys(details.schema.items)).toEqual(["id", "mac", "serial", "failure"]);
    expect(adapter.log.error).toHaveBeenCalledWith("device manager: details of living failed (objects db gone)");
  });
});
