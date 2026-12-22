import {
  isExcluded,
  readDiscovered,
  readExcluded,
  readIgnored,
  readJsonList,
  writeExcluded,
  writeIgnored,
  type DiscoveredStoreDeps,
} from "./discovered-store";
import type { DataFileRead } from "./data-file";

/**
 * What the data file reader hands over for a file with this text.
 *
 * @param raw the file's text
 * @returns the value, or that it holds no JSON
 */
function fileWith(raw: string): DataFileRead {
  try {
    return { value: JSON.parse(raw) as unknown };
  } catch {
    return { error: "no JSON" };
  }
}

function fakeDeps(overrides: Partial<DiscoveredStoreDeps> = {}): DiscoveredStoreDeps & { written: unknown[] } {
  const written: unknown[] = [];
  return {
    read: () => ({}),
    write: value => void written.push(value),
    log: { debug: () => {} },
    written,
    ...overrides,
  };
}

const isString = (entry: unknown): entry is string => typeof entry === "string";

// Review 2026-10-05, A2/A28: every read error and a 0-byte file read as an EMPTY, readable store — and the start cleanup
// deleted the trees of every remembered device, a broken excluded.json undid every earlier delete on the next write.
describe("readJsonList — only a missing file is an empty list", () => {
  test("a missing file is an empty, readable list", () => {
    expect(readJsonList(fakeDeps(), isString)).toEqual({ items: [], readable: true });
  });

  test("a file that cannot be read (EACCES, EIO, EISDIR) is unreadable, not empty", () => {
    const deps = fakeDeps({
      read: () => ({ error: "permission denied" }),
    });
    expect(readJsonList(deps, isString)).toEqual({
      items: [],
      readable: false,
      problem: "permission denied",
    });
  });

  test("an empty file is a write cut off, not an empty list", () => {
    for (const raw of ["", "  \n"]) {
      expect(readJsonList(fakeDeps({ read: () => fileWith(raw) }), isString)).toEqual({
        items: [],
        readable: false,
        problem: "no JSON",
      });
    }
  });

  test("a truncated or garbled file is unreadable", () => {
    const read = readJsonList(
      fakeDeps({ read: () => fileWith('[{"id":"rx-v6a-2b3c","ip":"10.0.0.5"},{"id":"wx-0') }),
      isString,
    );
    expect(read.readable).toBe(false);
    expect(read.items).toEqual([]);
  });

  test("a file that holds no list is unreadable", () => {
    expect(readJsonList(fakeDeps({ read: () => fileWith('{"id":"x"}') }), isString)).toEqual({
      items: [],
      readable: false,
      problem: "the file holds no list",
    });
  });

  test("a list keeps its usable entries and is readable", () => {
    expect(readJsonList(fakeDeps({ read: () => fileWith('["a", 1, null, "b"]') }), isString)).toEqual({
      items: ["a", "b"],
      readable: true,
    });
  });
});

describe("readDiscovered", () => {
  test("returns [] when the store file does not exist, and says nothing about it", () => {
    const unreadable = vi.fn();
    expect(readDiscovered(fakeDeps({ read: () => ({}) }), unreadable)).toEqual([]);
    expect(unreadable).not.toHaveBeenCalled();
  });

  test("returns [] on corrupt JSON — and tells the caller it could not be read", () => {
    const unreadable = vi.fn();
    expect(readDiscovered(fakeDeps({ read: () => fileWith("{not json") }), unreadable)).toEqual([]);
    expect(unreadable).toHaveBeenCalledTimes(1);
  });

  test("returns the stored records", () => {
    const raw = JSON.stringify([{ id: "Living", ip: "1.1.1.1" }]);
    expect(readDiscovered(fakeDeps({ read: () => fileWith(raw) }))).toEqual([{ id: "Living", ip: "1.1.1.1" }]);
  });

  test("returns [] when the content is not an array", () => {
    expect(readDiscovered(fakeDeps({ read: () => fileWith('{"id":"x","ip":"y"}') }))).toEqual([]);
  });

  test("drops entries without a string id and ip", () => {
    const raw = JSON.stringify([{ id: "Living", ip: "1.1.1.1" }, { id: "NoIp" }, { ip: "2.2.2.2" }, 42]);
    expect(readDiscovered(fakeDeps({ read: () => fileWith(raw) }))).toEqual([{ id: "Living", ip: "1.1.1.1" }]);
  });
});

// The 2.x id list (`ignored.json`): read for the exclusions 2.x left behind and shrunk when the user
// admits one again (a delete writes `excluded.json` since 2.12.0). Both halves used to be
// replaced by a mock in each of their two callers, so nothing ever ran this code.
describe("readIgnored", () => {
  test("returns the stored ids", () => {
    const raw = JSON.stringify(["Living", "Kitchen"]);
    expect(readIgnored(fakeDeps({ read: () => fileWith(raw) }))).toEqual(["Living", "Kitchen"]);
  });

  test("returns [] when the store file does not exist", () => {
    expect(readIgnored(fakeDeps({ read: () => ({}) }))).toEqual([]);
  });

  test("returns [] on corrupt JSON, and tells the caller", () => {
    const unreadable = vi.fn();
    expect(readIgnored(fakeDeps({ read: () => fileWith("[not json") }), unreadable)).toEqual([]);
    expect(unreadable).toHaveBeenCalledTimes(1);
  });

  test("returns [] when the read itself fails, and tells the caller why", () => {
    const unreadable = vi.fn();
    const deps = fakeDeps({ read: () => ({ error: "permission denied" }) });
    expect(readIgnored(deps, unreadable)).toEqual([]);
    expect(unreadable).toHaveBeenCalledWith("permission denied");
  });

  test("returns [] when the content is not an array", () => {
    expect(readIgnored(fakeDeps({ read: () => fileWith('{"id":"Living"}') }))).toEqual([]);
  });

  test("drops entries that are not strings", () => {
    const raw = JSON.stringify(["Living", 42, null, { id: "Kitchen" }, "Bath"]);
    expect(readIgnored(fakeDeps({ read: () => fileWith(raw) }))).toEqual(["Living", "Bath"]);
  });
});

describe("writeIgnored", () => {
  test("writes the ids as JSON", () => {
    const deps = fakeDeps();
    expect(writeIgnored(deps, ["Living", "Kitchen"])).toBe(true);
    expect(deps.written).toEqual([["Living", "Kitchen"]]);
  });

  test("stores each id once — a rewrite never duplicates an entry", () => {
    const deps = fakeDeps();
    writeIgnored(deps, ["Living", "Kitchen", "Living"]);
    expect(deps.written).toEqual([["Living", "Kitchen"]]);
  });

  test("swallows a write failure and reports it", () => {
    const deps = fakeDeps({
      write: () => {
        throw new Error("disk full");
      },
    });
    expect(writeIgnored(deps, ["Living"])).toBe(false);
  });
});

describe("readExcluded", () => {
  test("reads the stored entries", () => {
    const deps = fakeDeps({ read: () => fileWith(JSON.stringify([{ id: "RX-V685", ip: "192.168.1.20" }])) });
    expect(readExcluded(deps)).toEqual([{ id: "RX-V685", ip: "192.168.1.20" }]);
  });

  test("starts empty on a missing, corrupt or non-list file — the last two told as unreadable", () => {
    const unreadable = vi.fn();
    expect(readExcluded(fakeDeps(), unreadable)).toEqual([]);
    expect(unreadable).not.toHaveBeenCalled();
    expect(readExcluded(fakeDeps({ read: () => fileWith("{nope") }), unreadable)).toEqual([]);
    expect(readExcluded(fakeDeps({ read: () => fileWith('{"id":"x"}') }), unreadable)).toEqual([]);
    expect(unreadable).toHaveBeenCalledTimes(2);
  });

  test("starts empty when the read itself rejects, and tells the caller", () => {
    const unreadable = vi.fn();
    expect(readExcluded(fakeDeps({ read: () => ({ error: "EACCES" }) }), unreadable)).toEqual([]);
    expect(unreadable).toHaveBeenCalledWith("EACCES");
  });

  test("drops entries without a string id", () => {
    const deps = fakeDeps({
      read: () => fileWith(JSON.stringify([{ ip: "1.2.3.4" }, { id: 5 }, { id: "ok" }])),
    });
    expect(readExcluded(deps)).toEqual([{ id: "ok" }]);
  });
});

describe("writeExcluded", () => {
  test("stores each id once, the later entry wins", () => {
    const deps = fakeDeps();
    writeExcluded(deps, [
      { id: "a", ip: "1.1.1.1" },
      { id: "a", ip: "2.2.2.2" },
    ]);
    expect(deps.written).toEqual([[{ id: "a", ip: "2.2.2.2" }]]);
  });

  test("swallows a write failure and reports it", () => {
    const deps = fakeDeps({
      write: () => {
        throw new Error("disk");
      },
    });
    expect(writeExcluded(deps, [{ id: "a" }])).toBe(false);
  });
});

describe("isExcluded", () => {
  test("matches the legacy id list", () => {
    expect(isExcluded(["RX-V685"], [], { id: "RX-V685", ip: "1.1.1.1" })).toBe(true);
  });

  test("matches an entry by id", () => {
    expect(isExcluded([], [{ id: "RX-V685" }], { id: "RX-V685", ip: "1.1.1.1" })).toBe(true);
  });

  test("matches an entry WITHOUT identity by its address", () => {
    expect(isExcluded([], [{ id: "Kitchen", ip: "1.1.1.1" }], { id: "Yamaha_RX-V6a", ip: "1.1.1.1" })).toBe(true);
  });

  test("matches an entry WITH identity by the identity, whatever the address", () => {
    const entry = { id: "Kitchen", ip: "1.1.1.1", identity: { serial: "0E897553" } };
    expect(isExcluded([], [entry], { id: "Other", ip: "9.9.9.9", identity: { serial: "0E897553" } })).toBe(true);
  });

  test("does not match by address once the entry carries an identity", () => {
    const entry = { id: "Kitchen", ip: "1.1.1.1", identity: { serial: "0E897553" } };
    expect(isExcluded([], [entry], { id: "Other", ip: "1.1.1.1", identity: { serial: "0B587073" } })).toBe(false);
  });

  test("is false for a stranger", () => {
    expect(isExcluded(["a"], [{ id: "b", ip: "2.2.2.2" }], { id: "c", ip: "3.3.3.3" })).toBe(false);
  });
});
