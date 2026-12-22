import { describe, expect, test, vi } from "vitest";

// Y-13: before a device is deleted the admin asks, and says that its datapoints go with it. Then it is gone for good —
// excluded from every later search — and one log line names the device and the number of datapoints deleted.

vi.mock("@iobroker/adapter-core", () => ({
  Adapter: class {
    public log = { silly: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    public namespace = "yamaha.0";
    public config: Record<string, unknown> = {};
    public objects = new Map<string, Record<string, unknown>>();
    public on = vi.fn();
    public getAdapterObjectsAsync = vi.fn(() => {
      const out: Record<string, unknown> = {};
      for (const [id, object] of this.objects) {
        out[`yamaha.0.${id}`] = structuredClone(object);
      }
      return Promise.resolve(out);
    });
    // The device list lives in the device objects: js-controller's view over the namespace's devices.
    public getDevicesAsync = vi.fn(() =>
      Promise.resolve(
        [...this.objects]
          .filter(([, object]) => object.type === "device")
          .map(([id, object]) => ({ ...structuredClone(object), _id: `yamaha.0.${id}` })),
      ),
    );
    public getForeignObjectAsync = vi.fn((id: string) => {
      const object = this.objects.get(id.replace("yamaha.0.", ""));
      return Promise.resolve(object ? structuredClone(object) : null);
    });
    public getForeignStateAsync = vi.fn(() => Promise.resolve(null));
    public getObjectListAsync = vi.fn((params: { startkey: string; endkey: string }) =>
      Promise.resolve({
        rows: [...this.objects]
          .map(([id, object]) => ({ id: `yamaha.0.${id}`, value: structuredClone(object) }))
          .filter(({ id }) => id >= params.startkey && id <= params.endkey),
      }),
    );
    public delObjectAsync = vi.fn((id: string, options?: { recursive?: boolean }) => {
      const key = id.replace("yamaha.0.", "");
      for (const existing of [...this.objects.keys()]) {
        if (existing === key || (options?.recursive && existing.startsWith(`${key}.`))) {
          this.objects.delete(existing);
        }
      }
      return Promise.resolve();
    });
    public setState = vi.fn(() => Promise.resolve());
    public setStateChangedAsync = vi.fn(() => Promise.resolve({ notChanged: false }));
    public setTimeout = vi.fn(() => ({ kind: "timeout" }));
    public clearTimeout = vi.fn();
    constructor(_opts: unknown) {}
  },
  I18n: { init: vi.fn(() => Promise.resolve(undefined)) },
  getAbsoluteInstanceDataDir: () => "/tmp/yamaha-data",
}));

const files = vi.hoisted(() => ({
  excluded: [] as Array<{ id: string; ip?: string; identity?: { serial?: string } }>,
}));
vi.mock("../lib/discovered-store", async importOriginal => {
  const real = await importOriginal<Record<string, unknown>>();
  return {
    isExcluded: real.isExcluded,
    readDiscovered: vi.fn(() => []),
    readIgnored: vi.fn(() => []),
    writeIgnored: vi.fn(() => true),
    readExcluded: vi.fn(() => files.excluded),
    writeExcluded: vi.fn((_deps: unknown, entries: typeof files.excluded) => {
      files.excluded = [...entries];
      return true;
    }),
  };
});
vi.mock("../lib/discovered-store-deps", () => ({
  discoveredStoreDeps: () => ({}),
  ignoredStoreDeps: () => ({}),
  excludedStoreDeps: () => ({}),
}));

import * as mainModule from "../main";
const { Yamaha } = mainModule as unknown as { Yamaha: new () => ioBroker.Adapter };
import { YamahaDeviceManagement } from "../device-management";
import { isExcluded } from "../lib/discovered-store";

interface Action {
  id: string;
  confirmation?: unknown;
}

interface Owner {
  objects: Map<string, Record<string, unknown>>;
  removeDevice(id: string): Promise<unknown>;
  log: { info: ReturnType<typeof vi.fn> };
}

/**
 * The real adapter with one device the search found, and the device manager over it.
 *
 * @returns the adapter and its device manager
 */
function foundDevice(): { adapter: Owner; dm: YamahaDeviceManagement } {
  const adapter = new Yamaha() as unknown as Owner;
  adapter.objects.set("wx-030-2b3c", {
    type: "device",
    common: { name: "Kitchen" },
    native: {
      identity: { serial: "0B11AA2B3C" },
      found: { ip: "10.0.0.5", identity: { serial: "0B11AA2B3C", mac: null } },
    },
  });
  adapter.objects.set("wx-030-2b3c.power", { type: "state", common: {} });
  return { adapter, dm: new YamahaDeviceManagement(adapter as never) };
}

/**
 * The cards the device manager shows.
 *
 * @param dm the device manager
 * @returns the cards
 */
async function cardsOf(dm: YamahaDeviceManagement): Promise<Array<{ id: string; actions: Action[] }>> {
  const cards: Array<{ id: string; actions: Action[] }> = [];
  await (dm as unknown as { loadDevices(ctx: unknown): Promise<void> }).loadDevices({
    addDevice: (card: { id: string; actions: Action[] }) => cards.push(card),
    setTotalDevices: () => undefined,
  });
  return cards;
}

describe("Y-13 delete asks first, then the device is gone for good, with one log line", () => {
  test("the delete action asks before it runs, and the question says the datapoints go with the device", async () => {
    const cards = await cardsOf(foundDevice().dm);
    const del = cards[0]?.actions.find(action => action.id === "delete");
    const question = (del?.confirmation as { en?: string } | undefined)?.en ?? "";
    expect(question).toMatch(/delete/i);
    expect(question).toMatch(/datapoints/i);
  });

  test("deleted means gone for good: removed, forgotten and kept out of every later search", async () => {
    files.excluded = [];
    const { adapter, dm } = foundDevice();
    // Positive control: the device is listed before.
    expect((await cardsOf(dm)).map(card => card.id)).toEqual(["wx-030-2b3c"]);
    await (dm as unknown as { deleteDevice(id: string): Promise<unknown> }).deleteDevice("wx-030-2b3c");
    // Its objects are gone, and its place in the list with them.
    expect([...adapter.objects.keys()]).toEqual([]);
    expect(await cardsOf(dm)).toEqual([]);
    // Found again — under its old address or a new one — it does not come back.
    expect(isExcluded([], files.excluded, { id: "wx-030-2b3c", ip: "10.0.0.5" })).toBe(true);
    expect(isExcluded([], files.excluded, { id: "other", ip: "10.0.0.99", identity: { serial: "0B11AA2B3C" } })).toBe(
      true,
    );
  });

  test("one log line names the device and the number of datapoints deleted", async () => {
    const adapter = new Yamaha() as unknown as Owner;
    adapter.objects.set("kitchen", { type: "device", common: {} });
    adapter.objects.set("kitchen.info", { type: "channel", common: {} });
    adapter.objects.set("kitchen.info.connection", { type: "state", common: {} });
    adapter.objects.set("kitchen.power", { type: "state", common: {} });
    adapter.objects.set("kitchen.volume", { type: "state", common: {} });
    adapter.objects.set("living.power", { type: "state", common: {} });
    await adapter.removeDevice("kitchen");
    const lines = adapter.log.info.mock.calls.map(call => String(call[0]));
    expect(lines.filter(line => line.includes("kitchen"))).toEqual([
      "kitchen: device deleted — removed 3 datapoint(s)",
    ]);
    expect([...adapter.objects.keys()]).toEqual(["living.power"]);
  });
});
