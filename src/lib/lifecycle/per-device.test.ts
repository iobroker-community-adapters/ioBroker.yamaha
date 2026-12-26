import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PerDeviceCaches } from "./per-device";

describe("PerDeviceCaches (audit 2026-09-29, A28)", () => {
  test("forget drops the device from every device-keyed and every state-keyed collection", () => {
    const caches = new PerDeviceCaches();
    const records = caches.map<number>();
    const ready = caches.set();
    const bounds = caches.stateMap<number>();
    const known = caches.stateSet();
    records.set("living", 1).set("kitchen", 2);
    ready.add("living").add("kitchen");
    bounds.set("living.volume", 1).set("living2.volume", 2).set("kitchen.volume", 3);
    known.add("living.power").add("kitchen.power");
    caches.forget("living");
    expect([...records.keys()]).toEqual(["kitchen"]);
    expect([...ready]).toEqual(["kitchen"]);
    // `living2` is another device — the prefix is the id and its dot.
    expect([...bounds.keys()]).toEqual(["living2.volume", "kitchen.volume"]);
    expect([...known]).toEqual(["kitchen.power"]);
  });

  // Deleting a device once cleared four of thirteen collections by hand; the pending device-object
  // patch then recreated the deleted device as a bare orphan. A collection kept per device is made
  // through the register, so the delete forgets it without a hand-kept list.
  test("the adapter keeps no loose collection beside the register", () => {
    const source = readFileSync(join(__dirname, "../../main.ts"), "utf8");
    const loose = [...source.matchAll(/private (?:readonly )?(\w+) = new (?:Map|Set)</g)].map(match => match[1]);
    // Not per device: addresses (cleared with the record), the ids deleted this session (must
    // outlive the delete), the NOTIFY throttle (per address), the searches
    // and description fetches in flight (ended on unload), and the deletes under way (the unload waits for them, and a
    // delete forgets its own device in the middle).
    // A memory of what was said is a collection too: a device's own is made through the register (`saidOf`), or a
    // device deleted and added again keeps its first refusal at debug (#662). Only the search has one beside it.
    const memories = [...source.matchAll(/private (?:readonly )?(\w+)[^=;\n]*= (?:logOnceOn|new LogOnce)\(/g)];
    expect(memories.map(match => match[1])).toEqual(["searchOnce"]);
    expect(source.match(/(?:logOnceOn|new LogOnce)\(/g)).toHaveLength(2);
    expect(loose.sort()).toEqual([
      "deletesRunning",
      "fetchesInFlight",
      "knownDeviceIps",
      "notifyProbed",
      "removed",
      "searchesInFlight",
    ]);
  });
});
