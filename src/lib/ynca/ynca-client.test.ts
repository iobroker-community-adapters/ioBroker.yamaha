import { vi } from "vitest";
import { CommandGate } from "../lifecycle/command-gate";

/** node:net is mocked so the DEFAULT socket factory (the production path) is testable. */
const netMock = vi.hoisted(() => ({
  sockets: [] as Array<{
    options: Record<string, unknown>;
    timeouts: number[];
    keepAlive: Array<[boolean, number | undefined]>;
    noDelay: boolean[];
    written: string[];
    destroyed: Error | undefined | true;
    handlers: Record<string, Array<(...a: unknown[]) => void>>;
    emit: (ev: string, ...a: unknown[]) => void;
  }>,
}));
vi.mock("node:net", async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  connect: (options: Record<string, unknown>) => {
    const s = {
      options,
      timeouts: [] as number[],
      keepAlive: [] as Array<[boolean, number | undefined]>,
      noDelay: [] as boolean[],
      written: [] as string[],
      destroyed: undefined as Error | undefined | true,
      handlers: {} as Record<string, Array<(...a: unknown[]) => void>>,
      on(ev: string, cb: (...a: unknown[]) => void) {
        (s.handlers[ev] ??= []).push(cb);
        return s;
      },
      setTimeout(ms: number) {
        s.timeouts.push(ms);
      },
      setKeepAlive(enable: boolean, initialDelay?: number) {
        s.keepAlive.push([enable, initialDelay]);
      },
      setNoDelay(enable: boolean) {
        s.noDelay.push(enable);
      },
      write(data: string | Uint8Array) {
        s.written.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
      },
      destroy(e?: Error) {
        s.destroyed = e ?? true;
      },
      emit(ev: string, ...a: unknown[]) {
        (s.handlers[ev] ?? []).forEach(h => h(...a));
      },
    };
    netMock.sockets.push(s);
    return s;
  },
}));

import { heldFactory, YNCA_CONNECTION_COUNTERPART, YNCA_CONNECTIONS, YncaClient } from "./ynca-client";
import type { YncaSocket } from "./ynca-client";
import { HostHold, windowsOf } from "../host-hold";
import { API_COUNTERPARTS } from "../api-limits";

// Test timers back onto the global clock so vi.useFakeTimers() drives them; in
// production the adapter injects this.setTimeout (the lib uses no native timer).
const testTimers = {
  schedule: (handler: () => void, ms: number): ioBroker.Timeout =>
    setTimeout(handler, ms) as unknown as ioBroker.Timeout,
  cancel: (handle: ioBroker.Timeout | undefined): void =>
    clearTimeout(handle as unknown as ReturnType<typeof setTimeout>),
};

/**
 * A real command gate for the client under test. Spacing is 0 here so the tests assert
 * the client's own behaviour; the gate's pacing has its own test suite.
 *
 * @returns a gate wired to the test timers
 */
const testGate = (): CommandGate => new CommandGate({ minSpacingMs: 0, timers: testTimers });

/** Let the gate's queue drain — writes are queued, not written synchronously any more. */
const drain = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

class FakeSocket implements YncaSocket {
  public written: string[] = [];
  /** The raw bytes of every write — the charset of a line shows only here. */
  public writtenBytes: Buffer[] = [];
  /** When each write went out, on the (fake) clock. */
  public writtenAt: number[] = [];
  public destroyed = false;
  private dataHandler?: (chunk: Uint8Array | string) => void;
  private connectHandler?: () => void;
  private closeHandler?: () => void;
  private errorHandler?: (err: Error) => void;

  public write(data: string | Uint8Array): void {
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    this.writtenBytes.push(bytes);
    this.written.push(bytes.toString("utf8"));
    this.writtenAt.push(Date.now());
  }
  public destroy(): void {
    this.destroyed = true;
  }
  public onData(handler: (chunk: Uint8Array | string) => void): void {
    this.dataHandler = handler;
  }
  public onConnect(handler: () => void): void {
    this.connectHandler = handler;
  }
  public onClose(handler: () => void): void {
    this.closeHandler = handler;
  }
  public onError(handler: (err: Error) => void): void {
    this.errorHandler = handler;
  }

  public emitConnect(): void {
    this.connectHandler?.();
  }
  public emitData(chunk: Uint8Array | string): void {
    this.dataHandler?.(chunk);
  }
  public emitClose(): void {
    this.closeHandler?.();
  }
  public emitError(err: Error): void {
    this.errorHandler?.(err);
  }
}

function fixtureFactory(): { factory: (host: string, port: number) => YncaSocket; sockets: FakeSocket[] } {
  const sockets: FakeSocket[] = [];
  return {
    sockets,
    factory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
  };
}

describe("YncaClient", () => {
  test("resolves connect on the socket connect event", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
    const connected = client.connect();
    sockets[0].emitConnect();
    await expect(connected).resolves.toBeUndefined();
  });

  test("sends a command as a CRLF-terminated YNCA line", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
    const connected = client.connect();
    sockets[0].emitConnect();
    await connected;
    void client.send("MAIN", "PWR", "On");
    expect(sockets[0].written).toContain("@MAIN:PWR=On\r\n");
  });

  // The official lists declare zone names Latin-1; a line break in a value would start a second
  // command on the wire (audit 2026-09-24, B5/B13).
  test("writes a Latin-1 function as Latin-1 bytes and never a value with a line break", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
    const connected = client.connect();
    sockets[0].emitConnect();
    await connected;
    void client.send("MAIN", "ZONENAME", "Küche", "latin1");
    void client.send("MAIN", "ZONENAME", "A\r\n@MAIN:PWR=Standby");
    await drain();
    // The bracket's closing marker follows at the gate's spacing — 0 here, so it is on the wire already.
    const lines = sockets[0].writtenBytes.filter(bytes => bytes.toString("latin1") !== "@SYS:VERSION=?\r\n");
    expect(lines).toEqual([Buffer.from("@MAIN:ZONENAME=Küche\r\n", "latin1")]);
  });

  // Round 171: the inventory's press lowers the declared YNCA limit, and every line counts in its window — a fixed
  // 100 ms inside the bracket put three lines into a window lowered to two.
  test("keeps the gate's spacing between the lines of a bracket, as between two commands", async () => {
    vi.useFakeTimers();
    try {
      const { factory, sockets } = fixtureFactory();
      const client = new YncaClient(
        "1.2.3.4",
        testTimers,
        new CommandGate({ minSpacingMs: 300, timers: testTimers }),
        factory,
      );
      const connected = client.connect();
      sockets[0].emitConnect();
      await connected;
      const start = Date.now();
      client.get("SYS", "MODELNAME");
      // Background traffic within the last two seconds: the write opens with a marker.
      const sent = client.send("MAIN", "PWR", "On");
      await vi.advanceTimersByTimeAsync(300);
      sockets[0].emitData("@SYS:VERSION=1.00\r\n");
      await vi.advanceTimersByTimeAsync(299);
      expect(sockets[0].written).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(300);
      sockets[0].emitData("@SYS:VERSION=1.00\r\n");
      await sent;
      expect(sockets[0].written).toEqual([
        "@SYS:MODELNAME=?\r\n",
        "@SYS:VERSION=?\r\n",
        "@MAIN:PWR=On\r\n",
        "@SYS:VERSION=?\r\n",
      ]);
      expect(sockets[0].writtenAt.map(t => t - start)).toEqual([0, 300, 600, 900]);
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test("sends a GET as =? terminated line", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
    const connected = client.connect();
    sockets[0].emitConnect();
    await connected;
    client.get("SYS", "MODELNAME");
    expect(sockets[0].written).toContain("@SYS:MODELNAME=?\r\n");
  });

  test("decodes incoming ok lines into messages", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
    const messages: unknown[] = [];
    client.onMessage(m => messages.push(m));
    const connected = client.connect();
    sockets[0].emitConnect();
    await connected;
    sockets[0].emitData("@MAIN:VOL=-30.0\r\n");
    expect(messages).toEqual([{ subunit: "MAIN", func: "VOL", value: "-30.0" }]);
  });

  test("ignores @UNDEFINED / @RESTRICTED lines", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
    const messages: unknown[] = [];
    client.onMessage(m => messages.push(m));
    const connected = client.connect();
    sockets[0].emitConnect();
    await connected;
    sockets[0].emitData("@UNDEFINED\r\n@RESTRICTED\r\n");
    expect(messages).toEqual([]);
  });

  test("close destroys the socket and marks unreachable", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
    const connected = client.connect();
    sockets[0].emitConnect();
    await connected;
    client.close();
    expect(sockets[0].destroyed).toBe(true);
  });

  test("fires onDrop after an unexpected close and destroys the old socket, without reopening itself", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
    let dropped = 0;
    client.onDrop(() => dropped++);
    const connected = client.connect();
    sockets[0].emitConnect();
    await connected;

    sockets[0].emitClose();

    expect(sockets[0].destroyed).toBe(true); // old socket closed (1 connection/receiver)
    expect(dropped).toBe(1); // the supervisor owns reconnect now
    expect(sockets).toHaveLength(1); // the client does not reopen on its own
  });

  test("delivers a drop that happened before onDrop was registered", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
    const connected = client.connect();
    sockets[0].emitConnect();
    await connected;

    // The socket drops in the window between connect and the supervisor wiring onDrop —
    // widened by the multi-transport boot (YXC + XML connect and the whole tree upsert
    // run before the handle's onDrop reaches this client). The drop must not be lost.
    sockets[0].emitClose();
    let dropped = 0;
    client.onDrop(() => dropped++);

    expect(dropped).toBe(1); // the latched drop fires as soon as onDrop registers
  });

  test("does not fire onDrop after an explicit close", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
    let dropped = 0;
    client.onDrop(() => dropped++);
    const connected = client.connect();
    sockets[0].emitConnect();
    await connected;

    client.close();
    sockets[0].emitClose(); // the socket's close event may still fire after destroy()

    expect(dropped).toBe(0);
    expect(sockets).toHaveLength(1);
  });

  test("readCapabilities sweeps the requested gets and builds capabilities from the responses", async () => {
    vi.useFakeTimers();
    try {
      const { factory, sockets } = fixtureFactory();
      const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
      const connected = client.connect();
      sockets[0].emitConnect();
      await connected;

      const capsPromise = client.readCapabilities([
        { subunit: "SYS", func: "MODELNAME" },
        { subunit: "MAIN", func: "PWR" },
      ]);
      await vi.advanceTimersByTimeAsync(100);
      sockets[0].emitData("@SYS:MODELNAME=RX-A810\r\n");
      await vi.advanceTimersByTimeAsync(100);
      sockets[0].emitData("@MAIN:PWR=Standby\r\n");
      await vi.advanceTimersByTimeAsync(100);
      // The sweep ends on a CONFIRMED marker, not a guessed settle window: it asks
      // @SYS:VERSION=? last and finishes the moment the device answers it.
      expect(sockets[0].written).toContain("@SYS:VERSION=?\r\n");
      sockets[0].emitData("@SYS:VERSION=1.23\r\n");
      await vi.advanceTimersByTimeAsync(10);

      const caps = await capsPromise;
      expect(caps.model).toBe("RX-A810");
      expect(caps.subunits.MAIN?.PWR).toBe("Standby");
      expect(sockets[0].written).toContain("@SYS:MODELNAME=?\r\n");
      expect(sockets[0].written).toContain("@MAIN:PWR=?\r\n");
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test("polls @SYS:MODELNAME=? as a keepalive every 30 s once started (after the sweep)", async () => {
    vi.useFakeTimers();
    try {
      const { factory, sockets } = fixtureFactory();
      const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
      void client.connect();
      sockets[0].emitConnect();
      sockets[0].written.length = 0;

      // Not armed by connect alone — the controller starts it after the sweep.
      await vi.advanceTimersByTimeAsync(30000);
      expect(sockets[0].written).toEqual([]);

      client.startKeepalive();
      // The keepalive is a command like any other: it goes through the gate, so it lands
      // on the wire one queue turn later.
      await vi.advanceTimersByTimeAsync(30000);
      expect(sockets[0].written).toEqual(["@SYS:MODELNAME=?\r\n"]); // first keepalive
      await vi.advanceTimersByTimeAsync(30000);
      expect(sockets[0].written).toHaveLength(2); // self-rescheduled, still polling
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test("tears the socket down after two unanswered keepalives — a dead receiver drops within 90 s", async () => {
    // A receiver cut from the mains sends no FIN: without this the socket stays "connected"
    // until the kernel's retransmit timeout gives up, many minutes later, and every command
    // written meanwhile vanishes into the send buffer.
    vi.useFakeTimers();
    try {
      const { factory, sockets } = fixtureFactory();
      const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
      const drops: Array<Error | undefined> = [];
      client.onDrop(reason => drops.push(reason));
      void client.connect();
      sockets[0].emitConnect();
      client.startKeepalive();
      await vi.advanceTimersByTimeAsync(30000); // first poll, unanswered
      await vi.advanceTimersByTimeAsync(30000); // second poll, unanswered
      expect(sockets[0].destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(30000); // two misses on the counter: torn down
      expect(sockets[0].destroyed).toBe(true);
      expect(sockets[0].written.filter(line => line === "@SYS:MODELNAME=?\r\n")).toHaveLength(2);
      // The socket's close then travels the usual drop path, carrying the reason.
      sockets[0].emitClose();
      expect(drops).toHaveLength(1);
      expect(drops[0]?.message).toContain("keepalive");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("any byte from the receiver counts as an answer — a busy socket is never torn down", async () => {
    vi.useFakeTimers();
    try {
      const { factory, sockets } = fixtureFactory();
      const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
      void client.connect();
      sockets[0].emitConnect();
      client.startKeepalive();
      for (let tick = 0; tick < 5; tick++) {
        await vi.advanceTimersByTimeAsync(30000);
        // Not the MODELNAME answer — a volume report is proof of life just the same.
        sockets[0].emitData("@MAIN:VOL=-20.0\r\n");
      }
      expect(sockets[0].destroyed).toBe(false);
      expect(sockets[0].written.filter(line => line === "@SYS:MODELNAME=?\r\n")).toHaveLength(5);
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("answers — does the device still answer over this connection?", () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    async function asked(): Promise<{ client: YncaClient; socket: FakeSocket; said: boolean[] }> {
      const { factory, sockets } = fixtureFactory();
      const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
      void client.connect();
      sockets[0].emitConnect();
      const said: boolean[] = [];
      void client.answers().then(there => said.push(there));
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets[0].written).toEqual(["@SYS:MODELNAME=?\r\n"]);
      return { client, socket: sockets[0], said };
    }

    test("any line is the answer", async () => {
      const { client, socket, said } = await asked();
      socket.emitData("@UNDEFINED\r\n");
      await vi.advanceTimersByTimeAsync(0);
      expect(said).toEqual([true]);
      client.close();
    });

    test("silence is none — after five seconds, and the socket stays for the keepalive to judge", async () => {
      const { client, socket, said } = await asked();
      await vi.advanceTimersByTimeAsync(4999);
      expect(said).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(said).toEqual([false]);
      expect(socket.destroyed).toBe(false);
      client.close();
    });

    test("a drop ends the question at once, and a dropped connection is not asked", async () => {
      const { client, socket, said } = await asked();
      socket.emitClose();
      await vi.advanceTimersByTimeAsync(0);
      expect(said).toEqual([false]);
      await expect(client.answers()).resolves.toBe(false);
      expect(socket.written).toHaveLength(1);
      client.close();
    });
  });

  test("cancels the keepalive on drop and on close, so no timer outlives the connection", () => {
    vi.useFakeTimers();
    try {
      const dropFx = fixtureFactory();
      const dropClient = new YncaClient("1.2.3.4", testTimers, testGate(), dropFx.factory);
      dropClient.onDrop(() => {});
      void dropClient.connect();
      dropFx.sockets[0].emitConnect();
      dropClient.startKeepalive();
      expect(vi.getTimerCount()).toBe(1); // keepalive armed
      dropFx.sockets[0].emitClose();
      expect(vi.getTimerCount()).toBe(0); // cancelled on drop

      const closeFx = fixtureFactory();
      const closeClient = new YncaClient("1.2.3.4", testTimers, testGate(), closeFx.factory);
      void closeClient.connect();
      closeFx.sockets[0].emitConnect();
      closeClient.startKeepalive();
      expect(vi.getTimerCount()).toBe(1);
      closeClient.close();
      expect(vi.getTimerCount()).toBe(0); // cancelled on close
    } finally {
      vi.useRealTimers();
    }
  });

  test("starting the keepalive twice leaves exactly one timer, not one that cannot be cancelled", () => {
    // The second call used to overwrite the handle while the first timer kept
    // re-scheduling itself — a 30 s poll nobody could stop for the rest of the process.
    vi.useFakeTimers();
    try {
      const fx = fixtureFactory();
      const client = new YncaClient("1.2.3.4", testTimers, testGate(), fx.factory);
      void client.connect();
      fx.sockets[0].emitConnect();
      client.startKeepalive();
      client.startKeepalive();
      expect(vi.getTimerCount()).toBe(1);
      client.close();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("capture keeps every received line verbatim — refusals and undecodable lines too — and ends on the marker", async () => {
    vi.useFakeTimers();
    try {
      const { factory, sockets } = fixtureFactory();
      const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
      const connected = client.connect();
      sockets[0].emitConnect();
      await connected;
      const read = client.capture([
        { subunit: "MAIN", func: "PWR" },
        { subunit: "MAIN", func: "NOPE" },
      ]);
      await vi.advanceTimersByTimeAsync(100);
      sockets[0].emitData("@MAIN:PWR=On\r\n@UNDEFINED\r\ngarbage\r\n");
      await vi.advanceTimersByTimeAsync(100);
      sockets[0].emitData("@SYS:VERSION=1.23\r\n");
      await vi.advanceTimersByTimeAsync(10);
      const { lines, complete } = await read;
      expect(lines).toEqual(["@MAIN:PWR=On", "@UNDEFINED", "garbage", "@SYS:VERSION=1.23"]);
      expect(complete).toBe(true);
      // Only reads went out.
      expect(sockets[0].written.every(line => line.endsWith("=?\r\n"))).toBe(true);
      // After the read, nothing is tapped any more.
      sockets[0].emitData("@MAIN:VOL=-30.0\r\n");
      expect(lines).toHaveLength(4);
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test("capture ends incomplete, without throwing, when the connection drops", async () => {
    vi.useFakeTimers();
    try {
      const { factory, sockets } = fixtureFactory();
      const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
      const connected = client.connect();
      sockets[0].emitConnect();
      await connected;
      const read = client.capture([
        { subunit: "MAIN", func: "PWR" },
        { subunit: "MAIN", func: "VOL" },
      ]);
      sockets[0].emitClose();
      await vi.advanceTimersByTimeAsync(6000);
      expect((await read).complete).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("readCapabilities throws on a mid-sweep drop instead of returning a partial report", async () => {
    vi.useFakeTimers();
    try {
      const { factory, sockets } = fixtureFactory();
      const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
      const connected = client.connect();
      sockets[0].emitConnect();
      await connected;
      const sweep = client.readCapabilities([
        { subunit: "SYS", func: "MODELNAME" },
        { subunit: "MAIN", func: "PWR" },
      ]);
      const assertion = expect(sweep).rejects.toThrow(/connection lost/); // attach handler now
      sockets[0].emitClose(); // drops while suspended at the first delay
      await vi.advanceTimersByTimeAsync(100);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  test("onDrop receives the last socket error as the reason", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
    let reason: Error | undefined;
    client.onDrop(r => (reason = r));
    const connected = client.connect();
    sockets[0].emitConnect();
    await connected;
    sockets[0].emitError(new Error("ECONNRESET"));
    sockets[0].emitClose();
    expect(reason?.message).toBe("ECONNRESET");
  });

  test("does not fire onDrop for a socket that never connected (connect timeout)", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
    let dropped = 0;
    client.onDrop(() => dropped++);
    const connected = client.connect();
    sockets[0].emitError(new Error("connect timeout")); // errors before ever connecting
    sockets[0].emitClose();
    await expect(connected).rejects.toThrow(/connect timeout/);
    expect(dropped).toBe(0);
  });
});

describe("YncaClient on a real TCP socket", () => {
  beforeEach(() => {
    netMock.sockets.length = 0;
  });

  test("connects to the YNCA port and arms a connect deadline it clears on connect", async () => {
    const client = new YncaClient("192.168.1.10", testTimers, testGate());
    const connecting = client.connect();
    const socket = netMock.sockets[0];
    expect(socket.options).toEqual({ host: "192.168.1.10", port: 50000 });
    // A MusicCast-only speaker has no YNCA port and never answers. Without the
    // deadline the whole start-up hangs instead of falling back to YXC.
    expect(socket.timeouts).toEqual([5000]);

    socket.emit("connect");
    // Cleared on connect, or a quiet receiver would be torn down mid-session.
    expect(socket.timeouts).toEqual([5000, 0]);
    await connecting;
    client.close();
    expect(socket.destroyed).toBeTruthy();
  });

  test("turns on TCP keepalive and switches Nagle off once connected", async () => {
    const client = new YncaClient("192.168.1.10", testTimers, testGate());
    const connecting = client.connect();
    const socket = netMock.sockets[0];
    expect(socket.keepAlive).toEqual([]);
    socket.emit("connect");
    await connecting;
    // Keepalive probes let the kernel notice a vanished peer; commands are one-line writes
    // paced 100 ms apart, and Nagle would hold a follow-up line back for up to 40 ms.
    expect(socket.keepAlive).toEqual([[true, 10000]]);
    expect(socket.noDelay).toEqual([true]);
    client.close();
  });

  test("tears the socket down when the device never answers", async () => {
    const client = new YncaClient("192.168.1.99", testTimers, testGate());
    const connecting = client.connect();
    const socket = netMock.sockets[0];
    socket.emit("timeout");
    expect((socket.destroyed as Error).message).toBe("connect timeout");
    socket.emit("error", socket.destroyed);
    socket.emit("close");
    await expect(connecting).rejects.toBeDefined();
    client.close();
  });

  test("writes a command out and hands received bytes to the message handler", async () => {
    const client = new YncaClient("192.168.1.10", testTimers, testGate());
    const messages: unknown[] = [];
    client.onMessage(m => messages.push(m));
    const connecting = client.connect();
    const socket = netMock.sockets[0];
    socket.emit("connect");
    await connecting;

    socket.written.length = 0;
    client.get("MAIN", "PWR");
    expect(socket.written.join("")).toContain("@MAIN:PWR=?");

    socket.emit("data", Buffer.from("@MAIN:PWR=On\r\n"));
    expect(messages).toContainEqual(expect.objectContaining({ subunit: "MAIN", func: "PWR", value: "On" }));
    client.close();
  });
});

describe("YncaClient refusal attribution (#615, bracketed since audit 2026-09-24 B3)", () => {
  // Real-time wait: a bracketed exchange waits for the gate's spacing between its lines on the gate's timers.
  const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
  /**
   * Wait until the condition holds — the lines go out on the gate's timers in real time, and a fixed
   * sleep was too short on a loaded machine (the full suite failed it now and then).
   *
   * @param condition what has to hold
   * @param timeoutMs how long to wait at most
   */
  const until = async (condition: () => boolean, timeoutMs = 3000): Promise<void> => {
    for (let waited = 0; !condition() && waited < timeoutMs; waited += 10) {
      await wait(10);
    }
  };

  it("attributes a @RESTRICTED between a user PUT and its closing marker to that command", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("10.0.0.2", testTimers, testGate(), factory);
    const connect = client.connect();
    sockets[0].emitConnect();
    await connect;
    const refusals: Array<{ command: string; verdict: string }> = [];
    client.onRefusal((command, verdict) => refusals.push({ command, verdict }));
    void client.send("MAIN", "SCENE", "Scene 1");
    await until(() => sockets[0].written.length >= 2);
    expect(sockets[0].written).toEqual(["@MAIN:SCENE=Scene 1\r\n", "@SYS:VERSION=?\r\n"]);
    // The 2012 generation's answer to a scene recall (ynca-python PRACTICALITIES), then the marker.
    sockets[0].emitData("@RESTRICTED\r\n@SYS:VERSION=1.00\r\n");
    await drain();
    expect(refusals).toEqual([{ command: "@MAIN:SCENE=Scene 1", verdict: "restricted" }]);
  });

  // Measured on the RX-V473: a GET answered 1.5 s later, after the next line had gone out. A
  // background refusal that arrives while a user write waits is not that write's verdict.
  it("a late background refusal before the leading marker is not the user PUT's verdict", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("10.0.0.2", testTimers, testGate(), factory);
    const connect = client.connect();
    sockets[0].emitConnect();
    await connect;
    const refusals: string[] = [];
    client.onRefusal(command => refusals.push(command));
    client.get("SYS", "HDMIOUT2");
    await drain();
    void client.send("MAIN", "LISTCURSOR", "Up");
    await drain();
    // Background traffic within the last two seconds: the write opens with a marker.
    expect(sockets[0].written).toEqual(["@SYS:HDMIOUT2=?\r\n", "@SYS:VERSION=?\r\n"]);
    sockets[0].emitData("@UNDEFINED\r\n@SYS:VERSION=1.00\r\n");
    await until(() => sockets[0].written.length >= 4);
    expect(sockets[0].written.slice(2)).toEqual(["@MAIN:LISTCURSOR=Up\r\n", "@SYS:VERSION=?\r\n"]);
    sockets[0].emitData("@SYS:VERSION=1.00\r\n");
    await drain();
    expect(refusals).toEqual([]);
  });

  it("does not blame a user write for a sweep's @UNDEFINED noise", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("10.0.0.2", testTimers, testGate(), factory);
    const connect = client.connect();
    sockets[0].emitConnect();
    await connect;
    const refusals: string[] = [];
    client.onRefusal(command => refusals.push(command));
    // A background GET answered with @UNDEFINED — no user write pending, no refusal report.
    client.get("MAIN", "SCENE1NAME");
    await drain();
    sockets[0].emitData("@UNDEFINED\r\n");
    expect(refusals).toEqual([]);
  });

  it("reports one refusal once — a second @RESTRICTED is not re-attributed", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("10.0.0.2", testTimers, testGate(), factory);
    const connect = client.connect();
    sockets[0].emitConnect();
    await connect;
    const refusals: string[] = [];
    client.onRefusal(command => refusals.push(command));
    void client.send("MAIN", "SCENE", "Scene 2");
    await until(() => sockets[0].written.length >= 2);
    sockets[0].emitData("@RESTRICTED\r\n@RESTRICTED\r\n@SYS:VERSION=1.00\r\n");
    await drain();
    expect(refusals).toEqual(["@MAIN:SCENE=Scene 2"]);
  });

  // A write-only key answers a GET with nothing, an unknown one with @UNDEFINED: the probe asks
  // without changing anything, each GET in its own bracket.
  it("probeKnown judges each function inside its own bracket", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("10.0.0.2", testTimers, testGate(), factory);
    const connect = client.connect();
    sockets[0].emitConnect();
    await connect;
    const pending = client.probeKnown("MAIN", ["LISTCURSOR", "CURSOR"]);
    /**
     * Wait until the socket carries `count` lines, then answer.
     *
     * @param count the number of lines written so far to wait for
     * @param lines what the device answers
     */
    const answerAfter = async (count: number, lines: string): Promise<void> => {
      for (let i = 0; i < 100 && sockets[0].written.length < count; i++) {
        await wait(10);
      }
      sockets[0].emitData(lines);
    };
    await answerAfter(1, "@SYS:VERSION=1\r\n"); // leading marker of LISTCURSOR
    await answerAfter(3, "@SYS:VERSION=1\r\n"); // LISTCURSOR is write-only: silence, then the marker
    await answerAfter(4, "@SYS:VERSION=1\r\n"); // leading marker of CURSOR
    await answerAfter(6, "@UNDEFINED\r\n@SYS:VERSION=1\r\n");
    expect(sockets[0].written).toEqual([
      "@SYS:VERSION=?\r\n",
      "@MAIN:LISTCURSOR=?\r\n",
      "@SYS:VERSION=?\r\n",
      "@SYS:VERSION=?\r\n",
      "@MAIN:CURSOR=?\r\n",
      "@SYS:VERSION=?\r\n",
    ]);
    await expect(pending).resolves.toEqual({ LISTCURSOR: "known", CURSOR: "undefined" });
  });
});

describe("YncaClient key presses and read-backs (audit 2026-09-29, B2/B3)", () => {
  const wait = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
  /**
   * Wait until the condition holds — the lines go out on the gate's timers in real time, and a fixed
   * sleep was too short on a loaded machine (the full suite failed it now and then).
   *
   * @param condition what has to hold
   * @param timeoutMs how long to wait at most
   */
  const until = async (condition: () => boolean, timeoutMs = 3000): Promise<void> => {
    for (let waited = 0; !condition() && waited < timeoutMs; waited += 10) {
      await wait(10);
    }
  };

  it("three quick presses of a relative key are three lines — only an absolute number collapses", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("10.0.0.2", testTimers, testGate(), factory);
    const connect = client.connect();
    sockets[0].emitConnect();
    await connect;
    void client.send("MAIN", "LISTCURSOR", "Down");
    void client.send("MAIN", "LISTCURSOR", "Down");
    void client.send("MAIN", "LISTCURSOR", "Down");
    for (let i = 0; i < 3; i++) {
      for (let n = 0; n < 50 && sockets[0].written.filter(l => l.startsWith("@SYS")).length <= i; n++) {
        await wait(10);
      }
      sockets[0].emitData("@SYS:VERSION=1.00\r\n");
    }
    await until(() => sockets[0].written.filter(line => line === "@MAIN:LISTCURSOR=Down\r\n").length >= 3);
    expect(sockets[0].written.filter(line => line === "@MAIN:LISTCURSOR=Down\r\n")).toHaveLength(3);
  });

  it("the read-back of a user write opens the next write with a marker", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("10.0.0.2", testTimers, testGate(), factory);
    const connect = client.connect();
    sockets[0].emitConnect();
    await connect;
    const refusals: string[] = [];
    client.onRefusal(command => refusals.push(command));
    // The read-back runs at user priority; its answer may come late — a refusal for a zone in standby.
    client.get("ZONE2", "VOL", "user");
    await drain();
    void client.send("MAIN", "VOL", "-40.0");
    await drain();
    expect(sockets[0].written).toEqual(["@ZONE2:VOL=?\r\n", "@SYS:VERSION=?\r\n"]);
    sockets[0].emitData("@RESTRICTED\r\n@SYS:VERSION=1.00\r\n");
    await until(() => sockets[0].written.length >= 4);
    sockets[0].emitData("@SYS:VERSION=1.00\r\n");
    await drain();
    expect(refusals).toEqual([]);
  });
});

describe("YncaClient unknown lines (audit 2026-09-24, B14)", () => {
  test("a line that decodes to nothing reaches the unknown-line handler instead of vanishing", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
    const connected = client.connect();
    sockets[0].emitConnect();
    await connected;
    const unknown: string[] = [];
    client.onUnknownLine(line => unknown.push(line));
    sockets[0].emitData("garbage without an at sign\r\n@MAIN:PWR=On\r\n");
    expect(unknown).toEqual(["garbage without an at sign"]);
  });
});

describe("YncaClient sweep marker (audit 2026-09-24, B2)", () => {
  // A drop after the last GET but before the marker's answer handed back a PARTIAL report after the
  // timeout — stored as complete.
  test("rejects when the socket drops inside the marker window", async () => {
    vi.useFakeTimers();
    try {
      const { factory, sockets } = fixtureFactory();
      const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
      const connected = client.connect();
      sockets[0].emitConnect();
      await connected;
      const caps = client.readCapabilities([{ subunit: "MAIN", func: "PWR" }]);
      const verdict = caps.then(
        () => "resolved",
        (e: Error) => e.message,
      );
      await vi.advanceTimersByTimeAsync(150);
      expect(sockets[0].written).toContain("@SYS:VERSION=?\r\n");
      sockets[0].emitClose();
      await vi.advanceTimersByTimeAsync(10);
      await expect(verdict).resolves.toBe("connection lost during capability sweep");
    } finally {
      vi.useRealTimers();
    }
  });

  // Review 2026-10-05, A42: a sweep ended on the FIRST `@SYS:VERSION=` line — a version read in its own list
  // answered late, it handed back a report the device had not finished.
  test("a sweep ends on its own marker, not on the answer to a version read in its list", async () => {
    vi.useFakeTimers();
    try {
      const { factory, sockets } = fixtureFactory();
      const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
      const connected = client.connect();
      sockets[0].emitConnect();
      await connected;
      let done = false;
      const caps = client
        .readCapabilities([
          { subunit: "SYS", func: "VERSION" },
          { subunit: "MAIN", func: "PWR" },
        ])
        .finally(() => (done = true));
      await vi.advanceTimersByTimeAsync(10);
      expect(sockets[0].written.filter(line => line === "@SYS:VERSION=?\r\n")).toHaveLength(2);
      // A slow device: the answer to the version READ arrives after the closing marker went out.
      sockets[0].emitData("@SYS:VERSION=1.23\r\n");
      await vi.advanceTimersByTimeAsync(10);
      expect(done).toBe(false);
      sockets[0].emitData("@MAIN:PWR=On\r\n@SYS:VERSION=1.23\r\n");
      await vi.advanceTimersByTimeAsync(10);
      await expect(caps).resolves.toMatchObject({ subunits: { MAIN: { PWR: "On" } } });
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test("of two sweeps at once, the second is not ended by the first one's marker", async () => {
    vi.useFakeTimers();
    try {
      const { factory, sockets } = fixtureFactory();
      const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
      const connected = client.connect();
      sockets[0].emitConnect();
      await connected;
      // A background refresh and a menu proof, both at the 30 s mark after PWR=On.
      const refresh = client.readCapabilities([{ subunit: "MAIN", func: "PWR" }]);
      const proof = client.readCapabilities([{ subunit: "NETRADIO", func: "LISTINFO" }]);
      await vi.advanceTimersByTimeAsync(10);
      expect(sockets[0].written).toEqual([
        "@MAIN:PWR=?\r\n",
        "@NETRADIO:LISTINFO=?\r\n",
        "@SYS:VERSION=?\r\n",
        "@SYS:VERSION=?\r\n",
      ]);
      // The network module takes its time: the list arrives after the first marker's answer.
      sockets[0].emitData("@MAIN:PWR=On\r\n@SYS:VERSION=1.23\r\n");
      await vi.advanceTimersByTimeAsync(10);
      sockets[0].emitData("@NETRADIO:LISTLAYER=1\r\n@SYS:VERSION=1.23\r\n");
      await vi.advanceTimersByTimeAsync(10);
      await expect(refresh).resolves.toMatchObject({ subunits: { MAIN: { PWR: "On" } } });
      await expect(proof).resolves.toMatchObject({ subunits: { NETRADIO: { LISTLAYER: "1" } } });
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  // The answer order is the only attribution YNCA has: a version read whose answer never came would hand every
  // later answer to the exchange before its own — every bracket unclear, every sweep waiting out its timeout.
  test("a version read whose answer was lost does not shift the answers of later exchanges", async () => {
    vi.useFakeTimers();
    try {
      const { factory, sockets } = fixtureFactory();
      const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
      const connected = client.connect();
      sockets[0].emitConnect();
      await connected;
      // A sweep whose marker answer is lost: it ends on its timeout.
      const lost = client.capture([{ subunit: "MAIN", func: "PWR" }]);
      await vi.advanceTimersByTimeAsync(6000);
      expect((await lost).complete).toBe(false);
      await vi.advanceTimersByTimeAsync(20_000);
      // The next sweep's marker is answered — that answer is ITS answer, not the lost one's.
      const next = client.capture([{ subunit: "MAIN", func: "VOL" }]);
      await vi.advanceTimersByTimeAsync(10);
      sockets[0].emitData("@MAIN:VOL=-40.0\r\n@SYS:VERSION=1.23\r\n");
      await vi.advanceTimersByTimeAsync(10);
      await expect(next).resolves.toEqual({ lines: ["@MAIN:VOL=-40.0", "@SYS:VERSION=1.23"], complete: true });
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  // Review 2026-10-05, B7: the diagnostics read and the capability sweep are one loop — the same marker rule for
  // both, and a drop ends either at once.
  test("the diagnostics read ends on its own marker too, and keeps the lines that came", async () => {
    vi.useFakeTimers();
    try {
      const { factory, sockets } = fixtureFactory();
      const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
      const connected = client.connect();
      sockets[0].emitConnect();
      await connected;
      let done = false;
      const read = client
        .capture([
          { subunit: "SYS", func: "VERSION" },
          { subunit: "MAIN", func: "PWR" },
        ])
        .finally(() => (done = true));
      await vi.advanceTimersByTimeAsync(10);
      sockets[0].emitData("@SYS:VERSION=1.23\r\n");
      await vi.advanceTimersByTimeAsync(10);
      expect(done).toBe(false);
      sockets[0].emitData("@MAIN:PWR=On\r\n@SYS:VERSION=1.23\r\n");
      await vi.advanceTimersByTimeAsync(10);
      await expect(read).resolves.toEqual({
        lines: ["@SYS:VERSION=1.23", "@MAIN:PWR=On", "@SYS:VERSION=1.23"],
        complete: true,
      });
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  test("an unanswered marker still hands back the answers that came", async () => {
    vi.useFakeTimers();
    try {
      const { factory, sockets } = fixtureFactory();
      const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
      const connected = client.connect();
      sockets[0].emitConnect();
      await connected;
      const caps = client.readCapabilities([{ subunit: "MAIN", func: "PWR" }]);
      await vi.advanceTimersByTimeAsync(100);
      sockets[0].emitData("@MAIN:PWR=On\r\n");
      await vi.advanceTimersByTimeAsync(6000);
      await expect(caps).resolves.toEqual({ model: "", subunits: { MAIN: { PWR: "On" } } });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("YncaClient write failures (audit 2026-09-02)", () => {
  test("a socket write that throws never surfaces as an unhandled rejection", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
    const connected = client.connect();
    sockets[0].emitConnect();
    await connected;
    sockets[0].write = (): void => {
      throw new Error("write after end");
    };
    // send()/get() are fire-and-forget: a rejection out of the gate would be an unhandled
    // promise rejection — vitest fails the run on those, exactly as js-controller stops the
    // adapter. The failure is kept as the drop reason instead.
    void client.send("MAIN", "PWR", "On");
    client.get("SYS", "MODELNAME");
    await drain();
    let reason: Error | undefined;
    client.onDrop(r => (reason = r));
    sockets[0].emitClose();
    expect(reason?.message).toBe("write after end");
  });

  test("a send whose write throws keeps the error as the drop reason, without a rejection", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
    const connected = client.connect();
    sockets[0].emitConnect();
    await connected;
    sockets[0].write = (): void => {
      throw new Error("send after end");
    };
    // A send alone: its own path through the gate (the bracketed exchange) must keep the reason.
    void client.send("MAIN", "PWR", "On");
    await drain();
    let reason: Error | undefined;
    client.onDrop(r => (reason = r));
    sockets[0].emitClose();
    expect(reason?.message).toBe("send after end");
  });

  test("a read whose write throws keeps the error as the drop reason, without a rejection", async () => {
    const { factory, sockets } = fixtureFactory();
    const client = new YncaClient("1.2.3.4", testTimers, testGate(), factory);
    const connected = client.connect();
    sockets[0].emitConnect();
    await connected;
    sockets[0].write = (): void => {
      throw new Error("read after end");
    };
    // A read alone: its own path through the gate must keep the reason — a send beside it would
    // set the same field and hide a read that lost it.
    client.get("SYS", "MODELNAME");
    await drain();
    let reason: Error | undefined;
    client.onDrop(r => (reason = r));
    sockets[0].emitClose();
    expect(reason?.message).toBe("read after end");
  });
});

describe("YncaClient connections in the receiver's declared windows (round 171)", () => {
  /** A socket that keeps every handler, as a node:net socket does. */
  class ListeningSocket implements YncaSocket {
    public readonly handlers: Record<"connect" | "close" | "error", Array<(err?: Error) => void>> = {
      connect: [],
      close: [],
      error: [],
    };
    public write(): void {}
    public destroy(): void {}
    public onData(): void {}
    public onConnect(handler: () => void): void {
      this.handlers.connect.push(handler);
    }
    public onClose(handler: () => void): void {
      this.handlers.close.push(handler);
    }
    public onError(handler: (err: Error) => void): void {
      this.handlers.error.push(handler as (err?: Error) => void);
    }
    public emit(event: "connect" | "close" | "error", err?: Error): void {
      this.handlers[event].forEach(handler => handler(err));
    }
  }

  const opener = (): {
    factory: (host: string) => ListeningSocket;
    opened: Array<{ host: string; socket: ListeningSocket }>;
  } => {
    const opened: Array<{ host: string; socket: ListeningSocket }> = [];
    return {
      opened,
      factory: host => {
        const socket = new ListeningSocket();
        opened.push({ host, socket });
        return socket;
      },
    };
  };

  test("the process's connections pass the windows api-limits.json declares for them", () => {
    const declared = API_COUNTERPARTS.find(c => c.name === YNCA_CONNECTION_COUNTERPART);
    expect(declared?.limits.length).toBeGreaterThan(0);
    expect(windowsOf(YNCA_CONNECTION_COUNTERPART)).toEqual(declared?.limits);
    expect(YNCA_CONNECTIONS).toBeInstanceOf(HostHold);
  });

  test("a connection beyond the window is refused at once: no socket, the connect rejects", async () => {
    const hold = new HostHold(() => 0, [{ max: 2, seconds: 60, per: "host", source: "pressed" }]);
    const { factory, opened } = opener();
    const held = heldFactory(factory, hold);
    for (let i = 0; i < 2; i++) {
      const client = new YncaClient("10.0.0.9", testTimers, testGate(), held);
      const connected = client.connect();
      opened[i].socket.emit("connect");
      await connected;
    }
    const third = new YncaClient("10.0.0.9", testTimers, testGate(), held);
    await expect(third.connect()).rejects.toThrow(/YNCA connection to 10\.0\.0\.9 not opened/);
    expect(opened).toHaveLength(2);
    // another receiver's windows are its own
    const other = new YncaClient("10.0.0.10", testTimers, testGate(), held);
    const connected = other.connect();
    opened[2].socket.emit("connect");
    await connected;
    expect(opened.map(entry => entry.host)).toEqual(["10.0.0.9", "10.0.0.9", "10.0.0.10"]);
  });

  test("a connection holds its place until a window after it failed", async () => {
    let now = 0;
    const hold = new HostHold(() => now, [{ max: 1, seconds: 60, per: "host", source: "pressed" }]);
    const { factory, opened } = opener();
    const held = heldFactory(factory, hold);
    const first = new YncaClient("10.0.0.9", testTimers, testGate(), held).connect();
    now = 5_000;
    opened[0].socket.emit("error", new Error("connect ECONNREFUSED"));
    await expect(first).rejects.toThrow(/ECONNREFUSED/);
    now = 64_999;
    await expect(new YncaClient("10.0.0.9", testTimers, testGate(), held).connect()).rejects.toThrow(/not opened/);
    now = 65_000;
    const next = new YncaClient("10.0.0.9", testTimers, testGate(), held);
    const connected = next.connect();
    opened[1].socket.emit("connect");
    await connected;
    expect(opened).toHaveLength(2);
  });

  test("a factory that throws ends its place, so the receiver is never held for good", async () => {
    let now = 0;
    const hold = new HostHold(() => now, [{ max: 1, seconds: 60, per: "host", source: "pressed" }]);
    const held = heldFactory(() => {
      throw new Error("bad options");
    }, hold);
    await expect(new YncaClient("10.0.0.9", testTimers, testGate(), held).connect()).rejects.toThrow(/bad options/);
    now = 60_000;
    expect(hold.tryTake("10.0.0.9")).toBeTypeOf("function");
  });
});
