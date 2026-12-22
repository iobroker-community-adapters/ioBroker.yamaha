import { ID_SCHEME } from "../device-id";
import { nextIdOf, settledDevice } from "./device-move";

const OLD = "B_ro";
const NEW = "wx-030-2b3c";

/**
 * A device object as the fleet's move wrote it under the new id.
 *
 * @param common its common part
 * @param native its native part
 * @returns the object
 */
function copied(common: Record<string, unknown>, native: Record<string, unknown>): ioBroker.Object {
  return { _id: `yamaha.0.${NEW}`, type: "device", common, native } as unknown as ioBroker.Object;
}

describe("nextIdOf", () => {
  it("reads a decided id and nothing that is none", () => {
    expect(nextIdOf({ nextId: NEW })).toBe(NEW);
    for (const native of [undefined, null, {}, { nextId: 3 }, { nextId: "" }, { nextId: "a.b" }, { nextId: "a b" }]) {
      expect(nextIdOf(native)).toBeUndefined();
    }
  });
});

describe("settledDevice", () => {
  it("marks the id final, takes the decision off and keeps the user's name and label", () => {
    const obj = copied({ name: "Büro" }, { nextId: NEW, label: "Büro", labelRank: 2, model: "WX-030" });
    const settled = settledDevice(obj, OLD, NEW);
    expect(settled?.common).toEqual({ name: "Büro" });
    expect(settled?.native).toEqual({ label: "Büro", labelRank: 2, model: "WX-030", idScheme: ID_SCHEME });
    // The object read from the database is not the one that is written.
    expect(obj.native).toMatchObject({ nextId: NEW });
  });

  it("a placeholder name, label and entry that carry the old id name the new one", () => {
    const settled = settledDevice(
      copied({ name: OLD }, { nextId: NEW, label: OLD, labelRank: 1, entered: { name: OLD, ip: "192.168.1.30" } }),
      OLD,
      NEW,
    );
    expect(settled?.common).toEqual({ name: NEW });
    expect(settled?.native).toEqual({ entered: { name: NEW, ip: "192.168.1.30" }, idScheme: ID_SCHEME });
  });

  it("an entry named by its address keeps it — it goes on following its receiver", () => {
    const entered = { name: "192.168.1.30", ip: "192.168.1.30" };
    expect(settledDevice(copied({ name: "Büro" }, { nextId: NEW, entered }), OLD, NEW)?.native).toMatchObject({
      entered,
    });
  });

  it("a move an earlier version began carries no decision: its unmarked copy is known by the old name", () => {
    expect(settledDevice(copied({ name: OLD }, {}), OLD, NEW)?.common).toEqual({ name: NEW });
    expect(settledDevice(copied({ name: "x" }, { label: OLD }), OLD, NEW)?.native).toEqual({ idScheme: ID_SCHEME });
    expect(settledDevice(copied({ name: "x" }, { entered: { name: OLD } }), OLD, NEW)?.native).toMatchObject({
      entered: { name: NEW },
    });
  });

  it("another device is left alone — even one whose user gave it that name", () => {
    expect(settledDevice(copied({ name: "Bad" }, {}), OLD, NEW)).toBeUndefined();
    expect(settledDevice(copied({ name: "Bad" }, { nextId: "rx-v473" }), OLD, NEW)).toBeUndefined();
    expect(settledDevice(copied({ name: OLD }, { idScheme: ID_SCHEME }), OLD, NEW)).toBeUndefined();
  });

  it("an object without a native part is judged by its name", () => {
    const bare = { _id: "x", type: "device", common: { name: OLD } } as unknown as ioBroker.Object;
    expect(settledDevice(bare, OLD, NEW)?.native).toEqual({ idScheme: ID_SCHEME });
  });
});
