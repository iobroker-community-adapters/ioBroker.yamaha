import { afterAll, describe, expect, test, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Y-24: what the adapter remembers about a device never becomes a datapoint. It is kept in a file in the instance
// data directory — never a state, never the native part of an object — and no protocol builds a state for it.

const dataDir = vi.hoisted(() => ({ path: "" }));
// The adapter base without js-controller is the fleet's fake adapter: objects, states, log and timers in memory.
vi.mock("@iobroker/adapter-core", async () => {
  const { FakeAdapter } = await import("../lib/adapter-fake.js");
  return {
    Adapter: class extends FakeAdapter {},
    I18n: { init: vi.fn(() => Promise.resolve(undefined)) },
    getAbsoluteInstanceDataDir: () => dataDir.path,
  };
});

import * as mainModule from "../main";
const { Yamaha } = mainModule as unknown as { Yamaha: new () => ioBroker.Adapter };
import { PROFILE_KEY, type DeviceProfileStore } from "../lib/lifecycle/capability-profile";
import { mapYxcToObjects } from "../lib/yxc/object-mapper";
import { YNCA_CATALOG } from "../lib/ynca/catalog";
import { XML_AMP_CATALOG } from "../lib/xml/catalog";

interface Internals {
  objects: Map<string, Record<string, unknown>>;
  states: Map<string, unknown>;
  runTimers(): number;
  deviceRecords: Map<string, { id: string; ip: string }>;
  readyDevices: Set<string>;
  loadDeviceProfile(deviceId: string): Promise<DeviceProfileStore>;
}

describe("Y-24 what the adapter remembers is no datapoint", () => {
  afterAll(() => rmSync(dataDir.path, { recursive: true, force: true }));

  test("a learned profile goes into a file in the instance data directory, never into a state or native", async () => {
    dataDir.path = mkdtempSync(join(tmpdir(), "yamaha-y24-"));
    const adapter = new Yamaha() as unknown as Internals;
    adapter.objects.set("yamaha.0.living", { type: "device", common: { name: "living" }, native: {} });
    adapter.deviceRecords.set("living", { id: "living", ip: "10.0.0.6" });
    adapter.readyDevices.add("living");
    // The adapter's own wiring: the profile it loads for a device persists through it.
    const store = await adapter.loadDeviceProfile("living");
    store.probeMemory.set("yxcIdentity", "RX-V6A|1.0");
    store.setTree({ shared: { power: ["yxc", "ynca"] }, transports: ["yxc", "ynca"], firmware: {} });
    expect(adapter.runTimers()).toBeGreaterThan(0);
    await new Promise(resolve => setTimeout(resolve, 0));
    const files = (): string[] => readdirSync(dataDir.path).map(name => readFileSync(join(dataDir.path, name), "utf8"));
    await vi.waitFor(() => expect(files().some(text => text.includes("RX-V6A|1.0"))).toBe(true));
    // Neither the object database nor the states database holds any of it.
    expect([...adapter.objects.keys()]).toEqual(["yamaha.0.living"]);
    expect(JSON.stringify([...adapter.objects.values()])).not.toContain("RX-V6A|1.0");
    expect(adapter.objects.get("yamaha.0.living")?.native).not.toHaveProperty(PROFILE_KEY);
    expect([...adapter.states.keys()]).toEqual([]);
  });

  test("no protocol builds a datapoint for remembered device knowledge", () => {
    const ids = [
      ...YNCA_CATALOG.map(entry => entry.id),
      ...XML_AMP_CATALOG.map(entry => entry.state),
      ...mapYxcToObjects({
        zones: [{ id: "main", funcs: ["power", "volume"], inputs: ["hdmi1"] }],
        media: ["netusb", "tuner"],
        hasDistribution: true,
        tuner: { bands: ["fm"], funcs: ["fm"], presetType: "common" },
      }).map(o => o.id),
    ];
    expect(ids.filter(id => /profile|capabilit|probe|cache|learned/i.test(id))).toEqual([]);
  });
});
