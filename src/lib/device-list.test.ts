import { deviceListsOf, storedFound } from "./device-list";
import { ID_SCHEME } from "./device-id";

const NS = "yamaha.0";

function device(id: string, native: Record<string, unknown>): { _id: string; type: string; native: unknown } {
  return { _id: `${NS}.${id}`, type: "device", native };
}

describe("deviceListsOf — the device list read off the device objects (3.5.0, round 170)", () => {
  test("an entered device and a found one, each from its own object", () => {
    const lists = deviceListsOf(
      [
        device("rx-v473", { entered: { name: "rx-v473", ip: "10.0.0.8" } }),
        device("wx-030-2b3c", {
          found: { ip: "10.0.0.5", identity: { serial: "0B11AA2B3C", mac: null }, model: "WX-030" },
        }),
      ],
      NS,
    );
    expect(lists.entered).toEqual([{ id: "rx-v473", name: "rx-v473", ip: "10.0.0.8" }]);
    expect(lists.found).toEqual([
      { id: "wx-030-2b3c", ip: "10.0.0.5", identity: { serial: "0B11AA2B3C" }, model: "WX-030" },
    ]);
  });

  test("an object with neither entry is no device of the list; one with both is in both", () => {
    const lists = deviceListsOf(
      [
        device("idle", { idScheme: ID_SCHEME }),
        device("both", { entered: { name: "both", ip: "10.0.0.9" }, found: { ip: "10.0.0.7" } }),
      ],
      NS,
    );
    expect(lists.entered.map(row => row.id)).toEqual(["both"]);
    expect(lists.found.map(record => record.id)).toEqual(["both"]);
  });

  test("only the adapter's own top-level device objects count", () => {
    const entered = { entered: { name: "x", ip: "10.0.0.1" } };
    const lists = deviceListsOf(
      [
        device("info", entered),
        device("rx-v473.zone2", entered),
        { _id: "yamaha.1.rx-v473", type: "device", native: entered },
        { _id: `${NS}.channel`, type: "channel", native: entered },
        null,
        undefined,
      ],
      NS,
    );
    expect(lists).toEqual({ entered: [], found: [] });
  });

  test("an entry without an address is none; a name that is no text is read as absent", () => {
    const lists = deviceListsOf(
      [
        device("a", { entered: { name: "a" } }),
        device("b", { entered: { name: 7, ip: "10.0.0.2" } }),
        device("c", { found: { ip: "" } }),
        device("d", { entered: "10.0.0.4", found: [] }),
      ],
      NS,
    );
    expect(lists.entered).toEqual([{ id: "b", ip: "10.0.0.2" }]);
    expect(lists.found).toEqual([]);
  });

  test("services count only with both flags; an identity of nothing but zeros is none", () => {
    const lists = deviceListsOf(
      [
        device("a", { found: { ip: "10.0.0.1", services: { yxc: true, xml: false } } }),
        device("b", { found: { ip: "10.0.0.2", services: { yxc: true } } }),
        device("c", { found: { ip: "10.0.0.3", identity: { serial: "00000000", mac: null } } }),
      ],
      NS,
    );
    expect(lists.found).toEqual([
      { id: "a", ip: "10.0.0.1", services: { yxc: true, xml: false } },
      { id: "b", ip: "10.0.0.2" },
      { id: "c", ip: "10.0.0.3" },
    ]);
  });

  // A device whose move stays open must not run twice.
  test("a device in the middle of an id move is listed once", () => {
    const entry = { entered: { name: "B_ro", ip: "10.0.0.6" } };
    const copy = device("rx-v685-2b3c", { ...entry, movedCarry: { from: `${NS}.B_ro` } });
    const ids = (...objects: Array<ReturnType<typeof device>>): string[] =>
      deviceListsOf(objects, NS).entered.map(row => row.id);
    expect(ids(device("B_ro", { ...entry, nextId: "rx-v685-2b3c" }), copy)).toEqual(["B_ro"]);
    // The old one gone, only a room still waits to be written: the device lives here.
    expect(ids(copy)).toEqual(["rx-v685-2b3c"]);
    // A device made again under the old id moves nowhere.
    expect(ids(device("B_ro", entry), copy)).toEqual(["B_ro", "rx-v685-2b3c"]);
  });

  test("another device at the id a move was decided for is listed beside it", () => {
    const lists = deviceListsOf(
      [
        device("Bad", { entered: { name: "Bad", ip: "10.0.0.6" }, nextId: "rx-v473", movingTo: "rx-v473" }),
        device("rx-v473", { entered: { name: "rx-v473", ip: "10.0.0.7" }, idScheme: ID_SCHEME }),
      ],
      NS,
    );
    expect(lists.entered.map(row => row.id)).toEqual(["Bad", "rx-v473"]);
  });

  test("a journal that names its own id, or no text, moves nothing", () => {
    const lists = deviceListsOf(
      [
        device("a", { entered: { name: "a", ip: "10.0.0.1" }, nextId: "a" }),
        device("b", { entered: { name: "b", ip: "10.0.0.2" }, nextId: 3 }),
      ],
      NS,
    );
    expect(lists.entered.map(row => row.id)).toEqual(["a", "b"]);
  });
});

describe("storedFound — the form a found device's object stores", () => {
  test("the identity with both keys, the record's id left out", () => {
    expect(
      storedFound({
        id: "wx-030-2b3c",
        ip: "10.0.0.5",
        source: "discovered",
        identity: { mac: "00A0DE112233" },
        model: "WX-030",
        services: { yxc: true, xml: false },
      }),
    ).toEqual({
      ip: "10.0.0.5",
      identity: { serial: null, mac: "00A0DE112233" },
      model: "WX-030",
      services: { yxc: true, xml: false },
    });
  });

  test("what the record does not know stays out", () => {
    expect(storedFound({ id: "a", ip: "10.0.0.1" })).toEqual({ ip: "10.0.0.1" });
  });

  test("a stored found device reads back as the record it was", () => {
    const record = { id: "a", ip: "10.0.0.1", identity: { serial: "0B11AA2B3C" }, model: "WX-030" };
    expect(deviceListsOf([device("a", { found: storedFound(record) })], NS).found).toEqual([record]);
  });
});
