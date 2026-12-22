import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";

const dirs = vi.hoisted(() => ({ dataDir: "" }));
vi.mock("@iobroker/adapter-core", () => ({ getAbsoluteInstanceDataDir: () => dirs.dataDir }));

import { discoveredStoreDeps, excludedStoreDeps, ignoredStoreDeps } from "./discovered-store-deps";

/**
 * The store's file access, on real files. Both the adapter's auto-discovery AND the device manager's delete build their
 * deps here — a diverging path would silently resurrect a deleted device on the next start, which is why the file names
 * are pinned by a test. How a file is written (temporary file, renamed over the old one) is the master's own test
 * (`data-file.test.ts`).
 */
const adapter = { namespace: "yamaha.0", log: { debug: vi.fn() } } as unknown as ioBroker.Adapter;
let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "yamaha-stores-"));
  // Not made yet: on a fresh instance the data directory does not exist.
  dirs.dataDir = join(root, "yamaha.0");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("discoveredStoreDeps", () => {
  it("reads and writes discovered.json in the instance data directory, which the write creates", () => {
    const deps = discoveredStoreDeps(adapter);
    deps.write([{ id: "RX-V685", ip: "192.168.1.20" }]);
    expect(readdirSync(dirs.dataDir)).toEqual(["discovered.json"]);
    expect(deps.read()).toEqual({ value: [{ id: "RX-V685", ip: "192.168.1.20" }] });
  });

  it("reports nothing stored, and no error, when the file is not there yet", () => {
    // The very first start has no file. A throw would abort onReady before any device is set up.
    expect(discoveredStoreDeps(adapter).read()).toEqual({});
  });

  // Review 2026-10-05, A2: EACCES (a backup restored as root), EIO or a directory in the file's place read as "no file",
  // and the start cleanup deleted every remembered device's tree.
  it("names every other read failure — an unreadable store is not an empty one", () => {
    mkdirSync(join(dirs.dataDir, "discovered.json"), { recursive: true });
    expect(discoveredStoreDeps(adapter).read().error).toContain("EISDIR");
  });

  it("names a file cut off mid-write — a 0-byte file and half a list", () => {
    mkdirSync(dirs.dataDir);
    for (const text of ["", '[{"id":"rx-v6a-2b3c"']) {
      writeFileSync(join(dirs.dataDir, "discovered.json"), text);
      expect(discoveredStoreDeps(adapter).read().error).toContain("no JSON");
    }
  });

  it("logs through the adapter", () => {
    discoveredStoreDeps(adapter).log.debug("hello");
    expect(adapter.log.debug).toHaveBeenCalledWith("hello");
  });
});

describe("ignoredStoreDeps and excludedStoreDeps", () => {
  it("keep their own files next to the discovery store — the id list stays readable by 2.11.0", () => {
    ignoredStoreDeps(adapter).write(["RX-V685"]);
    excludedStoreDeps(adapter).write([{ id: "RX-V685", ip: "192.168.1.20" }]);
    expect(readdirSync(dirs.dataDir).sort()).toEqual(["excluded.json", "ignored.json"]);
    expect(JSON.parse(readFileSync(join(dirs.dataDir, "ignored.json"), "utf8"))).toEqual(["RX-V685"]);
    expect(excludedStoreDeps(adapter).read()).toEqual({ value: [{ id: "RX-V685", ip: "192.168.1.20" }] });
  });
});
