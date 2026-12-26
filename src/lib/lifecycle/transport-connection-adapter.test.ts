import { TransportConnectionAdapter, type AdaptedController } from "./transport-connection-adapter";
import type { ObjectDef } from "../catalog/types";

function st(id: string): ObjectDef {
  return { id, type: "state", common: { name: id, type: "number", role: "level", read: true, write: true } };
}

describe("TransportConnectionAdapter", () => {
  test("collects the controller's objects canonicalized, seeds only owned, routes writes back", async () => {
    const acks: Array<{ id: string; value: unknown }> = [];
    const writes: Array<{ stateId: string; value: unknown }> = [];
    const adapter = new TransportConnectionAdapter("yxc", "living", (id, value) => acks.push({ id, value }));

    // A fake controller built with the adapter's intercept deps — start() upserts + seeds through them.
    // subwooferVolume is YXC's own id, drifted to the canonical "sound.subwooferTrim".
    const controller: AdaptedController = {
      start: async () => {
        await adapter.interceptUpsert("living.subwooferVolume", st("subwooferVolume"));
        await adapter.interceptUpsert("living.volume", st("volume"));
        adapter.interceptSetStateAck("living.subwooferVolume", 3);
        adapter.interceptSetStateAck("living.volume", -30);
        return true;
      },
      handleWrite: (stateId, value) => {
        writes.push({ stateId, value });
      },
      onDrop: () => {},
      close: () => {},
    };
    adapter.bind(controller);

    expect(await adapter.connect()).toBe(true);
    // objects come back canonicalized: YXC subwooferVolume → sound.subwooferTrim
    expect(adapter.buildObjects().map(o => o.id)).toEqual(["sound.subwooferTrim", "volume"]);
    // seedOwned writes only the owned ids, under the device path
    adapter.seedOwned(new Set(["volume"]));
    expect(acks).toEqual([{ id: "living.volume", value: -30 }]);
    // handleWrite maps the canonical id back to the controller's own id (sound.subwooferTrim → subwooferVolume)
    void adapter.handleWrite("sound.subwooferTrim", 5);
    expect(writes).toContainEqual({ stateId: "subwooferVolume", value: 5 });
  });

  test("after seedOwned, later pushes are filtered live (only owned reach the adapter's setStateAck)", async () => {
    const acks: Array<{ id: string; value: unknown }> = [];
    const adapter = new TransportConnectionAdapter("yxc", "living", (id, value) => acks.push({ id, value }));
    adapter.bind({
      start: () => Promise.resolve(true),
      handleWrite: () => {},
      onDrop: () => {},
      close: () => {},
    });
    await adapter.connect();
    adapter.seedOwned(new Set(["dist.role"]));
    // a live push after seeding: dist.role owned → through; power not owned → dropped
    adapter.interceptSetStateAck("living.dist.role", "server");
    adapter.interceptSetStateAck("living.power", true);
    expect(acks).toEqual([{ id: "living.dist.role", value: "server" }]);
  });

  test("connect returns false when the controller does not start; close is forwarded", async () => {
    let closed = false;
    const adapter = new TransportConnectionAdapter("xml", "living", () => {});
    adapter.bind({
      start: () => Promise.resolve(false),
      handleWrite: () => {},
      onDrop: () => {},
      close: () => {
        closed = true;
      },
    });
    expect(await adapter.connect()).toBe(false);
    adapter.close();
    expect(closed).toBe(true);
  });
});

describe("TransportConnectionAdapter within a session (2.7.0 re-collect)", () => {
  const bound = (adapter: TransportConnectionAdapter, start: () => Promise<boolean>): void =>
    adapter.bind({ start, handleWrite: () => {}, onDrop: () => {}, close: () => {} });

  test("an upsert after the handle's snapshot replaces the def by id and signals a shape change — once per real change", async () => {
    const adapter = new TransportConnectionAdapter("ynca", "living", () => {});
    bound(adapter, async () => {
      await adapter.interceptUpsert("living.volume", st("volume"));
      return true;
    });
    await adapter.connect();
    // The handle's first learn takes the collection, then arms the signal: nothing new since — no signal.
    expect(adapter.buildObjects().map(o => o.id)).toEqual(["volume"]);
    let fired = 0;
    adapter.onShapeChanged(() => {
      fired++;
    });
    expect(fired).toBe(0);
    adapter.seedOwned(new Set(["volume"]));
    // A new object mid-session: signalled, appended.
    await adapter.interceptUpsert("living.mute", st("mute"));
    expect(fired).toBe(1);
    // Until the handle takes the collection again, a further change is told no second time.
    await adapter.interceptUpsert("living.input", st("input"));
    expect(fired).toBe(1);
    expect(adapter.buildObjects().map(o => o.id)).toEqual(["volume", "mute", "input"]);
    // The same def again: nothing changed, no signal (a controller may re-upsert freely).
    await adapter.interceptUpsert("living.mute", st("mute"));
    expect(fired).toBe(1);
    // A changed def for a known id replaces it in place (order kept — parents before children).
    await adapter.interceptUpsert("living.volume", {
      ...st("volume"),
      common: { ...st("volume").common, name: "Volume (dB)" },
    });
    expect(fired).toBe(2);
    expect(adapter.buildObjects().map(o => [o.id, o.common.name])).toEqual([
      ["volume", "Volume (dB)"],
      ["mute", "mute"],
      ["input", "input"],
    ]);
  });

  // The handle arms its signals only after its first learn: a change between the learn's snapshot and the
  // registration was never told, and its value was dropped (review 2026-10-05, A8).
  test("a change after the snapshot but before the registration is told at registration", async () => {
    const adapter = new TransportConnectionAdapter("ynca", "living", () => {});
    bound(adapter, async () => {
      await adapter.interceptUpsert("living.volume", st("volume"));
      return true;
    });
    await adapter.connect();
    adapter.buildObjects();
    await adapter.interceptUpsert("living.mute", st("mute"));
    let fired = 0;
    adapter.onShapeChanged(() => fired++);
    expect(fired).toBe(1);
  });

  test("a value for an object created mid-session waits for the re-coordination, a foreign id is dropped", async () => {
    const acks: Array<{ id: string; value: unknown }> = [];
    const adapter = new TransportConnectionAdapter("ynca", "living", (id, value) => acks.push({ id, value }));
    bound(adapter, () => Promise.resolve(true));
    await adapter.connect();
    adapter.seedOwned(new Set(["volume"]));
    // The object for `mute` appears mid-session; its value arrives BEFORE the handle re-coordinated.
    await adapter.interceptUpsert("living.mute", st("mute"));
    adapter.interceptSetStateAck("living.mute", true);
    // A value for an id this transport never built belongs to another transport — not written.
    adapter.interceptSetStateAck("living.dist.role", "server");
    expect(acks).toEqual([]);
    adapter.seedOwned(new Set(["volume", "mute"]));
    expect(acks).toEqual([{ id: "living.mute", value: true }]);
    // The wait is over: a later push goes straight through, and nothing is replayed twice.
    adapter.interceptSetStateAck("living.mute", false);
    adapter.seedOwned(new Set(["volume", "mute"]));
    expect(acks).toEqual([
      { id: "living.mute", value: true },
      { id: "living.mute", value: false },
    ]);
  });

  test("an object created mid-session whose id another transport owns: its value is dropped at the arming", async () => {
    const acks: Array<{ id: string; value: unknown }> = [];
    const adapter = new TransportConnectionAdapter("ynca", "living", (id, value) => acks.push({ id, value }));
    bound(adapter, () => Promise.resolve(true));
    await adapter.connect();
    adapter.seedOwned(new Set(["volume"]));
    await adapter.interceptUpsert("living.mute", st("mute"));
    adapter.interceptSetStateAck("living.mute", true);
    // The coordination gave `mute` to another transport — the buffered value is discarded, and
    // the buffer does not grow with every later push either.
    adapter.seedOwned(new Set(["volume"]));
    adapter.interceptSetStateAck("living.mute", false);
    adapter.seedOwned(new Set(["volume"]));
    expect(acks).toEqual([]);
  });
});

describe("TransportConnectionAdapter — verifyAlive", () => {
  test("forwards verifyAlive to a controller that has one, and is a no-op for one that has not", async () => {
    const verify = vi.fn(() => Promise.resolve(true));
    const withProbe = new TransportConnectionAdapter("yxc", "living", () => {});
    withProbe.bind({
      start: () => Promise.resolve(true),
      handleWrite: () => {},
      onDrop: () => {},
      close: () => {},
      verifyAlive: verify,
    });
    await withProbe.verifyAlive();
    expect(verify).toHaveBeenCalledTimes(1);

    // YNCA judges itself through its own keepalive — its controller offers no probe.
    const without = new TransportConnectionAdapter("ynca", "living", () => {});
    without.bind({
      start: () => Promise.resolve(true),
      handleWrite: () => {},
      onDrop: () => {},
      close: () => {},
    });
    await expect(without.verifyAlive()).resolves.toBeUndefined();
  });
});

describe("TransportConnectionAdapter takes over an id with its last value (audit 2026-09-24, C21)", () => {
  // Another transport dropped and a re-coordination hands this one the id: the controller will
  // not repeat an unchanged value, so the tree kept the dropped owner's value until the device changed.
  test("an id newly owned after a re-coordination gets its last seen value at once", async () => {
    const acks: Array<{ id: string; value: unknown }> = [];
    const adapter = new TransportConnectionAdapter("xml", "living", (id, value) => acks.push({ id, value }));
    adapter.bind({
      start: () => Promise.resolve(true),
      handleWrite: () => {},
      onDrop: () => {},
      close: () => {},
    });
    await adapter.connect();
    adapter.seedOwned(new Set(["mute"]));
    adapter.interceptSetStateAck("living.power", true); // not owned yet — another transport's
    expect(acks).toEqual([]);
    adapter.seedOwned(new Set(["mute", "power"]));
    expect(acks).toEqual([{ id: "living.power", value: true }]);
    // An id it already owned is not replayed on a re-arming.
    acks.length = 0;
    adapter.seedOwned(new Set(["mute", "power"]));
    expect(acks).toEqual([]);
  });
});

// MusicCast serves a Zone B as its zone2 (YXC Basic Rev 1.10 §4.2); the tree and YNCA call it Zone B.
// Before, one physical zone stood in two folders on the RX-V481/RX-V4A/RX-V583 class (audit 2026-09-29, C29).
describe("TransportConnectionAdapter — a zone folder named as the tree does", () => {
  test("zone2 ids land under multiroom.zoneB, the folder is named Zone B, writes go back to zone2", async () => {
    const acks: Array<{ id: string; value: unknown }> = [];
    const writes: string[] = [];
    const adapter = new TransportConnectionAdapter("yxc", "living", (id, value) => acks.push({ id, value }));
    adapter.bind({
      start: async () => {
        adapter.aliasZone("zone2", "zoneB");
        await adapter.interceptUpsert("living.multiroom.zone2", {
          id: "multiroom.zone2",
          type: "channel",
          common: { name: "Zone 2" },
        });
        await adapter.interceptUpsert("living.multiroom.zone2.volume", st("multiroom.zone2.volume"));
        await adapter.interceptUpsert("living.multiroom.zone2.subwooferVolume", st("multiroom.zone2.subwooferVolume"));
        adapter.interceptSetStateAck("living.multiroom.zone2.volume", 40);
        return true;
      },
      handleWrite: stateId => {
        writes.push(stateId);
      },
      onDrop: () => {},
      close: () => {},
    });
    await adapter.connect();
    const objects = adapter.buildObjects();
    expect(objects.map(o => o.id)).toEqual([
      "multiroom.zoneB",
      "multiroom.zoneB.volume",
      "multiroom.zoneB.sound.subwooferTrim",
    ]);
    expect((objects[0].common.name as Record<string, string>).en).toBe("Zone B");
    adapter.seedOwned(new Set(["multiroom.zoneB.volume"]));
    expect(acks).toEqual([{ id: "living.multiroom.zoneB.volume", value: 40 }]);
    void adapter.handleWrite("multiroom.zoneB.sound.subwooferTrim", 1);
    void adapter.handleWrite("multiroom.zoneB.volume", 30);
    expect(writes).toEqual(["multiroom.zone2.subwooferVolume", "multiroom.zone2.volume"]);
    // A value of an id the controller built no object for lands under the tree's name too.
    adapter.interceptSetStateAck("living.multiroom.zone2.mute", true);
    adapter.seedOwned(new Set(["multiroom.zoneB.volume", "multiroom.zoneB.mute"]));
    expect(acks.at(-1)).toEqual({ id: "living.multiroom.zoneB.mute", value: true });
    // And a write to an id it never built is derived back as before.
    void adapter.handleWrite("multiroom.zoneB.mute", false);
    expect(writes.at(-1)).toBe("multiroom.zone2.mute");
  });

  // The RX-V481 (zone2 = Zone B): MusicCast builds the Zone B volume sync under the tree's name itself. Derived back,
  // the write became `multiroom.zone2.volumeSync`, which the controller did not know — nothing was sent (A16).
  test("a write goes back under the id the controller built, also one it built under the tree's zone name", async () => {
    const writes: string[] = [];
    const adapter = new TransportConnectionAdapter("yxc", "rx", () => {});
    adapter.bind({
      start: async () => {
        adapter.aliasZone("zone2", "zoneB");
        await adapter.interceptUpsert("rx.multiroom.zoneB.volumeSync", st("multiroom.zoneB.volumeSync"));
        await adapter.interceptUpsert("rx.multiroom.zone2.volume", st("multiroom.zone2.volume"));
        return true;
      },
      handleWrite: stateId => {
        writes.push(stateId);
        return "sent";
      },
      onDrop: () => {},
      close: () => {},
    });
    await adapter.connect();
    expect(adapter.buildObjects().map(o => o.id)).toEqual(["multiroom.zoneB.volumeSync", "multiroom.zoneB.volume"]);
    await expect(adapter.handleWrite("multiroom.zoneB.volumeSync", true)).resolves.toBe("sent");
    await adapter.handleWrite("multiroom.zoneB.volume", 30);
    expect(writes).toEqual(["multiroom.zoneB.volumeSync", "multiroom.zone2.volume"]);
  });
});

describe("TransportConnectionAdapter — what the handle asks of a controller (2026-10-02)", () => {
  test("passes the write outcome, the read completeness and the firmware through", async () => {
    const adapter = new TransportConnectionAdapter("ynca", "living", () => {});
    let complete = false;
    const listeners: Array<() => void> = [];
    const controller: AdaptedController = {
      start: () => Promise.resolve(true),
      handleWrite: () => Promise.resolve({ refused: "@RESTRICTED" }),
      onDrop: () => {},
      close: () => {},
      readComplete: () => complete,
      onReadComplete: cb => listeners.push(cb),
      firmware: () => "1.80",
    };
    adapter.bind(controller);
    await expect(adapter.handleWrite("power", true)).resolves.toEqual({ refused: "@RESTRICTED" });
    // The last value of a datapoint, owned or not — what the handle asks whether the zone is off (#662).
    expect(adapter.reported("power")).toBeUndefined();
    adapter.interceptSetStateAck("living.power", false);
    expect(adapter.reported("power")).toBe(false);
    expect(adapter.readComplete()).toBe(false);
    let called = 0;
    adapter.onReadComplete(() => called++);
    complete = true;
    listeners.forEach(listener => listener());
    expect(adapter.readComplete()).toBe(true);
    expect(called).toBe(1);
    expect(adapter.firmware()).toBe("1.80");
  });

  test("a controller that says nothing about a write is unclear; one that cannot tell its read counts as complete", async () => {
    const adapter = new TransportConnectionAdapter("xml", "living", () => {});
    await expect(adapter.handleWrite("power", true)).resolves.toBe("unavailable");
    adapter.bind({ start: () => Promise.resolve(true), handleWrite: () => {}, onDrop: () => {}, close: () => {} });
    await expect(adapter.handleWrite("power", true)).resolves.toBe("unclear");
    expect(adapter.readComplete()).toBe(true);
    expect(adapter.firmware()).toBeUndefined();
  });
});

describe("TransportConnectionAdapter — answers", () => {
  const controller = { start: () => Promise.resolve(true), handleWrite: () => {}, onDrop: () => {}, close: () => {} };

  test("asks the controller's own question, else its liveness check; one that has neither shows no answer", async () => {
    const said = async (part: object): Promise<boolean> => {
      const adapter = new TransportConnectionAdapter("ynca", "living", () => {});
      adapter.bind({ ...controller, ...part });
      return adapter.answers();
    };
    expect(await said({ answers: () => Promise.resolve(true) })).toBe(true);
    expect(await said({ answers: () => Promise.resolve(false) })).toBe(false);
    expect(await said({ verifyAlive: () => Promise.resolve(true) })).toBe(true);
    expect(await said({ verifyAlive: () => Promise.resolve(false) })).toBe(false);
    expect(await said({})).toBe(false);
  });
});
