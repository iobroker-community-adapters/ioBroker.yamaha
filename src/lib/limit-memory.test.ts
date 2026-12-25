import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostHold } from "./host-hold";
import { LIMIT_MEMORY_FILE, loadLimitMemory, saveLimitMemory } from "./limit-memory";

const WINDOW = [{ max: 2, seconds: 60, per: "host" as const, source: "x" }];

describe("the windows over a restart (round 171: the restarts of one installation count together)", () => {
  let dir: string;
  let now: number;
  const hold = (): HostHold => new HostHold(() => now, WINDOW);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "yamaha-limits-"));
    now = 1_000_000;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("the next process holds what the one before it sent, until the window's length after it ended", () => {
    const before = hold();
    before.tryTake("a")!();
    now += 5_000;
    before.tryTake("a")!();
    saveLimitMemory(dir, { http: before });
    now += 3_000;
    const after = hold();
    loadLimitMemory(dir, { http: after });
    expect(after.tryTake("a")).toBeUndefined();
    expect(after.tryTake("b")).toBeTypeOf("function");
    now = 1_059_999;
    expect(after.tryTake("a")).toBeUndefined();
    now = 1_060_000;
    expect(after.tryTake("a")).toBeTypeOf("function");
    expect(after.tryTake("a")).toBeUndefined();
  });

  test("a call under way at the stop counts to the latest it can end", () => {
    const before = hold();
    before.tryTake("a");
    before.tryTake("a");
    saveLimitMemory(dir, { http: before });
    const after = hold();
    loadLimitMemory(dir, { http: after });
    now += 60_999;
    expect(after.tryTake("a")).toBeUndefined();
    now += 1;
    expect(after.tryTake("a")).toBeTypeOf("function");
  });

  test("a place that left its window is not handed on", () => {
    const before = hold();
    before.tryTake("a")!();
    now += 60_000;
    expect(before.memory()).toEqual({});
  });

  test("a hold that outlived the instance (compact group) counts nothing twice", () => {
    const shared = hold();
    shared.tryTake("a")!();
    saveLimitMemory(dir, { http: shared });
    loadLimitMemory(dir, { http: shared });
    expect(shared.memory()).toEqual({ a: [1_000_000] });
  });

  test("two calls that ended in the same millisecond are two places", () => {
    const after = hold();
    after.remember({ a: [now, now] });
    expect(after.tryTake("a")).toBeUndefined();
  });

  test("a time from after the stop (the clock was set back) holds nothing", () => {
    const after = hold();
    after.remember({ a: [now + 1_001, now + 1_001] });
    expect(after.memory()).toEqual({});
  });

  test("each hold gets its own windows back", () => {
    const http = hold();
    const ynca = hold();
    http.tryTake("a")!();
    ynca.tryTake("b")!();
    saveLimitMemory(dir, { http, ynca });
    const after = { http: hold(), ynca: hold() };
    loadLimitMemory(dir, after);
    expect(after.http.memory()).toEqual({ a: [now] });
    expect(after.ynca.memory()).toEqual({ b: [now] });
  });

  test.each(["", "null", "[]", '{"http":5}', '{"http":{"a":"x","b":[null,"1"]}}'])(
    "an unusable file (%s) counts nothing",
    text => {
      writeFileSync(join(dir, LIMIT_MEMORY_FILE), text);
      const after = hold();
      loadLimitMemory(dir, { http: after });
      expect(after.memory()).toEqual({});
    },
  );

  test("without a file nothing is counted, and the process's holds are the ones written", () => {
    loadLimitMemory(dir);
    saveLimitMemory(dir);
    expect(Object.keys(JSON.parse(readFileSync(join(dir, LIMIT_MEMORY_FILE), "utf8")) as object)).toEqual([
      "http",
      "ynca",
      "search",
    ]);
  });
});
