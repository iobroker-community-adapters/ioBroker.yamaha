import { API_COUNTERPARTS, type ApiLimit } from "./api-limits";
import { HOST_HOLD, HTTP_COUNTERPART, HostHold, httpWindows, retryAfterMs, windowsOf } from "./host-hold";
import type { CommandGateTimers } from "./lifecycle/command-gate";
import { HttpStatusError } from "./util";

/**
 * Fleet suite D21 in seconds (2026-10-22): the inventory run found calls 2.6 s after a 429 with `retry-after: 60`, and
 * eight calls a minute to every host that answered 500 to everything, minute after minute. The callers here fire like
 * the adapter did in that run — a start burst, then two calls (MusicCast and XML) every 7.5 s — and the wire calls are
 * judged by the suite's own rules.
 */

const MINUTE = 60_000;

/**
 * Fire the adapter's measured schedule at a hold whose host answers every call with one status.
 *
 * @param status the status of every answer
 * @param minutes how long
 * @param retryAfter the `Retry-After` of every answer
 * @returns the times the calls reached the wire
 */
async function schedule(status: number, minutes: number, retryAfter?: string): Promise<number[]> {
  let now = 0;
  const hold = new HostHold(() => now);
  const wire: number[] = [];
  const send = (): Promise<never> => {
    wire.push(now);
    return Promise.reject(new HttpStatusError(`HTTP ${status}`, status, retryAfter));
  };
  const call = (): Promise<unknown> => hold.run("10.10.0.11", "/main/getStatus", send).catch(() => undefined);
  await Promise.all([call(), call(), call(), call()]);
  for (now = 7_500; now < minutes * MINUTE; now += 7_500) {
    await Promise.all([call(), call()]);
  }
  return wire;
}

describe("the hold of a host that answers with errors (fleet suite D21)", () => {
  test("no call reaches a host before the retry-after of its 429 has run out", async () => {
    const wire = await schedule(429, 2, "60");
    const first = wire[0];
    expect(wire.filter(t => t > first + 2_000 && t < first + 58_000)).toEqual([]);
    expect(wire.some(t => t >= first + 60_000)).toBe(true);
  });

  test("under a 500 to every answer the calls get fewer from minute to minute", async () => {
    const wire = await schedule(500, 4);
    const perMinute = [0, 1, 2, 3].map(m => wire.filter(t => t >= m * MINUTE && t < (m + 1) * MINUTE).length);
    // the suite: a host called at least twice in the second minute and as often or more in the fourth has no backoff
    expect(perMinute[1] >= 2 && perMinute[3] >= perMinute[1]).toBe(false);
    expect(perMinute[3]).toBeLessThanOrEqual(1);
  });

  test("a held call is answered like the host would — with its status, never sent", async () => {
    let now = 0;
    const hold = new HostHold(() => now);
    const send = vi.fn(() => Promise.reject(new HttpStatusError("HTTP 429", 429, "60")));
    await expect(hold.run("h", "/a", send)).rejects.toMatchObject({ statusCode: 429 });
    now = 30_000;
    await expect(hold.run("h", "/b", send)).rejects.toMatchObject({ statusCode: 429 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(hold.heldMs("h")).toBe(30_000);
    expect(hold.heldMs("other")).toBe(0);
  });

  // D6 plays one 500 to the first call of every request, and a web server that boots answers a few: neither is a series.
  test("single server errors between answers hold nothing, a 2xx ends a series", async () => {
    const hold = new HostHold(() => 0);
    const fail = (): Promise<never> => Promise.reject(new HttpStatusError("HTTP 500", 500));
    const ok = (): Promise<string> => Promise.resolve("ok");
    for (let i = 0; i < 5; i++) {
      await hold.run("h", "/a", fail).catch(() => undefined);
      await hold.run("h", "/a", fail).catch(() => undefined);
      await expect(hold.run("h", "/a", ok)).resolves.toBe("ok");
    }
    expect(hold.heldMs("h")).toBe(0);
  });

  test("a device's verdict (an XML 400 or 404) and a call nobody answered count into no series", async () => {
    const hold = new HostHold(() => 0);
    for (const e of [
      new HttpStatusError("HTTP 400", 400),
      new HttpStatusError("HTTP 404", 404),
      new Error("timeout"),
    ]) {
      for (let i = 0; i < 5; i++) {
        await hold.run("h", "/a", () => Promise.reject(e)).catch(() => undefined);
      }
    }
    expect(hold.heldMs("h")).toBe(0);
    await expect(hold.run("h", "/a", () => Promise.resolve(1))).resolves.toBe(1);
  });

  test("while a series runs, one call goes out at a time", async () => {
    let now = 0;
    const hold = new HostHold(() => now);
    const fail = (): Promise<never> => Promise.reject(new HttpStatusError("HTTP 503", 503));
    for (let i = 0; i < 3; i++) {
      await hold.run("h", "/a", fail).catch(() => undefined);
    }
    now += hold.heldMs("h");
    let answer: (value: string) => void = () => undefined;
    const probe = hold.run("h", "/a", () => new Promise<string>(resolve => (answer = resolve)));
    await expect(hold.run("h", "/b", () => Promise.resolve("b"))).rejects.toMatchObject({ statusCode: 503 });
    answer("a");
    await expect(probe).resolves.toBe("a");
    await expect(hold.run("h", "/b", () => Promise.resolve("b"))).resolves.toBe("b");
  });
});

describe("the wait a Retry-After names", () => {
  test("seconds, an HTTP date, nothing readable — and never past five minutes", () => {
    expect(retryAfterMs("60", 0)).toBe(60_000);
    expect(retryAfterMs(" 5 ", 0)).toBe(5_000);
    expect(retryAfterMs(new Date(90_000).toUTCString(), 0)).toBe(90_000);
    expect(retryAfterMs(undefined, 0)).toBe(60_000);
    expect(retryAfterMs("soon", 0)).toBe(60_000);
    expect(retryAfterMs("3600", 0)).toBe(300_000);
    expect(retryAfterMs(new Date(0).toUTCString(), 10_000)).toBe(0);
  });
});

/** A clock whose timers fire only when the test moves it on. */
function fakeClock(): {
  timers: CommandGateTimers;
  now: () => number;
  advance: (to: number) => Promise<void>;
  jump: (to: number) => void;
} {
  let now = 0;
  let next = 0;
  const due: Array<{ at: number; id: number; fn: () => void }> = [];
  const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve));
  return {
    timers: {
      schedule: (fn, ms) => {
        due.push({ at: now + ms, id: ++next, fn });
        return next;
      },
      cancel: handle => {
        const at = due.findIndex(timer => timer.id === handle);
        if (at >= 0) {
          due.splice(at, 1);
        }
      },
    },
    now: () => now,
    advance: async to => {
      for (;;) {
        await settle();
        const first = due.filter(timer => timer.at <= to).sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!first) {
          break;
        }
        due.splice(due.indexOf(first), 1);
        now = first.at;
        first.fn();
      }
      now = to;
      await settle();
    },
    // the time moves on before a timer that is due has fired
    jump: to => {
      now = to;
    },
  };
}

/**
 * The calls one window held at each send, counted like the inventory's limit judge (`test/fleet-suites.js` heldAt,
 * round 170): a call holds its place from its send until the window's length after its answer.
 *
 * @param calls the calls in the order they went out
 * @param seconds the window
 * @returns the most calls held at once
 */
function heldPeak(calls: Array<{ sent: number; answered: number }>, seconds: number): number {
  let peak = 0;
  calls.forEach((call, j) => {
    const held = 1 + calls.slice(0, j).filter(earlier => call.sent - earlier.answered < seconds * 1000).length;
    peak = Math.max(peak, held);
  });
  return peak;
}

/**
 * Fire `count` calls at one receiver at once, each answered after `answerMs`, and run the clock until all came back.
 *
 * @param windows the windows the hold keeps
 * @param count how many calls
 * @param answerMs how long each answer takes
 * @returns every call's send and answer time
 */
async function burst(
  windows: readonly ApiLimit[],
  count: number,
  answerMs = 5,
): Promise<Array<{ sent: number; answered: number }>> {
  const clock = fakeClock();
  const hold = new HostHold(clock.now, windows);
  hold.attach(clock.timers);
  const calls: Array<{ sent: number; answered: number }> = [];
  const send = (): Promise<void> => {
    const call = { sent: clock.now(), answered: Infinity };
    calls.push(call);
    return new Promise(resolve =>
      clock.timers.schedule(() => {
        call.answered = clock.now();
        resolve();
      }, answerMs),
    );
  };
  const all = Promise.all(Array.from({ length: count }, () => hold.run("10.10.0.13", "/main/getStatus", send)));
  for (let t = 0; calls.length < count || calls.some(call => call.answered === Infinity); t += 1_000) {
    await clock.advance(t);
    if (t > 3_600_000) {
      throw new Error(`only ${calls.length} of ${count} calls went out in an hour`);
    }
  }
  await all;
  return calls;
}

describe("the windows of a receiver's HTTP calls (round 171, every declared limit kept)", () => {
  test("the hold keeps the receivers' HTTP windows of api-limits.json, each per receiver", () => {
    const declared = API_COUNTERPARTS.find(c => c.name === HTTP_COUNTERPART);
    expect(declared?.limits.length).toBeGreaterThan(0);
    expect(httpWindows()).toEqual(declared?.limits);
    expect(declared?.limits.every(limit => limit.per === "host")).toBe(true);
  });

  // the diagnostics report's capture sent 91 calls within a second and 131 within a minute to one receiver (2026-11-05)
  test("a burst of 131 calls stays within every declared window, and fills each", async () => {
    const calls = await burst(httpWindows(), 131);
    for (const limit of httpWindows()) {
      expect(heldPeak(calls, limit.seconds)).toBe(limit.max);
    }
  });

  test("a window lowered in the declaration is held as low (the inventory's press, test/press-hook.js)", async () => {
    const lowered: ApiLimit[] = [
      { max: 3, seconds: 1, per: "host", source: "pressed" },
      { max: 7, seconds: 60, per: "host", source: "pressed" },
    ];
    const calls = await burst(lowered, 20, 300);
    expect(heldPeak(calls, 1)).toBe(3);
    expect(heldPeak(calls, 60)).toBe(7);
  });

  test("a slow answer keeps its place until a window after it came", async () => {
    const calls = await burst([{ max: 2, seconds: 1, per: "host", source: "x" }], 3, 4_000);
    // the third call goes one second after the first answer, never one second after the first send
    expect(calls[2].sent).toBe(calls[0].answered + 1_000);
  });

  test("the calls waiting for a receiver go in the order they came", async () => {
    const clock = fakeClock();
    const hold = new HostHold(clock.now, [{ max: 1, seconds: 1, per: "host", source: "x" }]);
    hold.attach(clock.timers);
    const order: string[] = [];
    const send = (what: string) => (): Promise<void> => {
      order.push(what);
      return Promise.resolve();
    };
    await hold.run("a", "/1", send("first"));
    const second = hold.run("a", "/2", send("second"));
    clock.jump(1_000);
    const third = hold.run("a", "/3", send("third"));
    await clock.advance(3_000);
    await Promise.all([second, third]);
    expect(order).toEqual(["first", "second", "third"]);
  });

  test("a full receiver holds back no other one", async () => {
    const clock = fakeClock();
    const hold = new HostHold(clock.now, [{ max: 1, seconds: 60, per: "host", source: "x" }]);
    hold.attach(clock.timers);
    await hold.run("a", "/1", () => Promise.resolve());
    const waiting = hold.run("a", "/2", () => Promise.resolve("a2"));
    await expect(hold.run("b", "/1", () => Promise.resolve("b1"))).resolves.toBe("b1");
    await clock.advance(60_000);
    await expect(waiting).resolves.toBe("a2");
  });

  test("a call waiting for its place fails when no instance is left to wake it", async () => {
    const clock = fakeClock();
    const hold = new HostHold(clock.now, [{ max: 1, seconds: 60, per: "host", source: "x" }]);
    const release = hold.attach(clock.timers);
    await hold.run("a", "/1", () => Promise.resolve());
    const send = vi.fn(() => Promise.resolve());
    const waiting = hold.run("a", "/2", send);
    release();
    await expect(waiting).rejects.toThrow(/no running instance/);
    expect(send).not.toHaveBeenCalled();
  });

  test("a 429 that came while a call waited answers it like the host would", async () => {
    const clock = fakeClock();
    const hold = new HostHold(clock.now, [{ max: 1, seconds: 1, per: "host", source: "x" }]);
    hold.attach(clock.timers);
    const first = hold.run("a", "/1", () => Promise.reject(new HttpStatusError("HTTP 429", 429, "97")));
    const send = vi.fn(() => Promise.resolve());
    const waiting = hold.run("a", "/2", send).catch((e: unknown) => e);
    await expect(first).rejects.toMatchObject({ statusCode: 429 });
    await clock.advance(1_000);
    expect(await waiting).toMatchObject({ statusCode: 429 });
    expect(send).not.toHaveBeenCalled();
  });

  test("a held call fails at once, also while the windows are full — it never waits for a place first", async () => {
    const clock = fakeClock();
    const hold = new HostHold(clock.now, [{ max: 1, seconds: 60, per: "host", source: "x" }]);
    hold.attach(clock.timers);
    const refused = hold.run("a", "/1", () => Promise.reject(new HttpStatusError("HTTP 429", 429, "97")));
    await expect(refused).rejects.toMatchObject({ statusCode: 429 });
    const send = vi.fn(() => Promise.resolve());
    const answer = vi.fn();
    hold.run("a", "/2", send).catch(answer);
    await clock.advance(0); // the window of the first call stays full for a minute
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 429 }));
    expect(send).not.toHaveBeenCalled();
  });

  test("the process's hold is made from the declaration", () => {
    expect(HOST_HOLD).toBeInstanceOf(HostHold);
  });

  test("a counterpart the declaration does not name is an error, never an empty window", () => {
    expect(() => windowsOf("Yamaha receiver, nothing")).toThrow(/declares no 'Yamaha receiver, nothing'/);
  });
});

describe("a place taken now or not at all (round 171, the receivers' YNCA connections)", () => {
  test("a full window refuses at once, and frees a window's length after the place ended", () => {
    let now = 0;
    const hold = new HostHold(() => now, [{ max: 2, seconds: 60, per: "host", source: "x" }]);
    const first = hold.tryTake("a");
    const second = hold.tryTake("a");
    expect(first).toBeTypeOf("function");
    expect(second).toBeTypeOf("function");
    // a place under way counts, ended or not
    expect(hold.tryTake("a")).toBeUndefined();
    now = 5_000;
    first!();
    second!();
    now = 64_999;
    expect(hold.tryTake("a")).toBeUndefined();
    now = 65_000;
    expect(hold.tryTake("a")).toBeTypeOf("function");
  });

  test("a place ends once, however often it is ended", () => {
    let now = 0;
    const hold = new HostHold(() => now, [{ max: 1, seconds: 60, per: "host", source: "x" }]);
    const end = hold.tryTake("a")!;
    end();
    now = 30_000;
    end();
    now = 60_000;
    expect(hold.tryTake("a")).toBeTypeOf("function");
  });

  test("a full receiver refuses no other one", () => {
    const hold = new HostHold(() => 0, [{ max: 1, seconds: 60, per: "host", source: "x" }]);
    hold.tryTake("a");
    expect(hold.tryTake("a")).toBeUndefined();
    expect(hold.tryTake("b")).toBeTypeOf("function");
  });

  test("a call that waits for its place keeps it before a place taken now", async () => {
    const clock = fakeClock();
    const hold = new HostHold(clock.now, [{ max: 1, seconds: 1, per: "host", source: "x" }]);
    hold.attach(clock.timers);
    await hold.run("a", "/1", () => Promise.resolve());
    const waiting = hold.run("a", "/2", () => Promise.resolve("a2"));
    clock.jump(1_000);
    expect(hold.tryTake("a")).toBeUndefined();
    await clock.advance(1_000);
    await expect(waiting).resolves.toBe("a2");
  });
});
