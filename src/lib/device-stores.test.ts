import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";

const dirs = vi.hoisted(() => ({ dataDir: "" }));
vi.mock("@iobroker/adapter-core", () => ({ getAbsoluteInstanceDataDir: () => dirs.dataDir }));

import {
  DeviceStores,
  deviceStoresOf,
  rememberedDevices,
  type FoundDevices,
  type StoreSnapshot,
} from "./device-stores";
import { isExcluded, type DiscoveredStoreDeps } from "./discovered-store";
import type { DeviceRecord } from "./types";

/** One in-memory file: its content (undefined = missing), every write, and an optional write failure. */
interface MemoryFile extends DiscoveredStoreDeps {
  content: string | undefined;
  writes: string[];
  writeFails?: Error;
}

function memoryFile(content?: unknown): MemoryFile {
  const file: MemoryFile = {
    content: content === undefined ? undefined : typeof content === "string" ? content : JSON.stringify(content),
    writes: [],
    read: () => {
      if (file.content === undefined) {
        return {};
      }
      try {
        return { value: JSON.parse(file.content) as unknown };
      } catch {
        return { error: "no JSON" };
      }
    },
    write: value => {
      if (file.writeFails) {
        throw file.writeFails;
      }
      file.content = JSON.stringify(value);
      file.writes.push(file.content);
    },
    log: { debug: () => undefined },
  };
  return file;
}

/** The found devices' objects in memory: what each object's `native.found` holds, and every put and drop. */
interface MemoryObjects extends FoundDevices {
  records: Map<string, DeviceRecord>;
  puts: string[];
  drops: string[];
  readFails?: Error;
  putFails?: Error;
}

function memoryObjects(records: DeviceRecord[] = []): MemoryObjects {
  const objects: MemoryObjects = {
    records: new Map(records.map(record => [record.id, record])),
    puts: [],
    drops: [],
    read: () =>
      objects.readFails ? Promise.reject(objects.readFails) : Promise.resolve([...objects.records.values()]),
    put: record => {
      if (objects.putFails) {
        return Promise.reject(objects.putFails);
      }
      objects.records.set(record.id, record);
      objects.puts.push(record.id);
      return Promise.resolve();
    },
    drop: id => {
      objects.records.delete(id);
      objects.drops.push(id);
      return Promise.resolve();
    },
  };
  return objects;
}

function owner(lists: { found?: MemoryObjects; excluded?: MemoryFile; ignored?: MemoryFile } = {}): {
  stores: DeviceStores;
  found: MemoryObjects;
  files: Record<"excluded" | "ignored", MemoryFile>;
  log: { debug: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };
} {
  const files = { excluded: lists.excluded ?? memoryFile(), ignored: lists.ignored ?? memoryFile() };
  const found = lists.found ?? memoryObjects();
  const log = { debug: vi.fn(), warn: vi.fn() };
  return { stores: new DeviceStores(files, found, log), found, files, log };
}

describe("DeviceStores — the one owner of the three lists (review 2026-10-05, A2/A28/A31)", () => {
  test("reads the three lists and names the ones it could not read", async () => {
    const { stores } = owner({
      found: memoryObjects([{ id: "wx-030-2b3c", ip: "10.0.0.5" }]),
      excluded: memoryFile("{broken"),
      ignored: memoryFile(["Old"]),
    });
    const now = await stores.read();
    expect(now.discovered).toEqual([{ id: "wx-030-2b3c", ip: "10.0.0.5" }]);
    expect(now.excluded).toEqual([]);
    expect(now.ignored).toEqual(["Old"]);
    expect([...now.unreadable]).toEqual(["excluded"]);
  });

  test("writes the exclusions first — a search running meanwhile must already read them", async () => {
    const order: string[] = [];
    const { stores, files, found } = owner({ found: memoryObjects([{ id: "a", ip: "1.1.1.1" }]) });
    for (const name of ["excluded", "ignored"] as const) {
      const write = files[name].write;
      files[name].write = text => {
        order.push(name);
        return write(text);
      };
    }
    const drop = found.drop;
    found.drop = id => {
      order.push("discovered");
      return drop(id);
    };
    const writes = await stores.update(now => ({
      discovered: [],
      excluded: [...now.excluded, { id: "a", ip: "1.1.1.1" }],
      ignored: ["x"],
    }));
    expect(order).toEqual(["excluded", "ignored", "discovered"]);
    expect(writes).toEqual({ excluded: "written", ignored: "written", discovered: "written" });
  });

  test("writes nothing that did not change", async () => {
    const { stores, found } = owner({ found: memoryObjects([{ id: "a", ip: "1.1.1.1" }]) });
    const writes = await stores.update(now => ({ discovered: [...now.discovered] }));
    expect(writes).toEqual({ discovered: "unchanged" });
    expect(found.puts).toEqual([]);
    expect(found.drops).toEqual([]);
  });

  // 3.5.0: the found list lives in the device objects — a record that is new or changed goes into its object, one that
  // left loses its entry there, and an unchanged one is not written at all.
  test("writes the found list object by object: new and changed records put, left ones dropped", async () => {
    const { stores, found } = owner({
      found: memoryObjects([
        { id: "a", ip: "1.1.1.1" },
        { id: "b", ip: "1.1.1.2" },
        { id: "c", ip: "1.1.1.3" },
      ]),
    });
    const writes = await stores.update(() => ({
      discovered: [
        { id: "a", ip: "1.1.1.1" },
        { id: "b", ip: "1.1.1.9", identity: { serial: "0B11AA2B3C" } },
        { id: "d", ip: "1.1.1.4" },
      ],
    }));
    expect(writes).toEqual({ discovered: "written" });
    expect(found.puts).toEqual(["b", "d"]);
    expect(found.drops).toEqual(["c"]);
  });

  test("a found device that cannot be stored fails the change, said at debug", async () => {
    const { stores, found, log } = owner();
    found.putFails = new Error("objects database gone");
    const writes = await stores.update(() => ({ discovered: [{ id: "a", ip: "1.1.1.1" }] }));
    expect(writes).toEqual({ discovered: "failed" });
    expect(log.debug).toHaveBeenCalledWith("found devices: write failed (objects database gone)");
  });

  // A2: device objects that cannot be read are no empty list — nothing is put over them or dropped from them.
  test("found devices that cannot be read are an unreadable list, and no change writes them", async () => {
    const { stores, found, log } = owner({ found: memoryObjects([{ id: "a", ip: "1.1.1.1" }]) });
    found.readFails = new Error("objects database gone");
    const now = await stores.read();
    expect(now.unreadable.has("discovered")).toBe(true);
    await expect(stores.update(() => ({ discovered: [{ id: "x", ip: "1.1.1.9" }] }))).resolves.toEqual({
      discovered: "refused",
    });
    expect(found.puts).toEqual([]);
    expect(log.warn.mock.calls[0][0]).toMatch(/^the found devices' objects cannot be read \(objects database gone\)/);
  });

  // A2 case b: the search paths read the store unchecked and overwrote a broken file with what one search found — a
  // device in deep standby lost its record, and the next start cleanup its tree.
  test("never writes over a list it could not read; the later lists of the same change are skipped", async () => {
    const { stores, files, found, log } = owner({
      found: memoryObjects([{ id: "a", ip: "1.1.1.1" }]),
      excluded: memoryFile(""),
    });
    const writes = await stores.update(now => ({
      excluded: [...now.excluded, { id: "a", ip: "1.1.1.1" }],
      discovered: [],
    }));
    expect(writes).toEqual({ excluded: "refused", discovered: "skipped" });
    expect(files.excluded.content).toBe("");
    expect(found.drops).toEqual([]);
    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining("excluded.json: not written"));
  });

  test("a failed write is reported, and the rest of the change is not written", async () => {
    const { stores, files, found } = owner({ found: memoryObjects([{ id: "a", ip: "1.1.1.1" }]) });
    files.excluded.writeFails = new Error("ENOSPC");
    const writes = await stores.update(() => ({ excluded: [{ id: "a" }], discovered: [] }));
    expect(writes).toEqual({ excluded: "failed", discovered: "skipped" });
    expect([...found.records.keys()]).toEqual(["a"]);
  });

  // A31: six writers read, changed and wrote discovered.json each on their own — a delete that fell between a search's
  // read and its write came back with the search's write.
  test("changes run one after the other, each on what the one before left", async () => {
    const { stores, found } = owner({
      found: memoryObjects([
        { id: "a", ip: "1.1.1.1" },
        { id: "b", ip: "1.1.1.2" },
      ]),
    });
    let releaseRead: () => void = () => undefined;
    const realRead = found.read;
    let stalled = false;
    // The first read takes what the objects hold NOW and hands it over only later — a search's merge that read the
    // list and is still busy when the user deletes a device.
    found.read = () => {
      if (stalled) {
        return realRead();
      }
      stalled = true;
      const content = realRead();
      return new Promise(resolve => {
        releaseRead = () => resolve(content);
      });
    };
    const search = stores.update(now => ({ discovered: [...now.discovered, { id: "c", ip: "1.1.1.3" }] }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(stalled).toBe(true);
    // … while the user deletes "a".
    const removal = stores.update(now => ({ discovered: now.discovered.filter(device => device.id !== "a") }));
    await new Promise(resolve => setTimeout(resolve, 0));
    releaseRead();
    await Promise.all([search, removal]);
    expect([...found.records.values()]).toEqual([
      { id: "b", ip: "1.1.1.2" },
      { id: "c", ip: "1.1.1.3" },
    ]);
  });

  test("a change that throws rejects its caller and leaves the chain usable", async () => {
    const { stores } = owner();
    await expect(
      stores.update(() => {
        throw new Error("bug");
      }),
    ).rejects.toThrow("bug");
    await expect(stores.read()).resolves.toMatchObject({ discovered: [] });
  });

  test("says once per outage that a list cannot be read, then at debug, and again after it recovered", async () => {
    const excluded = memoryFile("{broken");
    const { stores, log } = owner({ excluded });
    await stores.read();
    await stores.read();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0][0]).toMatch(/^excluded\.json cannot be read \(.+\) — it is kept as it is/);
    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining("excluded.json cannot be read"));
    excluded.content = "[]";
    await stores.read();
    excluded.content = "";
    await stores.read();
    expect(log.warn).toHaveBeenCalledTimes(2);
  });
});

describe("rememberedDevices — the exclusion filter every path applies (review 2026-10-05, A31)", () => {
  const snapshot = (over: Partial<StoreSnapshot>): StoreSnapshot => ({
    discovered: [],
    excluded: [],
    ignored: [],
    unreadable: new Set(),
    ...over,
  });

  test("a record that is also excluded — a delete whose store write failed — is not remembered", () => {
    const now = snapshot({
      discovered: [
        { id: "rx-v685", ip: "192.168.1.20" },
        { id: "wx-021", ip: "192.168.1.21" },
        { id: "Old", ip: "192.168.1.22" },
      ],
      excluded: [{ id: "rx-v685", ip: "192.168.1.20" }],
      ignored: ["Old"],
    });
    expect(rememberedDevices(now).map(device => device.id)).toEqual(["wx-021"]);
  });
});

describe("the owner over the instance data directory, on a real file system", () => {
  const adapter = { namespace: "yamaha.0", log: { debug: vi.fn(), warn: vi.fn() } } as unknown as ioBroker.Adapter;

  beforeEach(() => {
    dirs.dataDir = mkdtempSync(join(tmpdir(), "yamaha-stores-"));
  });
  afterEach(() => {
    rmSync(dirs.dataDir, { recursive: true, force: true });
  });

  // Proof test shell-store / store-readable (EISDIR): read as a READABLE empty store before the fix.
  test("a directory in the file's place is an unreadable store, and nothing is written over it", async () => {
    mkdirSync(join(dirs.dataDir, "excluded.json"));
    const stores = deviceStoresOf(adapter, memoryObjects());
    const now = await stores.read();
    expect(now.unreadable.has("excluded")).toBe(true);
    await expect(stores.update(() => ({ excluded: [{ id: "x", ip: "1.1.1.1" }] }))).resolves.toEqual({
      excluded: "refused",
    });
  });

  // Proof test store-readable (0-byte): the power cut between the truncate and the write of the old writer.
  test("a 0-byte file is an unreadable store", async () => {
    writeFileSync(join(dirs.dataDir, "ignored.json"), "");
    const now = await deviceStoresOf(adapter, memoryObjects()).read();
    expect(now.unreadable.has("ignored")).toBe(true);
  });

  // Proof test store-readable (A28): a cut-off excluded.json read as [], and the next delete wrote one entry over all
  // the earlier ones — those devices came back with the next search (Y-13).
  test("a cut-off excluded.json is kept: the next delete cannot write over the earlier ones", async () => {
    const path = join(dirs.dataDir, "excluded.json");
    const broken = '[{"id":"rx-v6a-2b3c","identity":{"serial":"0A1B2B3C"}},{"id":"wx-0';
    writeFileSync(path, broken);
    const stores = deviceStoresOf(adapter, memoryObjects());
    const writes = await stores.update(now => ({ excluded: [...now.excluded, { id: "wx-030-f504" }] }));
    expect(writes.excluded).toBe("refused");
    expect(readFileSync(path, "utf8")).toBe(broken);
  });

  test("a readable store is replaced whole, and reads back what was written", async () => {
    const stores = deviceStoresOf(adapter, memoryObjects());
    await stores.update(() => ({ excluded: [{ id: "rx-v6a-2b3c", identity: { serial: "0A1B2B3C" } }] }));
    const now = await stores.read();
    expect(now.unreadable.size).toBe(0);
    expect(isExcluded(now.ignored, now.excluded, { id: "x", ip: "10.0.0.5", identity: { serial: "0A1B2B3C" } })).toBe(
      true,
    );
  });
});
