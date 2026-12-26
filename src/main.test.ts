import { LogOnce } from "./lib/log-once";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi, type Mock } from "vitest";
import type * as OsModule from "node:os";
import { I18n } from "@iobroker/adapter-core";
import { HOST_HOLD } from "./lib/host-hold";
import type * as DiscoveredStoreModule from "./lib/discovered-store";

/** Each test's own instance data directory — the profile file is a real file there. */
const dataDirs = vi.hoisted(() => ({ dir: "" }));

/**
 * Orchestration tests for the adapter lifecycle. `@iobroker/adapter-core` is
 * stubbed with a minimal Adapter base class carrying in-memory object/state
 * stores; the two network-facing collaborators (the per-device transport attempt
 * and the SSDP discovery) are module-mocked, as are the list files of the instance
 * data directory. The device list lives in the device objects of the in-memory
 * store (3.5.0). The supervisor, the backoff and the pure helpers all run for real.
 */
vi.mock("@iobroker/adapter-core", () => {
  class Adapter {
    // The adapter hooks its diagnostics log ring onto these methods (LogRing.hook); the assignment is
    // ignored here, so the spies stay what every test reads.
    public log = new Proxy(
      { silly: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      { set: () => true },
    );
    public name = "yamaha";
    public namespace = "yamaha.0";
    public version = "0.0.0-test";
    public adapterDir = "/tmp/yamaha";
    public config: Record<string, unknown> = {};
    public objects = new Map<string, Record<string, unknown>>();
    public states = new Map<string, { val: unknown; ack: boolean }>();
    public foreignObjects = new Map<string, Record<string, unknown>>();
    public subscribed: string[] = [];
    public on = vi.fn();
    /** When set, every setState rejects with it — a states database that is not reachable. */
    public setStateFail: Error | null = null;
    /** When set, every extendObject rejects with it — an objects database that is not reachable. */
    public extendObjectFail: Error | null = null;
    private key(id: string): string {
      return id.replace(`${this.namespace}.`, "");
    }
    /** Every state write that REACHED the store, in order — `setState` always, `setStateChangedAsync` on change. */
    public writes: string[] = [];
    public setState = vi.fn((id: string, state: unknown) => {
      if (this.setStateFail) {
        return Promise.reject(this.setStateFail);
      }
      const s = state as { val?: unknown; ack?: boolean };
      this.states.set(this.key(id), { val: s?.val, ack: s?.ack === true });
      this.writes.push(this.key(id));
      return Promise.resolve();
    });
    /**
     * The js-controller compare (7.2.2 `_setStateChangedHelper`): written when there is no old
     * state, when `val` differs, or when `ack` differs; otherwise nothing reaches the store. Never
     * delegated to `setState` — a fake that maps both calls onto one path makes every write-count
     * assertion blind to which one the adapter uses.
     */
    public setStateChangedAsync = vi.fn((id: string, state: unknown) => {
      if (this.setStateFail) {
        return Promise.reject(this.setStateFail);
      }
      const s = state as { val?: unknown; ack?: boolean };
      const old = this.states.get(this.key(id));
      const ack = s?.ack === true;
      if (old && old.val === s?.val && old.ack === ack) {
        return Promise.resolve({ id, notChanged: true });
      }
      this.states.set(this.key(id), { val: s?.val, ack });
      this.writes.push(this.key(id));
      return Promise.resolve({ id, notChanged: false });
    });
    // A COPY, never the stored object: with a shared reference a change the adapter makes on what
    // it read would already sit in the store, and no assertion could tell a missing write from a
    // done one (fleet rule, `read-stub-copy`).
    public getStateAsync = vi.fn((id: string) => Promise.resolve(copyOf(this.states.get(this.key(id)))));
    public extendObject = vi.fn((id: string, obj: Record<string, unknown>) => {
      if (this.extendObjectFail) {
        return Promise.reject(this.extendObjectFail);
      }
      const k = this.key(id);
      const prev = this.objects.get(k) ?? {};
      // js-controller merges `common` deeply (`node.extend(true, …)`): a states map is merged KEY
      // BY KEY, `null` empties it, a map written over `null` replaces it. A shallow merge here would
      // let a dropdown-shrink test pass while production keeps every stale entry (#619).
      const prevCommon = (prev.common ?? {}) as Record<string, unknown>;
      const nextCommon = (obj.common ?? {}) as Record<string, unknown>;
      const common: Record<string, unknown> = { ...prevCommon, ...nextCommon };
      if ("states" in nextCommon) {
        const prevStates = prevCommon.states;
        const nextStates = nextCommon.states;
        common.states =
          nextStates !== null && typeof nextStates === "object" && prevStates !== null && typeof prevStates === "object"
            ? { ...prevStates, ...nextStates }
            : nextStates;
      }
      this.objects.set(k, { ...prev, ...obj, common, native: { ...(prev.native ?? {}), ...(obj.native ?? {}) } });
      return Promise.resolve();
    });
    public setObjectNotExistsAsync = vi.fn((id: string, obj: Record<string, unknown>) => {
      if (!this.objects.has(this.key(id))) {
        this.objects.set(this.key(id), obj);
      }
      return Promise.resolve();
    });
    public getObjectAsync = vi.fn((id: string) => Promise.resolve(copyOf(this.objects.get(this.key(id)))));
    public getAdapterObjectsAsync = vi.fn(() => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of this.objects) {
        // As the objects database answers: every object carries its id.
        out[`${this.namespace}.${k}`] = { ...copyOf(v), _id: `${this.namespace}.${k}` };
      }
      return Promise.resolve(out);
    });
    public delObjectAsync = vi.fn((id: string, options?: { recursive?: boolean }) => {
      const key = this.key(id);
      this.objects.delete(key);
      if (options?.recursive) {
        for (const existing of [...this.objects.keys()]) {
          if (existing.startsWith(`${key}.`)) {
            this.objects.delete(existing);
          }
        }
      }
      return Promise.resolve();
    });
    /** The objects between two full ids, each with its own copy — what the fleet's move and removal read. */
    public getObjectListAsync = vi.fn((params: { startkey: string; endkey: string }) =>
      Promise.resolve({
        rows: [...this.objects]
          .map(([k, v]) => ({ id: `${this.namespace}.${k}`, value: { ...copyOf(v), _id: `${this.namespace}.${k}` } }))
          .filter(({ id }) => id >= params.startkey && id <= params.endkey),
      }),
    );
    /** js-controller's end of the process — recorded, the process goes on in the test. */
    public terminate = vi.fn();
    /** A notification in the admin. */
    public registerNotification = vi.fn(() => Promise.resolve());
    /** Deletes ONE object by its full id. */
    public delForeignObjectAsync = vi.fn((id: string) => {
      const prefix = `${this.namespace}.`;
      if (id.startsWith(prefix)) {
        this.objects.delete(id.slice(prefix.length));
      } else {
        this.foreignObjects.delete(id);
      }
      return Promise.resolve();
    });
    public getStatesAsync = vi.fn(() => {
      const out: Record<string, { val: unknown; ack: boolean }> = {};
      for (const [k, v] of this.states) {
        out[`${this.namespace}.${k}`] = v;
      }
      return Promise.resolve(out);
    });
    /** js-controller's view `system/device` over the namespace: every own device object, nested ones too. */
    public getDevicesAsync = vi.fn(() =>
      Promise.resolve(
        [...this.objects]
          .filter(([, v]) => v.type === "device")
          .map(([k, v]) => ({ ...copyOf(v), _id: `${this.namespace}.${k}` })),
      ),
    );
    /** One object by its full id — this instance's own ones too, as the objects database answers. */
    public getForeignObjectAsync = vi.fn((id: string) =>
      Promise.resolve(
        copyOf(id.startsWith(`${this.namespace}.`) ? this.objects.get(this.key(id)) : this.foreignObjects.get(id)),
      ),
    );
    public setForeignObjectAsync = vi.fn((id: string, obj: Record<string, unknown>) => {
      this.foreignObjects.set(id, obj);
      return Promise.resolve();
    });
    /**
     * ⚠️ REPLACES, it does not merge — that is the whole reason the adapter uses it to drop a
     * key from an object. A merging double here would let a rewrite that keeps the stale bound
     * pass green, which is exactly the assertion the bounds test makes. An id inside this
     * instance's namespace lands in the ordinary object store, so the tests read it back the
     * same way they read every other object.
     */
    public setForeignObject = vi.fn((id: string, obj: Record<string, unknown>) => {
      const prefix = `${this.namespace}.`;
      if (id.startsWith(prefix)) {
        this.objects.set(id.slice(prefix.length), obj);
      } else {
        this.foreignObjects.set(id, obj);
      }
      return Promise.resolve();
    });
    public extendForeignObjectAsync = vi.fn((id: string, patch: Record<string, unknown>) => {
      // An id inside this instance's namespace is one of its own objects — the same store the
      // adapter-scoped calls use, merged the same way.
      if (id.startsWith(`${this.namespace}.`)) {
        return this.extendObject(id, patch);
      }
      const prev = this.foreignObjects.get(id) ?? {};
      this.foreignObjects.set(id, {
        ...prev,
        native: { ...(prev.native ?? {}), ...(patch.native ?? {}) },
      });
      return Promise.resolve();
    });
    /** The states of a list of full ids, or under a `<prefix>.*` pattern, keyed by full id. */
    public getForeignStatesAsync = vi.fn((wanted: string | string[]) => {
      const fits = (id: string): boolean =>
        Array.isArray(wanted) ? wanted.includes(id) : id.startsWith(wanted.replace(/\*$/, ""));
      const out: Record<string, { val: unknown; ack: boolean }> = {};
      for (const [k, v] of this.states) {
        const full = `${this.namespace}.${k}`;
        if (fits(full)) {
          out[full] = { ...v };
        }
      }
      return Promise.resolve(out);
    });
    public setForeignStateAsync = vi.fn((id: string, state: { val?: unknown; ack?: boolean }) => {
      this.states.set(this.key(id), { val: state.val, ack: state.ack === true });
      return Promise.resolve();
    });
    /** Objects under a `<prefix>.*` pattern, of one type when given — foreign ones and this instance's own. */
    public getForeignObjectsAsync = vi.fn((pattern: string, type?: string) => {
      const prefix = pattern.replace(/\*$/, "");
      const out: Record<string, unknown> = {};
      const all: Array<[string, Record<string, unknown>]> = [
        ...this.foreignObjects,
        ...[...this.objects].map(([k, v]): [string, Record<string, unknown>] => [`${this.namespace}.${k}`, v]),
      ];
      for (const [k, v] of all) {
        if (k.startsWith(prefix) && (type === undefined || v.type === type)) {
          out[k] = copyOf({ ...v, _id: k });
        }
      }
      return Promise.resolve(out);
    });
    /** js-controller's restart request — recorded, the process goes on in the test. */
    public restart = vi.fn();
    /**
     * The adapter subscribes through the awaited `…Async` form so a rejection cannot become an
     * unhandled one (js-controller turns those into an adapter stop). `subscribeFails` lets a
     * test drive that rejection path.
     */
    public subscribeFails: Error | undefined;
    public subscribeStatesAsync = vi.fn((pattern: string) => {
      if (this.subscribeFails) {
        return Promise.reject(this.subscribeFails);
      }
      this.subscribed.push(pattern);
      return Promise.resolve();
    });
    public setTimeout = vi.fn((_cb: () => void, _ms: number) => ({ kind: "timeout" }));
    public clearTimeout = vi.fn();
    public setInterval = vi.fn(() => ({ kind: "interval" }));
    public clearInterval = vi.fn();
    constructor(_opts: unknown) {}
  }
  return {
    Adapter,
    I18n: { init: vi.fn(() => Promise.resolve(undefined)) },
    getAbsoluteInstanceDataDir: () => dataDirs.dir,
  };
});

const mocks = vi.hoisted(() => ({
  attemptDevice: vi.fn(),
  identifyDevice: vi.fn((_ip: string): Promise<{ model?: string; identity?: { serial?: string } }> =>
    Promise.resolve({}),
  ),
  discoverYamaha: vi.fn((_deps?: unknown) =>
    Promise.resolve(
      [] as Array<{
        ip: string;
        name: string;
        model?: string;
        identity?: { serial?: string; mac?: string };
        services?: { yxc: boolean; xml: boolean };
      }>,
    ),
  ),
  /**
   * The devices the search found, in their device objects (`native.found`, 3.5.0) when a test's adapter comes up —
   * seeded by `setup` like the entered devices.
   */
  found: [] as Array<{
    id: string;
    ip: string;
    identity?: { serial?: string; mac?: string };
    services?: { yxc: boolean; xml: boolean };
  }>,
  discoveredStore: {
    /** What `discovered.json` of a version before 3.5.0 holds — read once, by the takeover. */
    file: [] as Array<{
      id: string;
      ip: string;
      identity?: { serial?: string; mac?: string };
      services?: { yxc: boolean; xml: boolean };
    }>,
    ignored: [] as string[],
    excluded: [] as Array<{ id: string; ip?: string; identity?: { serial?: string; mac?: string } }>,
    /** When true, `discovered.json` cannot be read at all (a damaged file) — not the same as an empty one. */
    fileUnreadable: false,
    /** When true, `excluded.json` cannot be read (a damaged file). */
    excludedUnreadable: false,
  },
  pushReceivers: [] as Array<{
    start: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    registered: string[];
  }>,
  probeDescription: vi.fn(
    (_deps: unknown, _location: string, _address: string) =>
      Promise.resolve(undefined) as Promise<
        { ip: string; name: string; model?: string; identity?: { serial?: string; mac?: string } } | null | undefined
      >,
  ),
  listeners: [] as Array<{
    deps: { interfaces: readonly string[]; onAlive: (notify: unknown, address: string) => void };
    start: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }>,
  /** Whether the next listener's start() rejects (port 1900 taken without reuseAddr on the host). */
  listenerBindFails: false,
  /** Called when a listener starts — lets a test look at the adapter's state at that moment. */
  listenerStart: undefined as (() => void) | undefined,
}));
vi.mock("./lib/attempt-device", () => ({ attemptDevice: mocks.attemptDevice }));
// Who a device added by hand says it is — the network answers here, nothing by default.
vi.mock("./lib/identify-device", () => ({ identifyDevice: mocks.identifyDevice }));
vi.mock("./lib/discovery", () => ({ discoverYamaha: mocks.discoverYamaha, probeDescription: mocks.probeDescription }));
vi.mock("./lib/ssdp-listener", () => ({
  SsdpListener: class {
    public start = vi.fn(() => {
      mocks.listenerStart?.();
      return mocks.listenerBindFails ? Promise.reject(new Error("EADDRINUSE")) : Promise.resolve();
    });
    public close = vi.fn();
    constructor(public deps: { interfaces: readonly string[]; onAlive: (notify: unknown, address: string) => void }) {
      mocks.listeners.push(this);
    }
  },
}));
vi.mock("./lib/discovered-store", async importOriginal => {
  // The pure matcher stays real: the tests prove the adapter's use of it, not a copy. A read answers with a COPY, as a
  // file does; a file that cannot be read answers empty and says so through the reader's callback.
  const actual = await importOriginal<typeof DiscoveredStoreModule>();
  const read =
    <T>(list: () => T[], broken: () => boolean) =>
    (_d: unknown, unreadable?: (problem: string) => void): T[] => {
      if (broken()) {
        unreadable?.("Unexpected end of JSON input");
        return [];
      }
      return structuredClone(list());
    };
  return {
    isExcluded: actual.isExcluded,
    readDiscovered: vi.fn(
      read(
        () => mocks.discoveredStore.file,
        () => mocks.discoveredStore.fileUnreadable,
      ),
    ),
    readIgnored: vi.fn(
      read(
        () => mocks.discoveredStore.ignored,
        () => false,
      ),
    ),
    writeIgnored: vi.fn((_d: unknown, ids: string[]) => {
      mocks.discoveredStore.ignored = [...ids];
      return true;
    }),
    readExcluded: vi.fn(
      read(
        () => mocks.discoveredStore.excluded,
        () => mocks.discoveredStore.excludedUnreadable,
      ),
    ),
    writeExcluded: vi.fn((_d: unknown, entries: typeof mocks.discoveredStore.excluded) => {
      mocks.discoveredStore.excluded = [...entries];
      return true;
    }),
  };
});
vi.mock("./lib/discovered-store-deps", () => ({
  discoveredStoreDeps: () => ({}),
  ignoredStoreDeps: () => ({}),
  excludedStoreDeps: () => ({}),
}));

/** A fake dgram + http pair, so the SSDP search and the description fetch are testable. */
const net = vi.hoisted(() => {
  interface FakeSocket {
    bindAddr: string | undefined;
    mcastIf: string[];
    sent: Array<{ msg: string; port: number; address: string }>;
    closed: number;
    handlers: Record<string, Array<(...a: unknown[]) => void>>;
    on: (ev: string, cb: (...a: unknown[]) => void) => FakeSocket;
    bind: (port: number, addr: string | undefined, cb?: () => void) => void;
    setMulticastInterface: (iface: string) => void;
    send: (msg: string, port: number, address: string) => void;
    close: () => void;
    emit: (ev: string, ...args: unknown[]) => void;
  }
  const sockets: FakeSocket[] = [];
  const fail = { bind: false, mcastIf: false, send: false, close: false };
  const interfaces: { value: Record<string, unknown[]> | null } = { value: null };
  const httpCalls: string[] = [];
  const http = {
    // A string arrives as one chunk; an array of buffers arrives chunk by chunk (A20).
    body: "<root/>" as string | Buffer[],
    error: null as Error | null,
    lastReq: null as { timeoutMs?: number; destroyed?: Error } | null,
  };
  const createSocket = (): FakeSocket => {
    const s: FakeSocket = {
      bindAddr: undefined,
      mcastIf: [],
      sent: [],
      closed: 0,
      handlers: {},
      on: (ev, cb) => {
        (s.handlers[ev] ??= []).push(cb);
        return s;
      },
      bind: (_port, addr, cb) => {
        s.bindAddr = addr;
        if (fail.bind) {
          s.emit("error", new Error("EADDRNOTAVAIL"));
          return;
        }
        cb?.();
      },
      setMulticastInterface: iface => {
        if (fail.mcastIf) {
          throw new Error("EINVAL");
        }
        s.mcastIf.push(iface);
      },
      send: (msg, port, address) => {
        if (fail.send) {
          throw new Error("ENETUNREACH");
        }
        s.sent.push({ msg, port, address });
      },
      close: () => {
        if (fail.close) {
          throw new Error("ERR_SOCKET_DGRAM_NOT_RUNNING");
        }
        s.closed++;
      },
      emit: (ev, ...args) => (s.handlers[ev] ?? []).forEach(h => h(...args)),
    };
    sockets.push(s);
    return s;
  };
  return { sockets, fail, interfaces, createSocket, http, httpCalls };
});
vi.mock("node:dgram", () => ({ createSocket: () => net.createSocket() }));
/** Hostname rows resolve through here (A12) — a fixed table, nothing reaches a real DNS. */
const dnsTable = vi.hoisted(() => {
  const table: { names: Record<string, string> } = { names: {} };
  return table;
});
vi.mock("node:dns/promises", () => ({
  lookup: (name: string) =>
    name in dnsTable.names
      ? Promise.resolve({ address: dnsTable.names[name], family: 4 })
      : Promise.reject(new Error("ENOTFOUND")),
}));
vi.mock("node:os", async importOriginal => {
  const actual = await importOriginal<typeof OsModule>();
  const networkInterfaces = (): unknown => net.interfaces.value ?? actual.networkInterfaces();
  return { ...actual, default: { ...actual, networkInterfaces }, networkInterfaces };
});
vi.mock("node:http", () => ({
  // http.get(url, options, cb) — the options carry the source address where one is picked.
  get: (url: string, _options: unknown, cb: (res: unknown) => void) => {
    net.httpCalls.push(url);
    const handlers: Record<string, Array<(...a: unknown[]) => void>> = {};
    const req = {
      on: (ev: string, h: (...a: unknown[]) => void) => {
        (handlers[ev] ??= []).push(h);
        return req;
      },
      setTimeout: (ms: number, onTimeout: () => void) => {
        net.http.lastReq = { timeoutMs: ms };
        if (net.http.error?.message === "timeout") {
          onTimeout();
        }
      },
      destroy: (e: Error) => {
        net.http.lastReq = { ...(net.http.lastReq ?? {}), destroyed: e };
        (handlers.error ?? []).forEach(h => h(e));
      },
    };
    queueMicrotask(() => {
      if (net.http.error && net.http.error.message !== "timeout") {
        (handlers.error ?? []).forEach(h => h(net.http.error));
        return;
      }
      if (net.http.error?.message === "timeout") {
        return;
      }
      const resHandlers: Record<string, Array<(...a: unknown[]) => void>> = {};
      cb({
        on: (ev: string, h: (...a: unknown[]) => void) => {
          (resHandlers[ev] ??= []).push(h);
          if (ev === "end") {
            for (const chunk of Array.isArray(net.http.body) ? net.http.body : [net.http.body]) {
              (resHandlers.data ?? []).forEach(d => d(chunk));
            }
            h();
          }
        },
        // A destroyed response stream reports through its own error handler, like node's.
        destroy: (e: Error) => (resHandlers.error ?? []).forEach(h => h(e)),
      });
    });
    return req;
  },
}));
vi.mock("./lib/yxc/push-receiver", () => ({
  YxcPushReceiver: class {
    public start = vi.fn();
    public close = vi.fn();
    public registered: string[] = [];
    public register = vi.fn((ip: string) => {
      this.registered.push(ip);
      return () => undefined;
    });
    constructor(_deps: unknown) {
      mocks.pushReceivers.push(this);
    }
  },
}));

import * as mainModule from "./main";
import { DISCOVERY_SCHEMA } from "./lib/lifecycle/discovery-schema";
import { DEVICE_TYPE_ICONS, iconForModel } from "./lib/device-type";
import { MAX_HTTP_BODY_BYTES } from "./lib/util";
import { deviceRows, isDottedQuad, LABEL_RANK } from "./lib/pure-helpers";
import { PushLiveness } from "./lib/yxc/push-liveness";
import { identityOfDeviceObject, PROFILE_KEY } from "./lib/lifecycle/capability-profile";
import { mergedWith } from "./lib/known-objects";
import { sameDevice } from "./lib/device-identity";
import { YamahaDeviceManagement } from "./device-management";

/**
 * What a read stub answers with: a COPY of the stored value, never the stored object itself.
 *
 * With a shared reference, a change the adapter makes on what it just read would already sit in
 * the store — and no assertion could then tell a missing write from a done one (fleet rule
 * `read-stub-copy`, measured on hassemu 2026-09-17). Absent stays `null`, as the real API answers.
 *
 * @param value the stored value, if any
 * @returns a detached copy, or null
 */
function copyOf<T>(value: T | undefined): T | null {
  return value === undefined || value === null ? null : structuredClone(value);
}

import { isExcluded, readDiscovered } from "./lib/discovered-store";
import { deviceListsOf, storedFound, type DeviceLists } from "./lib/device-list";
import type { ConnectionHandle } from "./lib/controller";
import type { DeviceRecord } from "./lib/types";

const { Yamaha } = mainModule as unknown as { Yamaha: new () => ioBroker.Adapter };

/** A live connection handle the fake attempt hands back. */
interface FakeHandle extends ConnectionHandle {
  drop(reason?: Error): void;
  changes: Array<{ id: string; ack: boolean; value: unknown }>;
  closed: number;
  /** Whether the device still answers at this connection's address. */
  there: boolean;
  answers(): Promise<boolean>;
}
function fakeHandle(): FakeHandle {
  let onDrop: (reason?: Error) => void = () => undefined;
  const h: FakeHandle = {
    changes: [],
    closed: 0,
    there: true,
    answers: vi.fn(() => Promise.resolve(h.there)),
    onDrop: cb => {
      onDrop = cb;
    },
    handleStateChange: (id, ack, value) => h.changes.push({ id, ack, value }),
    close: () => {
      h.closed++;
    },
    drop: reason => onDrop(reason),
  };
  return h;
}

/**
 * Typed access to the private members the orchestration tests drive.
 *
 * @param adapter Adapter instance under test
 */
function internalOf(adapter: ioBroker.Adapter): {
  onReady(): Promise<void>;
  onUnload(cb: () => void): void;
  onStateChange(id: string, state: unknown): void;
  reportConnection(deviceId: string, connected: boolean): void;
  removeDevice(deviceId: string): Promise<boolean>;
  startDevice(device: unknown, pushReceiver: unknown): Promise<void>;
  persistDeviceNative(deviceId: string, native: Record<string, unknown>): void;
  setVolumePercent(deviceId: string, on: boolean): Promise<void>;
  pendingDevicePatches: Map<string, { timer?: unknown; native: Record<string, unknown> }>;
  profiles: Map<string, { identity: () => { serial?: string; mac?: string } | undefined }>;
  rememberedModelOf: (deviceId: string) => string | undefined;
  discoverAdditionalDevices(pushReceiver: unknown): Promise<void>;
  pushReceiver: unknown;
  knownDeviceIps: Set<string>;
  supervisorById: Map<string, unknown>;
  notifyProbed: Map<string, number>;
  setTransports(deviceId: string, names: string[]): void;
  onSsdpAlive(notify: { nts: "alive"; location?: string }, address: string): void;
  rediscoverNow(lifted: readonly string[]): void;
  updateEnteredAddress(deviceId: string, ip: string): Promise<void>;
  deviceListChanged(admitted?: readonly string[]): Promise<void>;
  writtenObjects: Map<string, Map<string, string>>;
  forgetWritten(id: string): void;
  removed: Set<string>;
  deviceRecords: Map<string, { id: string; ip: string; source?: string; identity?: { serial?: string; mac?: string } }>;
  xmlPollIntervalMs(): number;
  objects: Map<string, Record<string, unknown>>;
  states: Map<string, { val: unknown; ack: boolean }>;
  writes: string[];
  foreignObjects: Map<string, Record<string, unknown>>;
  config: Record<string, unknown>;
  subscribed: string[];
  scheduleDatapointBalance(): void;
  subscribeFails: Error | undefined;
  setStateFail: Error | null;
  extendObjectFail: Error | null;
  getDevicesAsync: ReturnType<typeof vi.fn>;
  log: Record<"debug" | "info" | "warn" | "error", ReturnType<typeof vi.fn>>;
  setTimeout: ReturnType<typeof vi.fn>;
  clearTimeout: ReturnType<typeof vi.fn>;
  setInterval: ReturnType<typeof vi.fn>;
  clearInterval: ReturnType<typeof vi.fn>;
  restart: ReturnType<typeof vi.fn>;
} {
  return adapter as never;
}

/** Options passed to the fake attempt for one call. */
interface AttemptCall {
  device: { id: string; ip: string };
  deps: Record<string, (...a: never[]) => unknown> & { xmlPollIntervalMs: number; knownDeviceIps: Set<string> };
}

interface Ctx {
  i: ReturnType<typeof internalOf>;
  calls: AttemptCall[];
  handles: FakeHandle[];
}

/**
 * Seed devices the user entered, as the takeover of the old device table leaves them (3.5.0): each row in its own device
 * object, `native.entered` carrying the id as its name — the 0.5.4 receiver its address. Merged into an object the
 * test laid down before.
 *
 * @param i the adapter
 * @param rows the device table's rows
 */
function seedEntered(i: ReturnType<typeof internalOf>, rows: unknown): void {
  for (const row of deviceRows(rows)) {
    const name = row.name !== undefined && isDottedQuad(row.name) ? row.name : row.id;
    const prev = i.objects.get(row.id);
    i.objects.set(row.id, {
      type: "device",
      common: { name: row.id },
      ...prev,
      native: { ...(prev?.native ?? {}), entered: { name, ip: row.ip } },
    });
  }
}

/**
 * Seed devices the search found, in their device objects (`native.found`). Merged into an object the test laid down
 * before.
 *
 * @param i the adapter
 * @param records the found devices
 */
function seedFound(i: ReturnType<typeof internalOf>, records: readonly DeviceRecord[]): void {
  for (const record of records) {
    const prev = i.objects.get(record.id);
    i.objects.set(record.id, {
      type: "device",
      common: { name: record.id },
      ...prev,
      native: { ...(prev?.native ?? {}), found: storedFound(record) },
    });
  }
}

/**
 * The device list as the adapter's device objects carry it.
 *
 * @param i the adapter
 * @returns the entered and the found devices
 */
function listsOf(i: ReturnType<typeof internalOf>): DeviceLists {
  return deviceListsOf(
    [...i.objects].map(([id, obj]) => ({ ...obj, _id: `yamaha.0.${id}` })),
    "yamaha.0",
  );
}

/**
 * The found devices the adapter's device objects carry.
 *
 * @param i the adapter
 * @returns the found devices
 */
function foundOf(i: ReturnType<typeof internalOf>): DeviceRecord[] {
  return listsOf(i).found;
}

/**
 * Build an adapter with a fake per-device attempt — no device list of its own.
 *
 * @param opts which device ids fail to connect or never answer
 * @param opts.failIds Device ids whose fake attempt reports failure
 * @param opts.hangIds Device ids whose fake attempt never answers (stays pending)
 * @param opts.leftIps Addresses a device connected at once and left since — nobody answers there any more
 * @returns the context
 */
function build(opts: { failIds?: string[]; hangIds?: string[]; leftIps?: string[] } = {}): Ctx {
  const i = internalOf(new Yamaha());
  const calls: AttemptCall[] = [];
  const handles: FakeHandle[] = [];
  mocks.attemptDevice.mockImplementation((device: AttemptCall["device"], deps: AttemptCall["deps"]) => {
    calls.push({ device, deps });
    if (opts.failIds?.includes(device.id)) {
      return Promise.resolve(null);
    }
    if (opts.hangIds?.includes(device.id)) {
      return new Promise<null>(() => undefined); // an attempt that never answers
    }
    const h = fakeHandle();
    h.there = !opts.leftIps?.includes(device.ip);
    handles.push(h);
    return Promise.resolve(h);
  });
  return { i, calls, handles };
}

/**
 * Build an adapter with a config, its device list and a fake per-device attempt.
 *
 * Since 3.5.0 the device list lives in the device objects: `entered` are the devices typed by hand, written as the rows
 * of the old device table (`{ name, ip }`, an `id` where the row carries one); with them the found devices of
 * `mocks.found`. Both stand in their device objects at once and again at the first start — merged into an object the
 * test laid down in between.
 *
 * @param config native config fields for this run, and `entered` (default: one receiver "Living room")
 * @param opts   which device ids fail to connect or never answer
 * @param opts.failIds Device ids whose fake attempt reports failure
 * @param opts.hangIds Device ids whose fake attempt never answers (stays pending)
 * @param opts.leftIps Addresses a device connected at once and left since — nobody answers there any more
 * @returns the context
 */
function setup(
  config: Record<string, unknown> = {},
  opts: { failIds?: string[]; hangIds?: string[]; leftIps?: string[] } = {},
): Ctx {
  const { entered = [{ name: "Living room", ip: "192.168.1.10" }], ...native } = config;
  const ctx = build(opts);
  ctx.i.config = native;
  const seed = (): void => {
    seedEntered(ctx.i, entered);
    seedFound(ctx.i, mocks.found);
  };
  seed();
  const start = ctx.i.onReady.bind(ctx.i);
  let started = false;
  ctx.i.onReady = () => {
    if (!started) {
      started = true;
      seed();
    }
    return start();
  };
  return ctx;
}

/** Let the supervisor's async attempt chain settle. */
const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 5));

/** One device's entry of the profile file, as the tests read it. */
type ProfileEntry = { schema: number; memory: Record<string, unknown> };

/**
 * The profile file of the test's instance data directory, parsed.
 *
 * @returns every device's profile by device id, or undefined while there is no file
 */
const profileFileOf = (): Record<string, ProfileEntry> | undefined => {
  const path = join(dataDirs.dir, "profiles.json");
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, ProfileEntry>) : undefined;
};

/**
 * End every device object's coalescing window now: name, icon and caches go out as one write per
 * window (`DEVICE_PATCH_WINDOW_MS`), whose timer the mocked adapter never fires by itself.
 *
 * @param ctx the test context
 * @returns once the writes settled
 */
const flushPatches = async (ctx: Ctx): Promise<void> => {
  // A name decision reads the device object first — let it arrive before its window is ended.
  await flush();
  for (const call of ctx.i.setTimeout.mock.calls.filter(c => c[1] === 4500)) {
    (call[0] as () => void)();
  }
  await flush();
};

/**
 * The start js-controller gives the instance after a write to its instance object (7.2.2: stopInstance,
 * then a new start): the same databases, and `config` read from the instance object — a key the write
 * nulled is gone.
 *
 * @param prev the start that wrote
 * @param opts which device ids fail to connect or never answer
 * @param opts.failIds Device ids whose fake attempt reports failure
 * @param opts.hangIds Device ids whose fake attempt never answers (stays pending)
 * @param opts.leftIps Addresses a device connected at once and left since — nobody answers there any more
 * @returns the next start, not yet run
 */
function nextStart(prev: Ctx, opts: { failIds?: string[]; hangIds?: string[]; leftIps?: string[] } = {}): Ctx {
  const native = (prev.i.foreignObjects.get("system.adapter.yamaha.0")?.native ?? {}) as Record<string, unknown>;
  const next = build(opts);
  next.i.config = Object.fromEntries(Object.entries(native).filter(([, v]) => v !== null && v !== undefined));
  for (const [id, obj] of prev.i.objects) {
    next.i.objects.set(id, obj);
  }
  for (const [id, state] of prev.i.states) {
    next.i.states.set(id, state);
  }
  for (const [id, obj] of prev.i.foreignObjects) {
    next.i.foreignObjects.set(id, obj);
  }
  return next;
}

beforeEach(() => {
  vi.clearAllMocks();
  dataDirs.dir = mkdtempSync(join(tmpdir(), "yamaha-main-"));
  mocks.found = [];
  mocks.discoveredStore.file = [];
  mocks.discoveredStore.ignored = [];
  mocks.discoveredStore.excluded = [];
  mocks.discoveredStore.fileUnreadable = false;
  mocks.discoveredStore.excludedUnreadable = false;
  mocks.pushReceivers.length = 0;
  mocks.listeners.length = 0;
  mocks.listenerBindFails = false;
  mocks.probeDescription.mockResolvedValue(undefined);
  mocks.discoverYamaha.mockResolvedValue([]);
  net.sockets.length = 0;
  net.httpCalls.length = 0;
  Object.keys(net.fail).forEach(k => ((net.fail as Record<string, boolean>)[k] = false));
  net.interfaces.value = null;
  net.http.body = "<root/>";
  net.http.error = null;
  net.http.lastReq = null;
});

afterEach(() => {
  rmSync(dataDirs.dir, { recursive: true, force: true });
});

describe("Yamaha onReady — configured devices", () => {
  it("creates each device's header objects and connects it", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();

    expect(ctx.i.objects.get("Living_room")?.type).toBe("device");
    // statusStates.onlineId is what paints the green/red dot on the device node.
    expect((ctx.i.objects.get("Living_room")?.common as { statusStates?: unknown }).statusStates).toEqual({
      onlineId: "yamaha.0.Living_room.info.connection",
    });
    for (const id of [
      "Living_room.info",
      "Living_room.info.connection",
      "Living_room.info.model",
      "Living_room.info.transports",
    ]) {
      expect(ctx.i.objects.has(id)).toBe(true);
    }
    // All three protocol flags exist even for a device that never connects, so the
    // manager card renders instead of showing nothing.
    for (const proto of ["ynca", "yxc", "xml"]) {
      expect(ctx.i.objects.has(`Living_room.info.transports.${proto}`)).toBe(true);
    }
    expect(ctx.calls).toHaveLength(1);
    expect(ctx.i.states.get("Living_room.info.connection")).toEqual({ val: true, ack: true });
    expect(ctx.i.states.get("info.connection")).toEqual({ val: true, ack: true });
    expect(ctx.i.subscribed).toEqual(["*"]);
  });

  it("survives a failing state subscription and still brings the devices up", async () => {
    // subscribeStates without a callback returns a promise, and its wildcard branch rejects for
    // anything but a plain closed database (js-controller-common-db `maybeCallbackWithError`).
    // Unawaited that is an unhandled rejection — and js-controller stops the instance for those.
    const ctx = setup();
    ctx.i.subscribeFails = new Error("objects db unreachable");
    await ctx.i.onReady();
    await flush();

    // Loud, not fatal: the device still connects and its tree still fills.
    const errors = ctx.i.log.error.mock.calls.map(call => String(call[0]));
    expect(errors.some(line => line.includes("could not subscribe to state changes"))).toBe(true);
    expect(ctx.i.states.get("Living_room.info.connection")).toEqual({ val: true, ack: true });
    expect(ctx.calls).toHaveLength(1);
  });

  it("spares no name anywhere — the adapter owns them", async () => {
    // The fleet rule since 2026-09-02: names belong to the adapter, `preserve` is the opposite
    // of owning one. This list is the guard against the option creeping back in on ANY write —
    // it must stay empty, and it is deliberately not scoped to the device object.
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const spared = (ctx.i as unknown as { extendObject: ReturnType<typeof vi.fn> }).extendObject.mock.calls
      .filter(c => (c[2] as { preserve?: { common?: string[] } } | undefined)?.preserve?.common)
      .map(c => String(c[0]));
    expect(spared).toEqual([]);
  });

  it("writes the display name it established last, not the bare id, on every start", async () => {
    // Without the record the header write falls back to the object id, so a receiver that is
    // OFF during a restart loses the name it reported for itself — and `nextDeviceLabel` reads
    // its own earlier label as a stranger's, so it never follows a device-side rename again.
    const ctx = setup();
    ctx.i.objects.set("Living_room", {
      type: "device",
      common: { name: "Kitchen speaker" },
      native: { label: "Kitchen speaker", labelRank: LABEL_RANK.deviceName },
    });
    await ctx.i.onReady();
    await flush();
    const common = ctx.i.objects.get("Living_room")?.common as Record<string, unknown>;
    expect(common.name).toBe("Kitchen speaker");
  });

  it("adopts the name of an instance upgraded from a version without the record", async () => {
    // The record is new in 2.11.0, so EVERY existing installation reaches this start with a
    // display name and no marker beside it. Without adopting it the first start after the update
    // would write the bare object id — and a receiver that is switched off would keep the id.
    const ctx = setup();
    ctx.i.objects.set("Living_room", { type: "device", common: { name: "Wohnzimmer" }, native: {} });
    await ctx.i.onReady();
    await flush();
    const stored = ctx.i.objects.get("Living_room") as Record<string, unknown>;
    expect((stored.common as Record<string, unknown>).name).toBe("Wohnzimmer");
    // Adopted at the user rank: the tree cannot tell a name the owner typed from one the device
    // reported, and replacing the owner's is the worse of the two mistakes.
    expect(stored.native).toMatchObject({ label: "Wohnzimmer", labelRank: LABEL_RANK.user });
  });

  it("leaves a name that is not a plain string completely alone", async () => {
    // A translation object in common.name was typed into the admin on purpose. The adapter only
    // ever writes plain strings, so it has nothing better to put there — and overwriting it with
    // the object id would destroy it.
    const ctx = setup();
    ctx.i.objects.set("Living_room", {
      type: "device",
      common: { name: { en: "Living room", de: "Wohnzimmer" } },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    const stored = ctx.i.objects.get("Living_room") as Record<string, unknown>;
    expect((stored.common as Record<string, unknown>).name).toEqual({ en: "Living room", de: "Wohnzimmer" });
    expect(stored.native).not.toHaveProperty("label");
  });

  it("seeds the id as the name for a device that never carried one", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const common = ctx.i.objects.get("Living_room")?.common as Record<string, unknown>;
    expect(common.name).toBe("Living_room");
  });

  it("follows a device that renamed itself, across a restart", async () => {
    // The in-memory record is empty at process start, so WITHOUT seeding it from the device
    // object the adapter's own earlier label reads as a stranger's ("the user named this
    // device — theirs wins") and a receiver renamed in the MusicCast app is never followed
    // again. This is the parcelapp finding in another shape: the guard against overwriting
    // blocked the user's OWN change.
    const ctx = setup();
    ctx.i.objects.set("Living_room", {
      type: "device",
      common: { name: "Kitchen speaker" },
      native: { label: "Kitchen speaker", labelRank: LABEL_RANK.deviceName },
    });
    await ctx.i.onReady();
    await flush();
    await (
      ctx.i as unknown as { updateDeviceLabel(id: string, name: string, rank: number): Promise<void> }
    ).updateDeviceLabel("Living_room", "Wohnzimmer", LABEL_RANK.deviceName);
    await flushPatches(ctx);

    const stored = ctx.i.objects.get("Living_room") as Record<string, unknown>;
    expect((stored.common as Record<string, unknown>).name).toBe("Wohnzimmer");
    // The marker moves with the name, in the same write — a name without it would read as a
    // stranger's again on the next start and the header write would put the bare id back.
    expect(stored.native).toMatchObject({ label: "Wohnzimmer", labelRank: LABEL_RANK.deviceName });
  });

  it("keeps the name a user typed in the edit dialog against a device's own report", async () => {
    // The dialog writes at the user rank, which no device report reaches — so a MusicCast zone
    // name arriving after the rename cannot take the name back.
    const ctx = setup();
    ctx.i.objects.set("Living_room", {
      type: "device",
      common: { name: "Cinema" },
      native: { label: "Cinema", labelRank: LABEL_RANK.user },
    });
    await ctx.i.onReady();
    await flush();
    await (
      ctx.i as unknown as { updateDeviceLabel(id: string, name: string, rank: number): Promise<void> }
    ).updateDeviceLabel("Living_room", "Main Room", LABEL_RANK.deviceName);
    const common = ctx.i.objects.get("Living_room")?.common as Record<string, unknown>;
    expect(common.name).toBe("Cinema");
  });

  // Review 2026-10-05, A9 (proof test REVIEW H): one failed read of the device object at start made the header write the
  // bare id over the user's name and flip the percent answer — and the model report then took the "placeholder".
  it("one failed database read at start changes neither the name nor the percent answer", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room", {
      type: "device",
      common: { name: "Wohnzimmer" },
      native: { label: "Wohnzimmer", labelRank: LABEL_RANK.user, volumeAsPercent: true },
    });
    const getObject = (ctx.i as unknown as { getObjectAsync: ReturnType<typeof vi.fn> }).getObjectAsync;
    const original = getObject.getMockImplementation() as (id: string) => Promise<unknown>;
    getObject.mockImplementationOnce((id: string) =>
      id === "Living_room" ? Promise.reject(new Error("objects db timeout")) : original(id),
    );
    await ctx.i.onReady();
    await flush();
    await flushPatches(ctx);
    const stored = ctx.i.objects.get("Living_room") as {
      common: Record<string, unknown>;
      native: Record<string, unknown>;
    };
    expect(stored.common.name).toBe("Wohnzimmer");
    expect(stored.native.volumeAsPercent).toBe(true);
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;
    setStateAck("Living_room.info.model", "RX-V6A");
    await flushPatches(ctx);
    const after = ctx.i.objects.get("Living_room") as {
      common: Record<string, unknown>;
      native: Record<string, unknown>;
    };
    expect(after.common.name).toBe("Wohnzimmer");
    expect(after.native.label).toBe("Wohnzimmer");
  });

  it("a device object that cannot be read at all is not written over — name, percent and profile stay", async () => {
    const ctx = setup();
    const stored = {
      type: "device",
      common: { name: "Wohnzimmer" },
      native: {
        entered: { name: "Living_room", ip: "192.168.1.10" },
        label: "Wohnzimmer",
        labelRank: LABEL_RANK.user,
        volumeAsPercent: true,
        [PROFILE_KEY]: JSON.stringify({ memory: { yxcIdentity: "RX-V6A|1.0" } }),
      },
    };
    ctx.i.objects.set("Living_room", structuredClone(stored));
    ctx.i.objects.set("Living_room.soundProgram", {
      type: "state",
      common: { name: "p", type: "string", role: "text", states: { Straight: "Straight", Jazz: "Jazz" } },
      native: {},
    });
    const internals = ctx.i as unknown as {
      getObjectAsync: ReturnType<typeof vi.fn>;
      getAdapterObjectsAsync: ReturnType<typeof vi.fn>;
    };
    // The start-up read of the tree fails (the id move and the snapshot), the cleanup's read succeeds — and the device
    // object itself cannot be read either.
    internals.getAdapterObjectsAsync
      .mockRejectedValueOnce(new Error("objects db timeout"))
      .mockRejectedValueOnce(new Error("objects db timeout"));
    internals.getObjectAsync.mockRejectedValue(new Error("objects db timeout"));
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls).toHaveLength(1); // the device still runs
    expect(ctx.i.log.warn).toHaveBeenCalledWith(
      expect.stringContaining("Living_room: its device object could not be read"),
    );
    // What the device was taught is not replaced by an empty profile …
    (
      ctx.i.profiles.get("Living_room") as unknown as { probeMemory: { set(k: string, v: string): void } }
    ).probeMemory.set("xmlIdentity", "RX-V6A|1.0");
    // … and the read-in it runs only because nothing was read shrinks nothing.
    const deps = ctx.calls[0].deps as unknown as {
      upsertObject(id: string, def: unknown, settle?: boolean): Promise<void>;
      settleTree(built: ReadonlySet<string>): Promise<void>;
    };
    await deps.upsertObject(
      "Living_room.soundProgram",
      { type: "state", common: { name: "p", type: "string", role: "text", states: { Straight: "Straight" } } },
      true,
    );
    await deps.settleTree(new Set());
    await flushPatches(ctx);
    expect(ctx.i.objects.get("Living_room")).toEqual(stored);
    expect(profileFileOf()).toBeUndefined();
    const program = ctx.i.objects.get("Living_room.soundProgram") as { common: { states: Record<string, string> } };
    expect(Object.keys(program.common.states).sort()).toEqual(["Jazz", "Straight"]);
  });

  it("the takeover skips a table row whose object id another row already took", async () => {
    const ctx = setup({ entered: [] });
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", {
      native: {
        devices: [
          { name: "Living room", ip: "192.168.1.10" },
          { name: "Living*room", ip: "192.168.1.11" },
        ],
      },
    });
    await ctx.i.onReady();
    await flush();
    // Two devices on one object tree would overwrite each other's values.
    expect(listsOf(ctx.i).entered).toEqual([{ id: "Living_room", name: "Living_room", ip: "192.168.1.10" }]);
    expect(ctx.i.log.warn).toHaveBeenCalledWith(expect.stringContaining("already used by another device"));
  });

  it("reports the adapter connected while ANY device is connected", async () => {
    const ctx = setup(
      {
        entered: [
          { name: "A", ip: "192.168.1.10" },
          { name: "B", ip: "192.168.1.11" },
        ],
      },
      { failIds: ["B"] },
    );
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.states.get("info.connection")).toEqual({ val: true, ack: true });

    ctx.i.reportConnection("A", false);
    // One receiver in standby must not make the whole instance look broken — and
    // the last one going away must.
    expect(ctx.i.states.get("info.connection")).toEqual({ val: false, ack: true });
  });

  it("clears the protocol flags when a device drops", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const onTransports = ctx.calls[0].deps.onTransports as (names: string[]) => void;
    onTransports(["ynca", "yxc"]);
    expect(ctx.i.states.get("Living_room.info.transports.ynca")).toEqual({ val: true, ack: true });
    expect(ctx.i.states.get("Living_room.info.transports.xml")).toEqual({ val: false, ack: true });

    ctx.handles[0].drop(new Error("socket closed"));
    await flush();
    // Stale "connected" badges on a card for a receiver that is gone are worse
    // than none — the user trusts them.
    expect(ctx.i.states.get("Living_room.info.transports.ynca")).toEqual({ val: false, ack: true });
  });

  it("reports a failing start-up instead of dying on an unhandled rejection", async () => {
    const ctx = setup();
    (ctx.i as unknown as { getAdapterObjectsAsync: ReturnType<typeof vi.fn> }).getAdapterObjectsAsync.mockRejectedValue(
      new Error("objects db down"),
    );
    await expect(ctx.i.onReady()).resolves.toBeUndefined();
    expect(ctx.i.log.error).toHaveBeenCalledWith("Start failed: objects db down");
    // Never an empty shell: the process ends with code 6, and what the start opened is closed first.
    expect((ctx.i as unknown as { terminate: ReturnType<typeof vi.fn> }).terminate).toHaveBeenCalledWith(
      "objects db down",
      6,
    );
  });

  it("ends the start with a notification on a search mode no setting offers, before it reads or searches anything", async () => {
    const ctx = setup({ discovery: "sometimes" });
    const i = ctx.i as unknown as Record<
      "getAdapterObjectsAsync" | "registerNotification" | "terminate",
      ReturnType<typeof vi.fn>
    >;
    await ctx.i.onReady();
    const text =
      'The network search is set to "sometimes", which is no search mode - choose one under "Search the network for devices" in the adapter settings';
    expect(ctx.i.log.error).toHaveBeenCalledWith(`Settings: ${text}`);
    expect(i.registerNotification).toHaveBeenCalledWith("yamaha", "userActionRequired", text);
    expect(i.terminate).toHaveBeenCalledWith(text, 11);
    expect(ctx.handles).toEqual([]);
    expect(ctx.i.states.get("info.devicesTotal")).toBeUndefined();
    // Before the first read of the start, so before any write or move as well.
    expect((ctx.i as unknown as { getStatesAsync: ReturnType<typeof vi.fn> }).getStatesAsync).not.toHaveBeenCalled();
    expect(ctx.i.getDevicesAsync).not.toHaveBeenCalled();
  });

  it("refreshes the header and instance objects, so an upgraded instance gets the new names too", async () => {
    // js-controller leaves an existing instanceObject's common alone on an upgrade, and the
    // device header used to be created once and never touched again — measured live after the
    // name translation: nine datapoints still carried the old plain-string name.
    const ctx = setup();
    ctx.i.objects.set("info.devicesTotal", { type: "state", common: { name: "Devices total" }, native: {} });
    ctx.i.objects.set("Living_room.info.connection", { type: "state", common: { name: "Connected" }, native: {} });
    await ctx.i.onReady();
    await flush();
    const nameOf = (id: string): unknown => (ctx.i.objects.get(id)?.common as { name?: unknown }).name;
    expect((nameOf("info.devicesTotal") as { en?: string }).en).toBe("Devices total");
    expect((nameOf("info.devicesTotal") as { de?: string }).de).toBe("Geräte gesamt");
    expect((nameOf("Living_room.info.connection") as { de?: string }).de).toBe("Verbunden");
  });

  it("refreshes only the name of a stored model datapoint, and creates a missing one with its info role", async () => {
    // Y-01: an object changes its form only when the read-in completes — the header runs on every start, also with
    // the receiver in standby (inventory suite "upgrade with the receivers switched off", 2026-10-30).
    const ctx = setup();
    ctx.i.objects.set("Living_room.info.model", {
      type: "state",
      common: { name: "Model", type: "string", role: "text", read: true, write: false },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    const model = ctx.i.objects.get("Living_room.info.model")?.common as { name?: unknown; role?: unknown };
    expect(model.role).toBe("text");
    expect((model.name as { de?: string }).de).toBe("Modell");
    const fresh = setup();
    await fresh.i.onReady();
    await flush();
    expect((fresh.i.objects.get("Living_room.info.model")?.common as { role?: unknown }).role).toBe("info.model");
  });

  it("gives every object a name in all eleven languages, never a plain string", async () => {
    // ioBroker resolves a translation object into the reader's language itself; a plain string
    // would freeze the tree in one language (core-team line, nut2 #15).
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const name = (ctx.i.objects.get("Living_room.info.model")?.common as { name?: unknown }).name as Record<
      string,
      string
    >;
    expect(typeof name).toBe("object");
    expect(name.en).toBe("Model");
    expect(name.de).toBe("Modell");
    expect(Object.keys(name)).toHaveLength(11);
    // A name with a placeholder is filled in EVERY language, not just English.
    const flag = (ctx.i.objects.get("Living_room.info.transports.ynca")?.common as { name?: unknown }).name as Record<
      string,
      string
    >;
    expect(flag.en).toBe("YNCA connected");
    expect(flag.de).toBe("YNCA verbunden");
  });
});

describe("Yamaha auto-discovery", () => {
  it("scans when nothing is entered and remembers what it found in the device object", async () => {
    mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.20", name: "RX-V685" }]);
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls.map(c => c.device.ip)).toEqual(["192.168.1.20"]);
    // Persisting the find is the standby protection: a receiver that is off during
    // the next start would otherwise disappear from the tree.
    expect(foundOf(ctx.i)).toEqual([expect.objectContaining({ ip: "192.168.1.20" })]);
    // The settings stay as they are — a write there restarts the instance.
    expect(ctx.i.foreignObjects.has("system.adapter.yamaha.0")).toBe(false);
  });

  it("moves a remembered device that now answers at another address instead of losing it", async () => {
    // DHCP moved the receiver. Keyed by address the merge dropped the find as an id clash and
    // the device stayed offline for good — the id, not the address, is the device.
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.99", name: "RX-V685" }]);
    const ctx = setup({ entered: [] }, { leftIps: ["192.168.1.20"] });
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls.map(c => c.device.ip)).toEqual(["192.168.1.20", "192.168.1.99"]);
    expect(ctx.i.log.info).toHaveBeenCalledWith(expect.stringContaining("address changed"));
    // The tree stays where it is — same id, same history, same bindings.
    expect(ctx.calls.map(c => c.device.id)).toEqual(["RX-V685", "RX-V685"]);
    // And the old address stops being offered as a multiroom link target.
    expect([...ctx.calls[1].deps.knownDeviceIps]).toEqual(["192.168.1.99"]);
  });

  it("leaves a rediscovered device alone while its address is unchanged", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.20", name: "RX-V685" }]);
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls).toHaveLength(1);
  });

  it("does not set up a device the user deleted from the card list", async () => {
    mocks.discoveredStore.ignored = ["RX-V685"];
    mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.20", name: "RX-V685" }]);
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls).toHaveLength(0);
    // The exclusion also keeps it out of the remembered list, so nothing resurrects it later.
    expect(foundOf(ctx.i)).toEqual([]);
  });

  it("a remembered device that is on the exclusion list is not started at all", async () => {
    // The delete action records the exclusion, then deletes the device object — a delete that
    // failed there leaves a device recorded as excluded with its found entry, and the start
    // path used to run it from there — tree rebuilt, the delete undone by a restart.
    mocks.found = [
      { id: "RX-V685", ip: "192.168.1.20" },
      { id: "WX-021", ip: "192.168.1.21" },
    ];
    mocks.discoveredStore.excluded = [{ id: "RX-V685", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls.map(c => c.device.id)).toEqual(["WX-021"]);
    expect(ctx.i.objects.has("RX-V685")).toBe(false);
    // And the list is brought back in step.
    expect(foundOf(ctx.i)).toEqual([{ id: "WX-021", ip: "192.168.1.21" }]);
  });

  it("skips a found device that matches an exclusion entry by address", async () => {
    // The manual branch of the delete knows no identity yet — the address it was deleted at
    // is what keeps the receiver out when the search finds it under its own name.
    mocks.discoveredStore.excluded = [{ id: "Kitchen", ip: "192.168.1.20" }];
    mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.20", name: "Yamaha RX-V6a" }]);
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls).toHaveLength(0);
    expect(foundOf(ctx.i)).toEqual([]);
  });

  it("a search that was already running when the card was deleted does not bring the device back", async () => {
    // The id a search gives this find (3.0.0): the delete takes the found entry with the device object, so the late find
    // is matched by its id alone.
    mocks.found = [{ id: "rx-v685", ip: "192.168.1.20" }];
    let release: (found: Array<{ ip: string; name: string }>) => void = () => undefined;
    // The background search starts right behind the remembered device and hangs in its
    // collect window while the user clicks delete.
    mocks.discoverYamaha.mockReturnValueOnce(
      new Promise<Array<{ ip: string; name: string }>>(resolve => {
        release = resolve;
      }),
    );
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    await ctx.i.removeDevice("rx-v685");
    release([{ ip: "192.168.1.20", name: "RX-V685" }]);
    await flush();
    // Neither remembered again nor started again: the initial start is the only attempt.
    expect(foundOf(ctx.i)).toEqual([]);
    expect(ctx.calls.filter(c => c.device.id === "rx-v685")).toHaveLength(1);
  });

  it("writes the identity a transport learned to the device object and the discovery store", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    // The transports write their answers into the profile; the adapter reads the identity from
    // there whenever a device reports connected.
    ctx.i.profiles.get("RX-V685")!.identity = () => ({ serial: "0E897553" });
    ctx.i.reportConnection("RX-V685", true);
    await flush();
    // Both fields, the unknown one null: the database merges key by key (review 2026-10-05, A30).
    expect(ctx.i.pendingDevicePatches.get("RX-V685")?.native).toEqual({
      identity: { serial: "0E897553", mac: null },
    });
    expect(foundOf(ctx.i)).toEqual([{ id: "RX-V685", ip: "192.168.1.20", identity: { serial: "0E897553" } }]);
    expect(ctx.i.deviceRecords.get("RX-V685")?.identity).toEqual({ serial: "0E897553" });
  });

  it("a device the BACKGROUND search found carries the discovered stamp — its identity reaches the store", async () => {
    // Without the stamp the record looks like a table row to everything that reads `source`:
    // its identity would not be written into the discovery file, and the next search would
    // read it against the running set as if the user had typed it.
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.30", name: "WX-030" }]);
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.deviceRecords.get("wx-030")?.source).toBe("discovered");
    ctx.i.profiles.get("wx-030")!.identity = () => ({ serial: "0E897553" });
    ctx.i.reportConnection("wx-030", true);
    await flush();
    expect(foundOf(ctx.i)).toContainEqual({
      id: "wx-030",
      ip: "192.168.1.30",
      identity: { serial: "0E897553" },
    });
  });

  it("an identity the store already carries is written to the device object at start, and a stored one is read back", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20", identity: { mac: "00A0DED4F504" } }];
    const ctx = setup({ entered: [] });
    ctx.i.objects.set("RX-V685", { type: "device", common: {}, native: { identity: { serial: "0E897553" } } });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.deviceRecords.get("RX-V685")?.identity).toEqual({ serial: "0E897553", mac: "00A0DED4F504" });
  });

  // Review 2026-10-05, A11 (proof test REVIEW C): the identity the search read was copied into the record and then
  // "learned" — nothing new, so it never reached the device object, and a delete excluded the device by its address
  // only: the next receiver that DHCP gave that address stayed out of every search for good.
  it("the identity the search read reaches the device object, and a delete excludes by it — not by the address", async () => {
    const identity = { serial: "0A1B2B3C", mac: "00A0DE0A1B2C" };
    mocks.found = [{ id: "rx-v6a-2b3c", ip: "192.168.1.20", identity }];
    const ctx = setup({ entered: [], discovery: "always" });
    // Own-namespace objects through the foreign read, as js-controller answers it.
    (ctx.i as unknown as { getForeignObjectAsync: unknown }).getForeignObjectAsync = vi.fn((id: string) => {
      const object = id.startsWith("yamaha.0.") ? ctx.i.objects.get(id.slice(9)) : ctx.i.foreignObjects.get(id);
      return Promise.resolve(object ? structuredClone(object) : null);
    });
    await ctx.i.onReady();
    await flush();
    await flushPatches(ctx);
    expect((ctx.i.objects.get("rx-v6a-2b3c")?.native as Record<string, unknown>).identity).toEqual(identity);
    const dm = new YamahaDeviceManagement(ctx.i as never) as unknown as { deleteDevice(id: string): Promise<unknown> };
    await dm.deleteDevice("rx-v6a-2b3c");
    expect(mocks.discoveredStore.excluded).toEqual([{ id: "rx-v6a-2b3c", ip: "192.168.1.20", identity }]);
    const stranger = { id: "wx-030-9999", ip: "192.168.1.20", identity: { serial: "0FFF9999" } };
    expect(isExcluded([], mocks.discoveredStore.excluded, stranger)).toBe(false);
  });

  // Review 2026-10-05, A30 (proof test REVIEW D): a replaced identity, merged into the stored one key by key, kept the
  // old device's MAC next to the new serial — and the old receiver, found by that MAC, counted as this device's twin.
  it("an identity that replaces another is stored as it is — no hybrid with the old device's MAC", async () => {
    const ctx = setup();
    // The objects database merges a patch key by key (js-controller 7.2.2: extend(true, oldObj, obj)).
    (ctx.i as unknown as { extendObject: unknown }).extendObject = vi.fn((id: string, obj: Record<string, unknown>) => {
      const key = id.replace("yamaha.0.", "");
      ctx.i.objects.set(key, mergedWith(ctx.i.objects.get(key) ?? {}, obj) as Record<string, unknown>);
      return Promise.resolve();
    });
    ctx.i.objects.set("Living_room", {
      type: "device",
      common: { name: "Living_room" },
      native: { identity: { serial: "0A0A0A0A", mac: "00A0DE000001" } },
    });
    await ctx.i.onReady();
    await flush();
    await flushPatches(ctx);
    // A replacement receiver at the typed address reports a contradicting serial (XML: serial only).
    (ctx.i as unknown as { learnIdentity(id: string, identity: unknown): void }).learnIdentity("Living_room", {
      serial: "0B0B0B0B",
    });
    expect(ctx.i.deviceRecords.get("Living_room")?.identity).toEqual({ serial: "0B0B0B0B" });
    await flushPatches(ctx);
    const reread = identityOfDeviceObject(ctx.i.objects.get("Living_room")?.native as Record<string, unknown>);
    expect(reread).toEqual({ serial: "0B0B0B0B" });
    expect(sameDevice(reread, { mac: "00A0DE000001", serial: "0A0A0A0A" })).toBe(false);
  });

  describe("a find and the table rows", () => {
    const v6a = { serial: "0A1B2C3D", mac: "00A0DE0A1B2C" };
    /**
     * The entered devices as their device objects carry them.
     *
     * @param ctx the adapter under test
     * @returns name and address of each entry
     */
    const table = (ctx: Ctx): Array<{ name?: string; ip: string }> =>
      listsOf(ctx.i).entered.map(({ name, ip }) => ({ name, ip }));

    it("moves a migrated row to the address the search proves and updates its entry", async () => {
      // The row the 0.5.4 upgrade wrote (name = address); its identity was learned in an earlier
      // run and sits at the device object. The receiver now answers at .20.
      const ctx = setup({ entered: [{ name: "192.168.1.10", ip: "192.168.1.10" }], discovery: "always" });
      ctx.i.objects.set("192_168_1_10", { type: "device", common: {}, native: { identity: v6a } });
      mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.20", name: "Yamaha RX-V6a", identity: v6a }]);
      await ctx.i.onReady();
      await flush();
      expect(ctx.calls.at(-1)?.device).toMatchObject({ id: "192_168_1_10", ip: "192.168.1.20" });
      expect(ctx.i.knownDeviceIps.has("192.168.1.10")).toBe(false);
      expect(table(ctx)).toEqual([{ name: "192.168.1.10", ip: "192.168.1.20" }]);
      // Not a second card: the find was the row itself.
      expect(foundOf(ctx.i)).toEqual([]);
    });

    // A mixed identity (or two devices of one model) let two finds claim one migrated row: moved to
    // either, the table was rewritten and the instance restarted on every start (A17).
    it("two finds that both claim one migrated row move nothing", async () => {
      const ctx = setup({ entered: [{ name: "192.168.1.10", ip: "192.168.1.10" }], discovery: "always" });
      const mixed = { serial: "0A0A0A0A", mac: "00A0DED15025" };
      ctx.i.objects.set("192_168_1_10", { type: "device", common: {}, native: { identity: mixed } });
      mocks.discoverYamaha.mockResolvedValue([
        { ip: "192.168.1.20", name: "One", identity: { serial: "0A0A0A0A" } },
        { ip: "192.168.1.21", name: "Two", identity: { mac: "00A0DED15025" } },
      ]);
      await ctx.i.onReady();
      await flush();
      expect(ctx.calls.every(c => c.device.ip === "192.168.1.10")).toBe(true);
      expect(table(ctx)).toEqual([{ name: "192.168.1.10", ip: "192.168.1.10" }]);
    });

    // A row that kept a hostname (0.5.x took `config.ip` over as it was) was compared with the
    // numeric source address of every find: started a second time with Always, warned about as
    // "elsewhere" otherwise (audit 2026-09-24, A12).
    it("a hostname row learns its identity from a find at its resolved address and is not started twice", async () => {
      dnsTable.names = { "yamaha.fritz.box": "192.168.1.20" };
      const ctx = setup({ entered: [{ name: "Living", ip: "yamaha.fritz.box" }], discovery: "always" });
      mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.20", name: "Yamaha RX-V6a", identity: v6a }]);
      await ctx.i.onReady();
      await flush();
      dnsTable.names = {};
      expect(ctx.calls.map(c => c.device.id)).toEqual(["Living"]);
      expect(ctx.i.deviceRecords.get("Living")?.identity).toEqual(v6a);
      expect(foundOf(ctx.i)).toEqual([]);
      expect(ctx.i.log.warn).not.toHaveBeenCalledWith(expect.stringContaining("the device table says"));
    });

    // The resolved address stands in the known-address set next to the hostname; a delete that
    // left it there would treat the next device at that address as already running (audit
    // 2026-09-24, A12).
    it("deleting a hostname row also forgets the address it resolved to", async () => {
      dnsTable.names = { "yamaha.fritz.box": "192.168.1.20" };
      const ctx = setup({ entered: [{ name: "Living", ip: "yamaha.fritz.box" }] });
      await ctx.i.onReady();
      await flush();
      dnsTable.names = {};
      expect(ctx.i.knownDeviceIps.has("192.168.1.20")).toBe(true);
      await ctx.i.removeDevice("Living");
      await flush();
      expect(ctx.i.knownDeviceIps.has("192.168.1.20")).toBe(false);
      expect(ctx.i.knownDeviceIps.has("yamaha.fritz.box")).toBe(false);
    });

    it("a manual row is warned about, once, and stays where it was typed", async () => {
      const ctx = setup({ entered: [{ name: "Living", ip: "192.168.1.10" }], discovery: "always" });
      ctx.i.objects.set("Living", { type: "device", common: {}, native: { identity: v6a } });
      mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.20", name: "Yamaha RX-V6a", identity: v6a }]);
      await ctx.i.onReady();
      await flush();
      await ctx.i.discoverAdditionalDevices(ctx.i.pushReceiver);
      await flush();
      const warns = ctx.i.log.warn.mock.calls.filter(c => String(c[0]).includes("stays at the typed address"));
      expect(warns).toHaveLength(1);
      expect(String(warns[0][0])).toContain("192.168.1.20");
      expect(foundOf(ctx.i)).toEqual([]);
      expect(ctx.calls.every(c => c.device.ip === "192.168.1.10")).toBe(true);
      expect(table(ctx)).toEqual([{ name: "Living", ip: "192.168.1.10" }]);
    });

    it("a find at a manual row's own address teaches that row its identity", async () => {
      const ctx = setup({ entered: [{ name: "Living", ip: "192.168.1.10" }], discovery: "always" });
      mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.10", name: "Yamaha RX-V6a", identity: v6a }]);
      await ctx.i.onReady();
      await flush();
      expect(ctx.i.deviceRecords.get("Living")?.identity).toEqual(v6a);
      expect(foundOf(ctx.i)).toEqual([]);
    });

    it("an offline migrated row without identity adopts the only find of its model, at the new address", async () => {
      // The device moved BEFORE this version ever learned its serial (e.g. during the update):
      // the row is offline, the find is a stranger by id — the remembered model is the proof.
      const ctx = setup(
        { entered: [{ name: "192.168.1.10", ip: "192.168.1.10" }], discovery: "always" },
        { failIds: ["192_168_1_10"] },
      );
      ctx.i.rememberedModelOf = () => "RX-V6A";
      mocks.discoverYamaha.mockResolvedValue([
        { ip: "192.168.1.20", name: "Yamaha RX-V6a", model: "RX-V6A", identity: v6a },
      ]);
      await ctx.i.onReady();
      await flush();
      expect(ctx.calls.at(-1)?.device).toMatchObject({ id: "192_168_1_10", ip: "192.168.1.20", identity: v6a });
      expect(foundOf(ctx.i)).toEqual([]); // no second card
      expect(table(ctx)).toEqual([{ name: "192.168.1.10", ip: "192.168.1.20" }]);
    });

    it("two offline migrated rows of the same model are no proof — the find becomes a new device", async () => {
      const ctx = setup(
        {
          entered: [
            { name: "192.168.1.10", ip: "192.168.1.10" },
            { name: "192.168.1.11", ip: "192.168.1.11" },
          ],
          discovery: "always",
        },
        { failIds: ["192_168_1_10", "192_168_1_11"] },
      );
      ctx.i.rememberedModelOf = () => "RX-V6A";
      mocks.discoverYamaha.mockResolvedValue([
        { ip: "192.168.1.20", name: "Yamaha RX-V6a", model: "RX-V6A", identity: v6a },
      ]);
      await ctx.i.onReady();
      await flush();
      expect(foundOf(ctx.i)).toEqual([{ id: "rx-v6a-2c3d", ip: "192.168.1.20", identity: v6a, model: "RX-V6A" }]);
    });

    it("a migrated row still on its first attempt is not offline — it does not adopt a stranger of its model", async () => {
      // Offline is proven by a failed attempt, not assumed from "not connected yet": a slow row
      // must not swallow a second receiver of the same model that the search sees first.
      const ctx = setup(
        { entered: [{ name: "192.168.1.10", ip: "192.168.1.10" }], discovery: "always" },
        { hangIds: ["192_168_1_10"] },
      );
      ctx.i.rememberedModelOf = () => "RX-V6A";
      mocks.discoverYamaha.mockResolvedValue([
        { ip: "192.168.1.20", name: "Yamaha RX-V6a", model: "RX-V6A", identity: v6a },
      ]);
      await ctx.i.onReady();
      await flush();
      // The search waits for the attempt, 30 seconds at most — one that runs longer is talking to its device.
      expect(foundOf(ctx.i)).toEqual([]);
      ctx.i.setTimeout.mock.calls.find(c => c[1] === 30000)![0]();
      await flush();
      expect(foundOf(ctx.i)).toEqual([{ id: "rx-v6a-2c3d", ip: "192.168.1.20", identity: v6a, model: "RX-V6A" }]);
      expect(ctx.calls.filter(c => c.device.id === "192_168_1_10").every(c => c.device.ip === "192.168.1.10")).toBe(
        true,
      );
    });

    it("a migrated row that is online and without identity does not adopt a stranger of its model", async () => {
      const ctx = setup({ entered: [{ name: "192.168.1.10", ip: "192.168.1.10" }], discovery: "always" });
      ctx.i.rememberedModelOf = () => "RX-V6A";
      mocks.discoverYamaha.mockResolvedValue([
        { ip: "192.168.1.20", name: "Yamaha RX-V6a", model: "RX-V6A", identity: v6a },
      ]);
      await ctx.i.onReady();
      await flush();
      // The row answers at its own address: a second RX-V6A is simply a second device.
      expect(foundOf(ctx.i)).toEqual([{ id: "rx-v6a-2c3d", ip: "192.168.1.20", identity: v6a, model: "RX-V6A" }]);
    });
  });

  it("a device deleted and re-admitted in the same session is started by the next search", async () => {
    mocks.found = [{ id: "rx-v685", ip: "192.168.1.20" }]; // the id a search gives this find (3.0.0)
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    await ctx.i.removeDevice("rx-v685");
    mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.20", name: "RX-V685" }]);
    ctx.i.rediscoverNow(["rx-v685"]);
    await flush();
    expect(ctx.calls.filter(c => c.device.id === "rx-v685")).toHaveLength(2); // the start, and the re-admission
  });

  it("rediscoverNow searches nothing while the search is off", async () => {
    const ctx = setup({ entered: [{ name: "Living", ip: "192.168.1.10" }] });
    await ctx.i.onReady();
    await flush();
    mocks.discoverYamaha.mockClear();
    ctx.i.rediscoverNow([]);
    await flush();
    expect(mocks.discoverYamaha).not.toHaveBeenCalled();
    // A device admitted while nothing searches: said, not swallowed (audit 2026-09-24, A18).
    ctx.i.rediscoverNow(["Kitchen"]);
    expect(ctx.i.log.info).toHaveBeenCalledWith(
      expect.stringContaining("Kitchen: admitted again — the network search is off"),
    );
  });

  // Whether a device's MusicCast events arrive is a verdict about the DEVICE: a reconnect must not
  // start it over (audit 2026-09-24, C1).
  it("every attempt of a device carries the same push-event verdict, another device its own", async () => {
    mocks.found = [
      { id: "WX", ip: "1.1.1.1" },
      { id: "RX", ip: "1.1.1.2" },
    ];
    const ctx = setup({ entered: [] }, { failIds: ["WX"] });
    await ctx.i.onReady();
    await flush();
    const retry = (): void => {
      const call = ctx.i.setTimeout.mock.calls.filter(c => Number(c[1]) >= 800 && Number(c[1]) <= 4000).at(-1)!;
      (call[0] as () => void)();
    };
    retry();
    await flush();
    const verdicts = (id: string): unknown[] =>
      ctx.calls.filter(c => c.device.id === id).map(c => (c.deps as { pushLiveness?: unknown }).pushLiveness);
    const wx = verdicts("WX");
    expect(wx.length).toBeGreaterThanOrEqual(2);
    expect(wx[0]).toBeInstanceOf(PushLiveness);
    expect(new Set(wx).size).toBe(1);
    expect(verdicts("RX")[0]).toBeInstanceOf(PushLiveness);
    expect(verdicts("RX")[0]).not.toBe(wx[0]);
  });

  it("the first attempt tries every transport; a retry in the same failure streak narrows; the attempt after a success is full again", async () => {
    mocks.found = [{ id: "WX", ip: "1.1.1.1", services: { yxc: true, xml: false } }];
    const ctx = setup({ entered: [] }, { failIds: ["WX"] });
    await ctx.i.onReady();
    await flush();
    const attempts = (): unknown[] =>
      ctx.calls.filter(c => c.device.id === "WX").map(c => (c.device as { services?: unknown }).services);
    expect(attempts()).toEqual([undefined]);
    // The supervisor's retry: the newest timer in the backoff's range (1 s base, 20 % jitter,
    // doubling) — fire it by hand.
    const retry = (): void => {
      const call = ctx.i.setTimeout.mock.calls.filter(c => Number(c[1]) >= 800 && Number(c[1]) <= 4000).at(-1)!;
      (call[0] as () => void)();
    };
    retry();
    await flush();
    expect(attempts()).toEqual([undefined, { yxc: true, xml: false }]);
    // Now the device answers …
    mocks.attemptDevice.mockImplementation((device: AttemptCall["device"], deps: AttemptCall["deps"]) => {
      ctx.calls.push({ device, deps });
      const h = fakeHandle();
      ctx.handles.push(h);
      return Promise.resolve(h);
    });
    retry();
    await flush();
    expect(attempts()).toHaveLength(3);
    // … its handle drops, and the FIRST attempt of the new streak is full again — a firmware
    // update that brought MusicCast reboots the receiver, so it is seen right here.
    ctx.handles.at(-1)!.drop(new Error("gone"));
    retry();
    await flush();
    expect(attempts().at(-1)).toBeUndefined();
  });

  describe("what the log says about a search", () => {
    it("the start-up search closes the line it opened: found N, or nobody answered", async () => {
      // "auto-discovery via SSDP …" at info with no result line read as "still searching"
      // (krobi 2026-09-22) — an announced action reports its outcome at the same level.
      mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.20", name: "RX-V685" }]);
      const ctx = setup({ entered: [] });
      await ctx.i.onReady();
      await flush();
      expect(ctx.i.log.info).toHaveBeenCalledWith("network search finished — found 1 device(s)");

      mocks.discoverYamaha.mockResolvedValue([]);
      const empty = setup({ entered: [] });
      await empty.i.onReady();
      await flush();
      expect(empty.i.log.info).toHaveBeenCalledWith(
        "network search finished — no Yamaha device answered (older XML-only devices must be added by hand)",
      );
    });

    it("a search the user asked for says what it looks for and what it did not find", async () => {
      const ctx = setup({ entered: [] });
      await ctx.i.onReady();
      await flush();
      mocks.discoverYamaha.mockResolvedValue([]);
      ctx.i.rediscoverNow(["Yamaha_RX-V6a"]);
      await flush();
      expect(ctx.i.log.info).toHaveBeenCalledWith("searching the network for Yamaha_RX-V6a");
      expect(ctx.i.log.info).toHaveBeenCalledWith(
        "Yamaha_RX-V6a: not on the network right now — admitted again; it is added when it announces itself or the next search sees it",
      );
    });

    it("a search the user asked for that finds the device says only that", async () => {
      const ctx = setup({ entered: [] });
      await ctx.i.onReady();
      await flush();
      mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.20", name: "Yamaha RX-V6a" }]);
      ctx.i.rediscoverNow(["Yamaha_RX-V6a"]);
      await flush();
      // Found again under the 3.0.0 id — the search says what it set up, and nothing about "not there".
      expect(ctx.i.log.info).toHaveBeenCalledWith("discovery found yamaha-rx-v6a — setting up");
      expect(ctx.i.log.info.mock.calls.some(c => String(c[0]).includes("not on the network right now"))).toBe(false);
    });
  });

  describe("searching while no device runs", () => {
    const idle = (ctx: Ctx): unknown[] => ctx.i.setTimeout.mock.calls.filter(c => Number(c[1]) > 200000);

    it("with nothing running the search is armed again every five minutes — a device switched on later is found without a restart", async () => {
      const ctx = setup({ entered: [] });
      await ctx.i.onReady();
      await flush();
      expect(idle(ctx)).toHaveLength(1);
      // The armed search finds nothing — and arms the next one.
      (idle(ctx)[0] as [() => void])[0]();
      await flush();
      expect(idle(ctx)).toHaveLength(2);
    });

    // Deleting the last found device left nothing that would arm a search (audit 2026-09-24, A11).
    it("deleting the last running device arms the idle search", async () => {
      mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
      const ctx = setup({ entered: [] });
      await ctx.i.onReady();
      await flush();
      expect(idle(ctx)).toHaveLength(0);
      await ctx.i.removeDevice("RX-V685");
      expect(idle(ctx)).toHaveLength(1);
    });

    it("once a device runs, the idle search is not armed", async () => {
      mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
      const ctx = setup({ entered: [] });
      await ctx.i.onReady();
      await flush();
      expect(idle(ctx)).toHaveLength(0);
    });

    it("with the search off, nothing is armed", async () => {
      const ctx = setup({ entered: [], discovery: "never" });
      await ctx.i.onReady();
      await flush();
      expect(idle(ctx)).toHaveLength(0);
    });
  });

  describe("NOTIFY ssdp:alive", () => {
    const v6a = { serial: "0A1B2C3D", mac: "00A0DE0A1B2C" };

    it("a NOTIFY from an unknown address probes it and moves the device it names", async () => {
      mocks.found = [{ id: "Yamaha_RX-V6a", ip: "192.168.1.10", identity: v6a }];
      mocks.probeDescription.mockResolvedValue({ ip: "192.168.1.20", name: "Yamaha RX-V6a", identity: v6a });
      const ctx = setup({ entered: [] });
      await ctx.i.onReady();
      await flush();
      ctx.i.onSsdpAlive({ nts: "alive", location: "http://192.168.1.20:49154/desc.xml" }, "192.168.1.20");
      await flush();
      expect(mocks.probeDescription).toHaveBeenCalledWith(
        expect.anything(),
        "http://192.168.1.20:49154/desc.xml",
        "192.168.1.20",
      );
      expect(ctx.i.log.info).toHaveBeenCalledWith(
        expect.stringContaining("address changed from 192.168.1.10 to 192.168.1.20"),
      );
      expect(ctx.calls.at(-1)?.device).toMatchObject({ id: "Yamaha_RX-V6a", ip: "192.168.1.20" });
      // After the move: ONE supervisor for the id, only the new address known, the card's ip
      // state on the new address — no trace of the old supervisor's attempt.
      expect(ctx.i.supervisorById.size).toBe(1);
      expect([...ctx.i.knownDeviceIps]).toEqual(["192.168.1.20"]);
      expect(ctx.i.states.get("Yamaha_RX-V6a.info.ip")).toEqual({ val: "192.168.1.20", ack: true });
      expect(ctx.i.deviceRecords.get("Yamaha_RX-V6a")).toMatchObject({ ip: "192.168.1.20", source: "discovered" });
    });

    it("a move waits for the old address's attempt in flight before the new supervisor starts", async () => {
      // Without the wait two supervisors overlap for one id: the old attempt (still timing out
      // on the dead address) writes info.* next to the new one — the delete path waits for
      // exactly this reason (`awaitSettled`), the move has to as well.
      mocks.found = [{ id: "Yamaha_RX-V6a", ip: "192.168.1.10", identity: v6a }];
      let releaseOld: () => void = () => undefined;
      const ctx = setup({ entered: [] });
      mocks.attemptDevice.mockImplementation((device: AttemptCall["device"], deps: AttemptCall["deps"]) => {
        ctx.calls.push({ device, deps });
        if (device.ip === "192.168.1.10") {
          return new Promise<null>(resolve => {
            releaseOld = () => resolve(null); // the attempt on the old address hangs until released
          });
        }
        const h = fakeHandle();
        ctx.handles.push(h);
        return Promise.resolve(h);
      });
      await ctx.i.onReady();
      await flush();
      mocks.probeDescription.mockResolvedValue({ ip: "192.168.1.20", name: "Yamaha RX-V6a", identity: v6a });
      ctx.i.onSsdpAlive({ nts: "alive", location: "http://192.168.1.20:49154/desc.xml" }, "192.168.1.20");
      await flush();
      // The old attempt is still in flight: the new supervisor has not started yet.
      expect(ctx.calls.filter(c => c.device.ip === "192.168.1.20")).toHaveLength(0);
      releaseOld();
      await flush();
      expect(ctx.calls.filter(c => c.device.ip === "192.168.1.20")).toHaveLength(1);
      expect(ctx.i.supervisorById.size).toBe(1);
    });

    /**
     * The move scenario of the test above: the attempt on the old address hangs until released.
     *
     * @returns the context and the release of the old attempt
     */
    async function hangingMove(): Promise<{ ctx: Ctx; releaseOld: () => void }> {
      mocks.found = [{ id: "Yamaha_RX-V6a", ip: "192.168.1.10", identity: v6a }];
      let releaseOld: () => void = () => undefined;
      const ctx = setup({ entered: [] });
      mocks.attemptDevice.mockImplementation((device: AttemptCall["device"], deps: AttemptCall["deps"]) => {
        ctx.calls.push({ device, deps });
        if (device.ip === "192.168.1.10") {
          return new Promise<null>(resolve => (releaseOld = () => resolve(null)));
        }
        const h = fakeHandle();
        ctx.handles.push(h);
        return Promise.resolve(h);
      });
      await ctx.i.onReady();
      await flush();
      mocks.probeDescription.mockResolvedValue({ ip: "192.168.1.20", name: "Yamaha RX-V6a", identity: v6a });
      return { ctx, releaseOld: () => releaseOld() };
    }

    // Two merges for one move — a NOTIFY and a search at once — both found the old supervisor gone and
    // each started one at the new address; the first held the one YNCA socket (audit 2026-09-24, A2).
    it("two merge runs for the same move leave ONE supervisor", async () => {
      const { ctx, releaseOld } = await hangingMove();
      mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.20", name: "Yamaha RX-V6a", identity: v6a }]);
      ctx.i.onSsdpAlive({ nts: "alive", location: "http://192.168.1.20:49154/desc.xml" }, "192.168.1.20");
      ctx.i.rediscoverNow([]);
      await flush();
      releaseOld();
      await flush();
      await flush();
      expect(ctx.calls.filter(c => c.device.ip === "192.168.1.20")).toHaveLength(1);
      expect(ctx.i.supervisorById.size).toBe(1);
    });

    it("a delete while a move waits for the old attempt keeps the device deleted", async () => {
      const { ctx, releaseOld } = await hangingMove();
      ctx.i.onSsdpAlive({ nts: "alive", location: "http://192.168.1.20:49154/desc.xml" }, "192.168.1.20");
      await flush();
      await ctx.i.removeDevice("Yamaha_RX-V6a");
      releaseOld();
      await flush();
      expect(ctx.calls.filter(c => c.device.ip === "192.168.1.20")).toHaveLength(0);
      expect(ctx.i.supervisorById.size).toBe(0);
    });

    it("a move whose old attempt settles after the unload starts nothing", async () => {
      const { ctx, releaseOld } = await hangingMove();
      ctx.i.onSsdpAlive({ nts: "alive", location: "http://192.168.1.20:49154/desc.xml" }, "192.168.1.20");
      await flush();
      await new Promise<void>(resolve => ctx.i.onUnload(resolve));
      releaseOld();
      await flush();
      expect(ctx.calls.filter(c => c.device.ip === "192.168.1.20")).toHaveLength(0);
    });

    // A delete takes the device object and its entry with it; the move's write came after it and made a bare one again.
    it("a move's address write is dropped once the device was deleted", async () => {
      const ctx = setup({ entered: [{ name: "192.168.1.10", ip: "192.168.1.10" }] });
      await ctx.i.onReady();
      await flush();
      ctx.i.removed.add("192_168_1_10");
      ctx.i.objects.delete("192_168_1_10");
      await ctx.i.updateEnteredAddress("192_168_1_10", "192.168.1.20");
      expect(ctx.i.objects.has("192_168_1_10")).toBe(false);
    });

    // An attempt that finishes while the adapter unloads raised the protocol flags again (A3).
    it("an attempt finishing during the unload does not raise the protocol flags", async () => {
      const ctx = setup({ entered: [{ name: "Living room", ip: "192.168.1.10" }] });
      await ctx.i.onReady();
      await flush();
      const deps = ctx.calls[0].deps;
      await new Promise<void>(resolve => ctx.i.onUnload(resolve));
      (deps.onTransports as (names: string[]) => void)(["ynca"]);
      expect(ctx.i.states.get("Living_room.info.transports.ynca")?.val).not.toBe(true);
    });

    it("an alive whose description could not be read is asked again after seconds, not after a minute", async () => {
      // A receiver announces itself early in its boot, before its HTTP server answers — the
      // first probe fails. The boot burst must not be locked out for a minute on that.
      mocks.probeDescription.mockResolvedValueOnce(undefined);
      const ctx = setup({ entered: [] });
      await ctx.i.onReady();
      await flush();
      const now = vi.spyOn(Date, "now");
      now.mockReturnValue(2_000_000);
      ctx.i.onSsdpAlive({ nts: "alive", location: "http://10.0.0.9/d.xml" }, "10.0.0.9");
      await flush();
      expect(mocks.probeDescription).toHaveBeenCalledTimes(1);
      now.mockReturnValue(2_000_000 + 6_000);
      ctx.i.onSsdpAlive({ nts: "alive", location: "http://10.0.0.9/d.xml" }, "10.0.0.9");
      await flush();
      now.mockRestore();
      expect(mocks.probeDescription).toHaveBeenCalledTimes(2);
    });

    // A device that is no Yamaha is a final answer — the 5-second retry is for an unreadable
    // description only; every television was re-probed every five seconds (audit 2026-09-24, A7).
    it("a non-Yamaha device is probed at most once a minute, also with a flush between its alives", async () => {
      mocks.probeDescription.mockResolvedValue(null);
      const ctx = setup({ entered: [] });
      await ctx.i.onReady();
      await flush();
      const now = vi.spyOn(Date, "now");
      now.mockReturnValue(3_000_000);
      ctx.i.onSsdpAlive({ nts: "alive", location: "http://10.0.0.7/d.xml" }, "10.0.0.7");
      await flush();
      now.mockReturnValue(3_000_000 + 6_000);
      ctx.i.onSsdpAlive({ nts: "alive", location: "http://10.0.0.7/d.xml" }, "10.0.0.7");
      await flush();
      now.mockRestore();
      expect(mocks.probeDescription).toHaveBeenCalledTimes(1);
    });

    it("a NOTIFY from an unknown address that names a newcomer starts it", async () => {
      mocks.probeDescription.mockResolvedValue({
        ip: "192.168.1.30",
        name: "WX-030",
        identity: { serial: "0E897553" },
      });
      const ctx = setup({ entered: [] });
      await ctx.i.onReady();
      await flush();
      ctx.i.onSsdpAlive({ nts: "alive", location: "http://192.168.1.30/d.xml" }, "192.168.1.30");
      await flush();
      expect(ctx.calls.map(c => c.device.id)).toContain("wx-030");
      expect(foundOf(ctx.i)).toEqual([{ id: "wx-030", ip: "192.168.1.30", identity: { serial: "0E897553" } }]);
    });

    it("a NOTIFY from a running device's own address is not probed — that is its periodic alive", async () => {
      mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
      const ctx = setup({ entered: [] });
      await ctx.i.onReady();
      await flush();
      ctx.i.onSsdpAlive({ nts: "alive", location: "http://192.168.1.20/d.xml" }, "192.168.1.20");
      await flush();
      expect(mocks.probeDescription).not.toHaveBeenCalled();
    });

    it("a NOTIFY without a location, or from a non-Yamaha device, changes nothing", async () => {
      const ctx = setup({ entered: [] });
      await ctx.i.onReady();
      await flush();
      ctx.i.onSsdpAlive({ nts: "alive" }, "10.0.0.9");
      ctx.i.onSsdpAlive({ nts: "alive", location: "http://10.0.0.8/d.xml" }, "10.0.0.8"); // probe → undefined
      await flush();
      expect(mocks.probeDescription).toHaveBeenCalledTimes(1);
      expect(ctx.calls).toHaveLength(0);
      expect(foundOf(ctx.i)).toEqual([]);
    });

    it("the same unknown address is probed at most once a minute", async () => {
      const ctx = setup({ entered: [] });
      await ctx.i.onReady();
      await flush();
      const now = vi.spyOn(Date, "now");
      now.mockReturnValue(1_000_000);
      ctx.i.onSsdpAlive({ nts: "alive", location: "http://10.0.0.9/d.xml" }, "10.0.0.9");
      now.mockReturnValue(1_000_000 + 30_000);
      ctx.i.onSsdpAlive({ nts: "alive", location: "http://10.0.0.9/d.xml" }, "10.0.0.9");
      now.mockReturnValue(1_000_000 + 61_000);
      ctx.i.onSsdpAlive({ nts: "alive", location: "http://10.0.0.9/d.xml" }, "10.0.0.9");
      await flush();
      now.mockRestore();
      expect(mocks.probeDescription).toHaveBeenCalledTimes(2);
    });

    it("starts the listener on the search's interfaces when the search is on, and closes it on unload", async () => {
      net.interfaces.value = { en0: [{ address: "10.0.0.5", family: "IPv4", internal: false, cidr: "10.0.0.5/24" }] };
      const ctx = setup({ entered: [], bind: "10.0.0.5" });
      await ctx.i.onReady();
      await flush();
      expect(mocks.listeners).toHaveLength(1);
      expect(mocks.listeners[0].deps.interfaces).toEqual(["10.0.0.5"]);
      expect(mocks.listeners[0].start).toHaveBeenCalledTimes(1);
      await new Promise<void>(resolve => ctx.i.onUnload(resolve));
      expect(mocks.listeners[0].close).toHaveBeenCalledTimes(1);
    });

    // Round 87: an address the host does not carry falls back to every address, said in exactly one warning.
    it("an address the host does not carry: the listener takes every address, and one warning says so", async () => {
      net.interfaces.value = { en0: [{ address: "10.0.0.7", family: "IPv4", internal: false, cidr: "10.0.0.7/24" }] };
      const ctx = setup({ entered: [], bind: "10.0.0.5" });
      await ctx.i.onReady();
      await flush();
      expect(mocks.listeners[0].deps.interfaces).toEqual(["10.0.0.7"]);
      const named = ctx.i.log.warn.mock.calls.filter(c => String(c[0]).includes("10.0.0.5"));
      expect(named).toEqual([["network address 10.0.0.5 is not on this host — using every address"]]);
      await new Promise<void>(resolve => ctx.i.onUnload(resolve));
    });

    // An announcement is read against the RUNNING set; heard before the table rows ran, a moved
    // device was taken for a stranger (audit 2026-09-24, A8).
    it("starts the listener only after the device rows run", async () => {
      mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
      const ctx = setup({ entered: [] });
      let runningAtStart = -1;
      mocks.listenerStart = (): void => {
        runningAtStart = ctx.i.deviceRecords.size;
      };
      await ctx.i.onReady();
      await flush();
      mocks.listenerStart = undefined;
      expect(runningAtStart).toBe(1);
    });

    it("does not start the listener while the search is off", async () => {
      const ctx = setup({ entered: [{ name: "Living", ip: "192.168.1.10" }] }); // auto + a typed row
      await ctx.i.onReady();
      await flush();
      expect(mocks.listeners).toHaveLength(0);
    });

    it("runs on without the listener when port 1900 cannot be bound, and says so once", async () => {
      mocks.listenerBindFails = true;
      const ctx = setup({ entered: [] });
      await ctx.i.onReady();
      await flush();
      expect(ctx.i.log.warn).toHaveBeenCalledWith(expect.stringContaining("SSDP listener unavailable"));
      expect(ctx.i.log.error).not.toHaveBeenCalled();
      // The listener's alive feed is gone; the search itself still runs.
      expect(mocks.discoverYamaha).toHaveBeenCalled();
    });

    it("an alive arriving while the adapter unloads is ignored", async () => {
      mocks.probeDescription.mockResolvedValue({ ip: "192.168.1.30", name: "WX-030" });
      const ctx = setup({ entered: [] });
      await ctx.i.onReady();
      await flush();
      await new Promise<void>(resolve => ctx.i.onUnload(resolve));
      ctx.i.onSsdpAlive({ nts: "alive", location: "http://192.168.1.30/d.xml" }, "192.168.1.30");
      await flush();
      expect(mocks.probeDescription).not.toHaveBeenCalled();
    });
  });

  it("removeDevice stops the supervisor, drops the tree and updates the overview", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    ctx.i.objects.set("RX-V685.player.track", { type: "state", common: {}, native: {} });
    ctx.i.objects.set("RX-V685.player", { type: "channel", common: {}, native: {} });
    expect(ctx.i.states.get("info.devicesTotal")).toEqual({ val: 1, ack: true });

    await ctx.i.removeDevice("RX-V685");

    // The connection goes with it — a deleted device may not keep a supervisor running.
    expect(ctx.handles[0].closed).toBeGreaterThan(0);
    expect(ctx.i.objects.has("RX-V685")).toBe(false);
    expect(ctx.i.objects.has("RX-V685.player.track")).toBe(false);
    expect(ctx.i.states.get("info.devicesTotal")).toEqual({ val: 0, ack: true });
    expect(ctx.i.states.get("info.connection")).toEqual({ val: false, ack: true });
    // ONE line says what happened, counted like the datapoint balance: states only — the
    // header states (connection, ip, model, transports…) plus the one datapoint above; the
    // channel and the device node are not datapoints.
    const line = ctx.i.log.info.mock.calls.map(c => String(c[0])).find(m => m.includes("device deleted"));
    expect(line).toMatch(/^RX-V685: device deleted — removed \d+ datapoint\(s\)$/);
    const states = [...ctx.i.objects.keys()].filter(k => k.startsWith("RX-V685."));
    expect(states).toEqual([]); // and none is left behind to count twice
  });

  it("removeDevice counts exactly the device's state objects", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    const before = [...ctx.i.objects.entries()].filter(
      ([k, v]) => k.startsWith("RX-V685.") && (v as { type?: string }).type === "state",
    ).length;
    ctx.i.objects.set("RX-V685.player.track", { type: "state", common: {}, native: {} });
    ctx.i.objects.set("RX-V685.player", { type: "channel", common: {}, native: {} });
    await ctx.i.removeDevice("RX-V685");
    expect(ctx.i.log.info).toHaveBeenCalledWith(`RX-V685: device deleted — removed ${before + 1} datapoint(s)`);
  });

  it("removeDevice does not count a datapoint the user's deletion options keep", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [], deleteRecordedStates: false });
    await ctx.i.onReady();
    await flush();
    const before = [...ctx.i.objects.entries()].filter(
      ([k, v]) => k.startsWith("RX-V685.") && (v as { type?: string }).type === "state",
    ).length;
    expect(before).toBeGreaterThan(0);
    ctx.i.objects.set("RX-V685.player", { type: "channel", common: {}, native: {} });
    ctx.i.objects.set("RX-V685.player.track", {
      type: "state",
      common: { custom: { "history.0": { enabled: true } } },
      native: {},
    });
    await ctx.i.removeDevice("RX-V685");
    // The recorded one stays with the objects above it, every other datapoint went — and only those count.
    expect([...ctx.i.objects.keys()].filter(k => k.startsWith("RX-V685")).sort()).toEqual([
      "RX-V685",
      "RX-V685.player",
      "RX-V685.player.track",
    ]);
    expect(ctx.i.log.info).toHaveBeenCalledWith(`RX-V685: device deleted — removed ${before} datapoint(s)`);
  });

  it("removeDevice still says the device is gone when its datapoints cannot be counted afterwards", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    const before = [...ctx.i.objects.entries()].filter(
      ([k, v]) => k.startsWith("RX-V685.") && (v as { type?: string }).type === "state",
    ).length;
    const listing = (ctx.i as unknown as { getAdapterObjectsAsync: Mock<() => Promise<unknown>> })
      .getAdapterObjectsAsync;
    const answer = await listing();
    listing.mockResolvedValueOnce(answer).mockRejectedValueOnce(new Error("DB closed"));
    await expect(ctx.i.removeDevice("RX-V685")).resolves.toBe(true);
    expect(ctx.i.log.info).toHaveBeenCalledWith(`RX-V685: device deleted — removed ${before} datapoint(s)`);
  });

  it("removeDevice forgets what it cached, so the same id starts clean", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;
    setStateAck("RX-V685.info.model", "YSP-1600");
    await flushPatches(ctx);
    const soundbar = (ctx.i.objects.get("RX-V685")?.common as { icon?: string }).icon;
    expect(soundbar).toBe(iconForModel("YSP-1600"));

    const record = ctx.i.deviceRecords.get("RX-V685")!;
    await ctx.i.removeDevice("RX-V685");
    // The user adds the same device back. `ensureDeviceHeader` seeds the default silhouette;
    // if the icon cache survived the removal, `updateDeviceIcon` would see the model as
    // unchanged and the soundbar would keep showing a receiver until the next restart.
    ctx.i.removed.delete("RX-V685");
    ctx.i.objects.set("RX-V685", { type: "device", common: { icon: iconForModel(undefined) }, native: {} });
    await ctx.i.startDevice(record, ctx.i.pushReceiver);
    await flush();
    const again = ctx.calls.at(-1)!.deps.setStateAck as (id: string, value: unknown) => void;
    again("RX-V685.info.model", "YSP-1600");
    await flushPatches(ctx);
    expect((ctx.i.objects.get("RX-V685")?.common as { icon?: string }).icon).toBe(soundbar);
  });

  it("removeDevice cancels a pending native write, so the deleted device stays deleted", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.has("RX-V685")).toBe(true);

    // A device patch waits through a coalescing window. Its timer would fire
    // AFTER the delete and recreate the device object as a bare orphan nothing owns.
    ctx.i.persistDeviceNative("RX-V685", { model: "RX-V685" });
    const timer = ctx.i.pendingDevicePatches.get("RX-V685")?.timer;
    expect(timer).toBeDefined();

    await ctx.i.removeDevice("RX-V685");
    expect(ctx.i.pendingDevicePatches.has("RX-V685")).toBe(false);
    expect(ctx.i.clearTimeout).toHaveBeenCalledWith(timer);
    expect(ctx.i.objects.has("RX-V685")).toBe(false);
  });

  it("waits for a running connection attempt before deleting the device's tree", async () => {
    // `stopDevice` only marks the supervisor closed; an attempt past its await still builds the
    // tree to the end. Deleted underneath it, the objects it writes afterwards survive as orphans.
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    let finish: (h: null) => void = () => {};
    let deps: AttemptCall["deps"] | undefined;
    const ctx = setup({ entered: [] });
    mocks.attemptDevice.mockImplementation((_device: AttemptCall["device"], d: AttemptCall["deps"]) => {
      deps = d;
      return new Promise<null>(resolve => (finish = resolve));
    });
    await ctx.i.onReady();
    await flush();
    expect(deps).toBeDefined();
    const removal = ctx.i.removeDevice("RX-V685");
    await flush();
    // The attempt is still inside its build and tries one more object: the closed supervisor
    // aborted it, so the write is refused instead of landing as an orphan (audit 2026-09-24, A3).
    await (deps?.upsertObject as (id: string, def: unknown) => Promise<void>)("RX-V685.volume", {
      type: "state",
      common: { name: "Volume", type: "number", role: "level.volume", read: true, write: true },
      native: {},
    });
    expect(ctx.i.objects.has("RX-V685.volume")).toBe(false);
    finish(null);
    await removal;
    expect(ctx.i.objects.has("RX-V685")).toBe(false);
    expect(ctx.i.objects.has("RX-V685.volume")).toBe(false);
  });

  // A first connect learns over tens of seconds; each partial write was one more write of the device
  // object — four to seven per start in the inventory run (audit 2026-09-29, E2).
  it("holds a device's patches until its first connect ends, then writes them as one", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [] });
    // The first attempt is still running (a YNCA sweep takes tens of seconds at the listed pace).
    mocks.attemptDevice.mockImplementation(() => new Promise<null>(() => undefined));
    await ctx.i.onReady();
    await flush();
    const windows = (): unknown[] => ctx.i.setTimeout.mock.calls.filter(c => c[1] === 4500);
    ctx.i.persistDeviceNative("RX-V685", { model: "RX-V685" });
    ctx.i.persistDeviceNative("RX-V685", { volumeAsPercent: true });
    expect(windows()).toHaveLength(0);
    expect(ctx.i.pendingDevicePatches.get("RX-V685")?.native).toEqual({ model: "RX-V685", volumeAsPercent: true });
    ctx.i.reportConnection("RX-V685", true);
    expect(windows()).toHaveLength(1);
    await flushPatches(ctx);
    expect(ctx.i.objects.get("RX-V685")?.native).toMatchObject({ model: "RX-V685", volumeAsPercent: true });
  });

  it("drops a native patch that arrives after the device was removed", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    await ctx.i.removeDevice("RX-V685");
    const extendObject = (ctx.i as unknown as { extendObject: ReturnType<typeof vi.fn> }).extendObject;
    extendObject.mockClear();
    ctx.i.setTimeout.mockClear();
    ctx.i.persistDeviceNative("RX-V685", { model: "RX-V685" });
    expect(ctx.i.pendingDevicePatches.has("RX-V685")).toBe(false);
    expect(ctx.i.setTimeout).not.toHaveBeenCalled();
    await flush();
    expect(extendObject).not.toHaveBeenCalled();
    expect(ctx.i.objects.has("RX-V685")).toBe(false);
  });

  it("arms one throttled search while an auto-found device is offline", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [] }, { failIds: ["RX-V685"] });
    await ctx.i.onReady();
    await flush();
    // Armed, and waiting out the throttle after the start-up search — not scanning at once.
    const armed = (): unknown[] => ctx.i.setTimeout.mock.calls.filter(c => Number(c[1]) > 200000);
    expect(armed()).toHaveLength(1);
    // A second drop must not stack a second search on top of the armed one.
    ctx.i.reportConnection("RX-V685", false);
    expect(armed()).toHaveLength(1);
  });

  it("arms a QUICK search the moment a discovered device loses one transport", async () => {
    // A receiver that moved answers nowhere at its old address: the first transport to notice
    // (YNCA, within ~90 s) is the signal — waiting for the last one (MusicCast, ~15 min) and
    // then five more minutes of throttle is what made an address change take twenty minutes.
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    // Relative to the last search, so a little under the 20 s constant — and clear of every other
    // delay the adapter schedules (4.5 s native coalescing window, 1–5 s SSDP/balance, 30 s keepalive).
    const quick = (): unknown[] =>
      ctx.i.setTimeout.mock.calls.filter(c => Number(c[1]) > 5000 && Number(c[1]) <= 20000);
    ctx.i.setTransports("RX-V685", ["ynca", "yxc", "xml"]);
    expect(quick()).toHaveLength(0);
    ctx.i.setTransports("RX-V685", ["yxc", "xml"]);
    expect(quick()).toHaveLength(1);
    // The loss of a second transport rides on the armed search — no stacking.
    ctx.i.setTransports("RX-V685", ["xml"]);
    expect(quick()).toHaveLength(1);
  });

  it("a migrated row loses a transport: the quick search is armed for it too", async () => {
    const ctx = setup({ entered: [{ name: "192.168.1.10", ip: "192.168.1.10" }], discovery: "always" });
    await ctx.i.onReady();
    await flush();
    ctx.i.setTransports("192_168_1_10", ["xml"]);
    ctx.i.setTransports("192_168_1_10", []);
    expect(ctx.i.setTimeout.mock.calls.filter(c => Number(c[1]) > 5000 && Number(c[1]) <= 20000)).toHaveLength(1);
  });

  it("a manual device never arms the quick search — it is off, not moved", async () => {
    const ctx = setup({ entered: [{ name: "Living", ip: "192.168.1.10" }], discovery: "always" });
    await ctx.i.onReady();
    await flush();
    ctx.i.setTransports("Living", ["ynca"]);
    ctx.i.setTransports("Living", []);
    expect(ctx.i.setTimeout.mock.calls.filter(c => Number(c[1]) > 5000 && Number(c[1]) <= 20000)).toHaveLength(0);
  });

  it("says once, at debug, that an offline device was not found anywhere, and keeps retrying its address", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [] }, { failIds: ["RX-V685"] });
    await ctx.i.onReady();
    await flush();
    await ctx.i.discoverAdditionalDevices(ctx.i.pushReceiver);
    await ctx.i.discoverAdditionalDevices(ctx.i.pushReceiver);
    const lines = ctx.i.log.debug.mock.calls.filter(c => String(c[0]).includes("not found on the network"));
    expect(lines).toHaveLength(1);
    expect(String(lines[0][0])).toContain("192.168.1.20");
    // Nothing changed: the record, its address and its objects stay; the supervisor retries.
    expect(foundOf(ctx.i)).toEqual([{ id: "RX-V685", ip: "192.168.1.20" }]);
    expect(ctx.i.objects.has("RX-V685")).toBe(true);
  });

  it("the not-found line is said again after the device came back and went away once more", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [] }, { failIds: ["RX-V685"] });
    await ctx.i.onReady();
    await flush();
    const lines = (): unknown[] =>
      ctx.i.log.debug.mock.calls.filter(c => String(c[0]).includes("not found on the network"));
    expect(lines()).toHaveLength(1);
    ctx.i.reportConnection("RX-V685", true);
    ctx.i.reportConnection("RX-V685", false);
    await ctx.i.discoverAdditionalDevices(ctx.i.pushReceiver);
    expect(lines()).toHaveLength(2);
  });

  it("arms the search for a device the BACKGROUND search found once that one goes offline", async () => {
    // Until 2.10.0 only the records from onReady carried `source: "discovered"`; a device the
    // background search added ran without it, and the rediscovery bailed on the source check —
    // a newcomer that later moved to another address was never searched for again.
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.21", name: "WX-021" }]);
    const ctx = setup({ entered: [] }, { failIds: ["wx-021"] });
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls.map(c => c.device.id)).toContain("wx-021");
    const armed = (): unknown[] => ctx.i.setTimeout.mock.calls.filter(c => Number(c[1]) > 200000);
    expect(armed()).toHaveLength(1);
  });

  it("arms the search again for a remembered device the background search moved to a new address", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.30", name: "RX-V685" }]);
    const ctx = setup({ entered: [] }, { leftIps: ["192.168.1.20"] });
    await ctx.i.onReady();
    await flush();
    // The move restarted the device at the new address (second attempt for the same id).
    expect(ctx.calls.filter(c => c.device.id === "RX-V685").map(c => c.device.ip)).toEqual([
      "192.168.1.20",
      "192.168.1.30",
    ]);
    ctx.i.setTimeout.mockClear();
    ctx.i.reportConnection("RX-V685", false);
    const armed = (): unknown[] => ctx.i.setTimeout.mock.calls.filter(c => Number(c[1]) > 200000);
    expect(armed()).toHaveLength(1);
  });

  it("writes a found device's object only when a search changed something", async () => {
    // While a device is offline the search repeats every five minutes; an unchanged result
    // must not rewrite an identical device object each round.
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.20", name: "RX-V685" }]);
    const ctx = setup({ entered: [] }, { failIds: ["RX-V685"] });
    const spies = ctx.i as unknown as Record<"extendObject" | "setForeignObject", ReturnType<typeof vi.fn>>;
    const foundWrites = (): number =>
      [...spies.extendObject.mock.calls, ...spies.setForeignObject.mock.calls].filter(
        ([id, obj]) =>
          String(id).endsWith("RX-V685") && (obj as { native?: { found?: unknown } })?.native?.found !== undefined,
      ).length;
    await ctx.i.onReady();
    await flush();
    const searches = (): Array<[() => void, number]> =>
      ctx.i.setTimeout.mock.calls.filter(c => Number(c[1]) > 200000) as Array<[() => void, number]>;
    expect(searches()).toHaveLength(1);
    expect(foundWrites()).toBe(0);
    searches()[0][0]();
    await flush();
    expect(foundWrites()).toBe(0);
    // The device moved: that is a change, and its object follows.
    mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.30", name: "RX-V685" }]);
    ctx.i.setTimeout.mockClear();
    ctx.i.reportConnection("RX-V685", false);
    searches()[0][0]();
    await flush();
    expect(foundWrites()).toBe(1);
    expect(foundOf(ctx.i)).toEqual([{ id: "RX-V685", ip: "192.168.1.30" }]);
  });

  it("keeps running the remembered devices when the scan itself fails", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    mocks.discoverYamaha.mockRejectedValue(new Error("no route to multicast"));
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.log.warn).toHaveBeenCalledWith(expect.stringContaining("auto-discovery scan failed"));
    expect(ctx.calls.map(c => c.device.ip)).toEqual(["192.168.1.20"]);
  });

  // Every search fails the same way while the network is down: said once, and one line when it works again (#662).
  it("says a failing scan once over the searches, and its end once", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    mocks.discoverYamaha.mockRejectedValue(new Error("no route to multicast"));
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    const scan = (ctx.i as unknown as { searchNetwork(): Promise<unknown> }).searchNetwork.bind(ctx.i);
    await scan();
    const said = (level: "warn" | "info", part: string): number =>
      vi.mocked(ctx.i.log[level]).mock.calls.filter(([line]) => String(line).includes(part)).length;
    expect(said("warn", "auto-discovery scan failed")).toBe(1);
    mocks.discoverYamaha.mockResolvedValue([]);
    await scan();
    await scan();
    expect(said("info", "the network search works")).toBe(1);
  });

  it("says a failing background discovery once, and its end once", async () => {
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    const inner = ctx.i as unknown as {
      searchNetwork(): Promise<unknown>;
      discoverAdditionalDevices(receiver: unknown): Promise<void>;
    };
    const search = vi.spyOn(inner, "searchNetwork").mockRejectedValue(new Error("no such table"));
    const said = (level: "warn" | "info", part: string): number =>
      vi.mocked(ctx.i.log[level]).mock.calls.filter(([line]) => String(line).includes(part)).length;
    await inner.discoverAdditionalDevices(undefined);
    await inner.discoverAdditionalDevices(undefined);
    expect(said("warn", "background discovery failed")).toBe(1);
    search.mockResolvedValue([]);
    await inner.discoverAdditionalDevices(undefined);
    await inner.discoverAdditionalDevices(undefined);
    expect(said("info", "the background discovery works")).toBe(1);
  });

  it("hands every device its own memory of what was said, the same one for each connection until it is deleted", async () => {
    mocks.found = [
      { id: "RX-V685", ip: "192.168.1.20" },
      { id: "WX-030", ip: "192.168.1.21" },
    ];
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    const memories = ctx.calls.map(call => (call.deps as { once?: unknown }).once);
    expect(memories).toHaveLength(2);
    expect(memories[0]).toBeInstanceOf(LogOnce);
    expect(memories[1]).toBeInstanceOf(LogOnce);
    expect(memories[1]).not.toBe(memories[0]);
    const first = ctx.calls[0];
    const memoryAgain = async (): Promise<unknown> => {
      const { attemptDevice } = ctx.i as unknown as { attemptDevice(...args: unknown[]): Promise<unknown> };
      await attemptDevice.call(ctx.i, first.device, undefined, new Set(), {}, {}, {});
      return (ctx.calls.at(-1)?.deps as { once?: unknown }).once;
    };
    expect(await memoryAgain()).toBe(memories[0]);
    // Deleted and added again, a device's first refusal is news again.
    await ctx.i.removeDevice((first.device as unknown as { id: string }).id);
    expect(await memoryAgain()).not.toBe(memories[0]);
  });

  it("does not scan at all when devices are configured", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    // A configured table is the user's explicit choice; scanning past it would
    // add devices they deliberately left out.
    expect(mocks.discoverYamaha).not.toHaveBeenCalled();
  });

  it("starts remembered devices without waiting for the search, and adds what it finds", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.21", name: "WX-021" }]);
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    // The remembered device is already under supervision before the search settles —
    // its collect window used to gate every restart although the device was known.
    expect(ctx.calls.map(c => c.device.ip)).toContain("192.168.1.20");
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("network search runs in the background"));
    // Not an info line: what the adapter is about to try is not an event (a receiver without
    // power would read "setting up" in the log while nothing is set up).
    expect(ctx.i.log.info.mock.calls.some(c => String(c[0]).includes("remembered device"))).toBe(false);
    await flush();
    // The background search then brings the newcomer online in the running instance.
    expect(ctx.calls.map(c => c.device.ip)).toContain("192.168.1.21");
    expect(mocks.discoverYamaha).toHaveBeenCalled();
  });
});

describe("Yamaha migrations", () => {
  /**
   * The writes of the instance object — each one restarts the instance (js-controller 7.2.2).
   *
   * @param ctx the start
   * @returns the writes
   */
  const settingsWrites = (ctx: Ctx): unknown[][] =>
    (
      ctx.i as unknown as { extendForeignObjectAsync: ReturnType<typeof vi.fn> }
    ).extendForeignObjectAsync.mock.calls.filter(call => call[0] === "system.adapter.yamaha.0");

  // Every change to the instance object restarts the instance (js-controller 7.2.2) — a start that
  // changes its settings does it in ONE write and ends there; the next start runs the devices
  // (audit 2026-09-29, A23/A36).
  it("carries the previous adapter's single device into its device object, in one write that ends the start", async () => {
    const ctx = setup({ entered: [] });
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { devices: [], ip: "192.168.1.30" } });
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls).toEqual([]);
    // The address stays the entry's name: it marks the receiver the adapter follows to a new address.
    expect(listsOf(ctx.i).entered).toEqual([{ id: "192_168_1_30", name: "192.168.1.30", ip: "192.168.1.30" }]);
    const native = ctx.i.foreignObjects.get("system.adapter.yamaha.0")?.native as Record<string, unknown>;
    expect(native.devices).toBeNull();
    expect(native.ip).toBeNull();
    expect(settingsWrites(ctx)).toHaveLength(1);

    const next = nextStart(ctx);
    await next.i.onReady();
    await flush();
    // Without this an upgraded instance starts with an empty list and silently
    // stops driving the receiver it had.
    expect(next.calls.map(c => c.device.ip)).toEqual(["192.168.1.30"]);
    // The carried-over device is not a typed one: the search stays on (in the background, behind
    // it) — it is what follows the receiver to a new address.
    expect(mocks.discoverYamaha).toHaveBeenCalledTimes(1);
    // The next start finds nothing to migrate: it writes the instance object no more.
    expect(settingsWrites(next)).toEqual([]);
  });

  it("runs the carried-over device even when the settings cannot be written", async () => {
    const ctx = setup({ entered: [] });
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { devices: [], ip: "192.168.1.30" } });
    (
      ctx.i as unknown as { extendForeignObjectAsync: ReturnType<typeof vi.fn> }
    ).extendForeignObjectAsync.mockRejectedValue(new Error("objects db read-only"));
    await ctx.i.onReady();
    await flush();
    // The device object carries it already — the settings write only takes the old keys away.
    expect(ctx.calls.map(c => c.device.ip)).toEqual(["192.168.1.30"]);
    expect(ctx.i.log.warn).toHaveBeenCalledWith(expect.stringContaining("Settings migration could not be stored"));
  });

  // js-controller never removes a native key: left in place, the old address brought a deleted
  // migrated device back on the next start (audit 2026-09-24, A5).
  it("drops the previous adapter's address keys in the same write that carries the device over", async () => {
    const ctx = setup({ entered: [] });
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", {
      native: { devices: [], ip: "192.168.1.30", IP: "192.168.1.30" },
    });
    await ctx.i.onReady();
    await flush();
    const native = ctx.i.foreignObjects.get("system.adapter.yamaha.0")?.native as Record<string, unknown>;
    expect(listsOf(ctx.i).entered).toHaveLength(1);
    expect(native.devices).toBeNull();
    expect(native.ip).toBeNull();
    expect(native.IP).toBeNull();
    const next = nextStart(ctx);
    expect("ip" in next.i.config).toBe(false);
    await next.i.onReady();
    await flush();
    expect(next.calls.map(c => c.device.ip)).toEqual(["192.168.1.30"]);
  });

  it("a leftover address key next to a filled table goes with it — the table's rows are the devices", async () => {
    const row = { name: "Living room", ip: "192.168.1.10" };
    const ctx = setup({ entered: [] });
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { devices: [row], ip: "192.168.1.30" } });
    await ctx.i.onReady();
    await flush();
    const native = ctx.i.foreignObjects.get("system.adapter.yamaha.0")?.native as Record<string, unknown>;
    expect(native.ip).toBeNull();
    expect(native.devices).toBeNull();
    // A typed row carries its id as its name from now on.
    expect(listsOf(ctx.i).entered).toEqual([{ id: "Living_room", name: "Living_room", ip: "192.168.1.10" }]);
    const next = nextStart(ctx);
    await next.i.onReady();
    await flush();
    expect(next.calls.map(c => c.device.ip)).toEqual(["192.168.1.10"]);
  });

  // 3.5.0 (krobi 2026-11-05 22:46, Werkbank round 170): the device list leaves the instance settings for the device
  // objects — a write there restarts the instance, a write of a device object restarts nothing.
  describe("the device list moves into the device objects (3.5.0)", () => {
    it("rows with an id keep it; the table wins over what an object already carries, and the object keeps the rest", async () => {
      const ctx = setup({ entered: [] });
      ctx.i.objects.set("rx-v685-2b3c", {
        type: "device",
        common: { name: "Wohnzimmer" },
        native: { identity: { serial: "0D6D2B3C", mac: null }, entered: { name: "rx-v685-2b3c", ip: "192.168.1.99" } },
      });
      ctx.i.foreignObjects.set("system.adapter.yamaha.0", {
        native: {
          devices: [
            { id: "rx-v685-2b3c", name: "rx-v685-2b3c", ip: "192.168.1.20" },
            { name: "Küche", ip: "192.168.1.21" },
          ],
        },
      });
      await ctx.i.onReady();
      await flush();
      expect(listsOf(ctx.i).entered).toEqual([
        { id: "rx-v685-2b3c", name: "rx-v685-2b3c", ip: "192.168.1.20" },
        { id: "K_che", name: "K_che", ip: "192.168.1.21" },
      ]);
      const moved = ctx.i.objects.get("rx-v685-2b3c") as { common: { name: unknown }; native: Record<string, unknown> };
      expect(moved.common.name).toBe("Wohnzimmer");
      expect(moved.native.identity).toEqual({ serial: "0D6D2B3C", mac: null });
    });

    it("an empty table goes too — once, and the next start writes the settings no more", async () => {
      const ctx = setup({ entered: [] });
      ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { devices: [] } });
      await ctx.i.onReady();
      await flush();
      expect(settingsWrites(ctx)).toHaveLength(1);
      expect(
        (ctx.i.foreignObjects.get("system.adapter.yamaha.0")?.native as Record<string, unknown>).devices,
      ).toBeNull();
      const next = nextStart(ctx);
      await next.i.onReady();
      await flush();
      expect(settingsWrites(next)).toEqual([]);
    });

    it("the devices discovered.json remembers move into their objects — not the deleted ones, not a broken id", async () => {
      mocks.discoveredStore.file = [
        { id: "rx-v6a-2b3c", ip: "192.168.1.20", identity: { serial: "0A1B2B3C" } },
        { id: "wx-030-f504", ip: "192.168.1.21" },
        { id: "info", ip: "192.168.1.22" },
        { id: "a.b", ip: "192.168.1.23" },
      ];
      mocks.discoveredStore.excluded = [{ id: "wx-030-f504", ip: "192.168.1.21" }];
      const ctx = setup({ entered: [] });
      ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { devices: [] } });
      await ctx.i.onReady();
      await flush();
      expect(foundOf(ctx.i)).toEqual([{ id: "rx-v6a-2b3c", ip: "192.168.1.20", identity: { serial: "0A1B2B3C" } }]);
      // Not even an object: the reader above skips a nested id and the adapter's own channel.
      const written = (ctx.i as unknown as { extendObject: ReturnType<typeof vi.fn> }).extendObject.mock.calls
        .filter(([, patch]) => (patch as { native?: { found?: unknown } }).native?.found !== undefined)
        .map(([id]) => id as string);
      expect(written).toEqual(["rx-v6a-2b3c"]);
      // The file is read once and never written again: a return to 3.3.0 still finds it.
      expect(readDiscovered).toHaveBeenCalledTimes(1);
      const next = nextStart(ctx);
      await next.i.onReady();
      await flush();
      expect(readDiscovered).toHaveBeenCalledTimes(1);
      expect(next.calls.map(c => c.device.id)).toEqual(["rx-v6a-2b3c"]);
    });

    it("a discovered.json that cannot be read keeps the list in the settings, and no device tree goes", async () => {
      mocks.discoveredStore.fileUnreadable = true;
      const ctx = setup({ entered: [] });
      ctx.i.objects.set("wx-030-f504", { type: "device", common: {}, native: {} });
      ctx.i.objects.set("wx-030-f504.volume", { type: "state", common: {}, native: {} });
      ctx.i.foreignObjects.set("system.adapter.yamaha.0", {
        native: { devices: [{ name: "Living room", ip: "192.168.1.10" }] },
      });
      await ctx.i.onReady();
      await flush();
      expect(ctx.i.log.warn).toHaveBeenCalledWith(expect.stringContaining("discovered.json cannot be read"));
      expect(settingsWrites(ctx)).toEqual([]);
      expect(ctx.i.objects.has("wx-030-f504.volume")).toBe(true);
      // The rows stand in their objects already and run; the next start moves the rest.
      expect(ctx.calls.map(c => c.device.id)).toEqual(["Living_room"]);
    });

    it("an exclusion list that cannot be read keeps the list in the settings", async () => {
      mocks.discoveredStore.file = [{ id: "rx-v6a-2b3c", ip: "192.168.1.20" }];
      mocks.discoveredStore.excludedUnreadable = true;
      const ctx = setup({ entered: [] });
      ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { devices: [] } });
      await ctx.i.onReady();
      await flush();
      // A remembered device may be one the user deleted — it is not taken over blind.
      expect(foundOf(ctx.i)).toEqual([]);
      expect(settingsWrites(ctx)).toEqual([]);
    });

    it("a settings page saved after a delete on the card does not bring the device back", async () => {
      // Deleted on its card after the move: the exclusion names it and its tree is gone. A settings page opened before
      // the move saves the old list back.
      mocks.discoveredStore.excluded = [{ id: "rx-v685-2b3c", ip: "192.168.1.20", identity: { serial: "0D6D2B3C" } }];
      // A typed row 3.3.0 ran past an exclusion it could not lift: its tree stands, it moves in.
      mocks.discoveredStore.ignored = ["rx-v473"];
      const ctx = setup({ entered: [] });
      ctx.i.objects.set("rx-v473", { type: "device", common: { name: "rx-v473" }, native: {} });
      ctx.i.foreignObjects.set("system.adapter.yamaha.0", {
        native: {
          devices: [
            { id: "rx-v685-2b3c", name: "rx-v685-2b3c", ip: "192.168.1.20" },
            { id: "rx-v473", name: "rx-v473", ip: "192.168.1.30" },
          ],
        },
      });
      await ctx.i.onReady();
      await flush();
      expect(ctx.i.objects.has("rx-v685-2b3c")).toBe(false);
      expect(listsOf(ctx.i).entered).toEqual([{ id: "rx-v473", name: "rx-v473", ip: "192.168.1.30" }]);
      expect(settingsWrites(ctx)).toHaveLength(1);
      const next = nextStart(ctx);
      await next.i.onReady();
      await flush();
      expect(next.calls.map(c => c.device.id)).toEqual(["rx-v473"]);
    });

    it("a device object that cannot be written keeps the list in the settings — the next start moves it again", async () => {
      const ctx = setup({ entered: [] });
      ctx.i.extendObjectFail = new Error("objects db read-only");
      ctx.i.foreignObjects.set("system.adapter.yamaha.0", {
        native: { devices: [{ name: "Living room", ip: "192.168.1.10" }] },
      });
      await ctx.i.onReady();
      await flush();
      expect(ctx.i.log.warn).toHaveBeenCalledWith(
        expect.stringContaining("Living_room: could not move into its device object (objects db read-only)"),
      );
      expect(settingsWrites(ctx)).toEqual([]);
      const next = nextStart(ctx);
      await next.i.onReady();
      await flush();
      expect(listsOf(next.i).entered).toEqual([{ id: "Living_room", name: "Living_room", ip: "192.168.1.10" }]);
      expect(settingsWrites(next)).toHaveLength(1);
    });
  });

  it("folds the removed zones toggle into the multiroom group", async () => {
    const ctx = setup({ group_zones: true, group_multiroom: false });
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { group_zones: true, group_multiroom: false } });
    await ctx.i.onReady();
    await flush();
    // Users who had zones on but multiroom off would otherwise lose every zone
    // datapoint on the update.
    const native = ctx.i.foreignObjects.get("system.adapter.yamaha.0")?.native as Record<string, unknown>;
    expect(native.group_multiroom).toBe(true);
    expect(native.group_zones).toBeNull();
    const next = nextStart(ctx);
    expect(next.i.config.group_multiroom).toBe(true);
    expect("group_zones" in next.i.config).toBe(false);
  });

  it("puts every settings change of one start into one write", async () => {
    const ctx = setup({ entered: [], group_zones: true, group_multiroom: false });
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", {
      native: { devices: [], ip: "192.168.1.30", group_zones: true, group_multiroom: false, intervall: 30 },
    });
    await ctx.i.onReady();
    await flush();
    const writes = (
      ctx.i as unknown as { extendForeignObjectAsync: ReturnType<typeof vi.fn> }
    ).extendForeignObjectAsync.mock.calls.filter(call => call[0] === "system.adapter.yamaha.0");
    expect(writes).toHaveLength(1);
    expect(ctx.i.foreignObjects.get("system.adapter.yamaha.0")?.native).toMatchObject({
      devices: null,
      ip: null,
      group_multiroom: true,
      group_zones: null,
      intervall: null,
    });
  });

  it("leaves multiroom alone when zones were off", async () => {
    const ctx = setup({ group_zones: false, group_multiroom: false });
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { group_zones: false, group_multiroom: false } });
    await ctx.i.onReady();
    expect(ctx.i.config.group_multiroom).toBe(false);
    const native = ctx.i.foreignObjects.get("system.adapter.yamaha.0")?.native as Record<string, unknown>;
    expect(native.group_multiroom).toBe(false);
  });

  it("does not rewrite the instance object when the zones toggle was never there", async () => {
    const ctx = setup();
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { group_multiroom: true } });
    await ctx.i.onReady();
    // Writing an instance object's native RESTARTS the adapter. Running the
    // migration unconditionally would restart the instance on every single start.
    expect(
      (
        ctx.i as unknown as { extendForeignObjectAsync: ReturnType<typeof vi.fn> }
      ).extendForeignObjectAsync.mock.calls.filter(call => call[0] === "system.adapter.yamaha.0"),
    ).toEqual([]);
  });

  // Fleet standard "one interface" (check listen-port-declaration R9): the chosen interface lives in `bind`, the one key
  // the admin's port-conflict check reads.
  it("moves the chosen interface onto bind, in one write that ends the start", async () => {
    const ctx = setup({ devices: [], networkInterface: "10.0.0.5", bind: "0.0.0.0" });
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", {
      native: { devices: [], networkInterface: "10.0.0.5", bind: "0.0.0.0" },
    });
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls).toEqual([]);
    const native = ctx.i.foreignObjects.get("system.adapter.yamaha.0")?.native as Record<string, unknown>;
    expect(native.bind).toBe("10.0.0.5");
    expect(native.networkInterface).toBeNull();
  });

  it("an empty interface becomes 0.0.0.0, never an empty bind the admin skips", async () => {
    const ctx = setup({ devices: [], networkInterface: "", bind: "" });
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { devices: [], networkInterface: "", bind: "" } });
    await ctx.i.onReady();
    const native = ctx.i.foreignObjects.get("system.adapter.yamaha.0")?.native as Record<string, unknown>;
    expect(native.bind).toBe("0.0.0.0");
    expect(native.networkInterface).toBeNull();
  });
});

// 3.5.0 (krobi 2026-11-05 22:46, Werkbank round 170): the device manager writes the device objects, and writing one
// restarts nothing — the running set follows the list on its own.
describe("the running set follows the device list the device manager writes (3.5.0)", () => {
  /**
   * The writes of the instance object — each one restarts the instance (js-controller 7.2.2).
   *
   * @param ctx the start
   * @returns the writes
   */
  const settingsWrites = (ctx: Ctx): unknown[][] =>
    (
      ctx.i as unknown as { extendForeignObjectAsync: ReturnType<typeof vi.fn> }
    ).extendForeignObjectAsync.mock.calls.filter(call => call[0] === "system.adapter.yamaha.0");

  it("a device added in the card starts at once — no settings write, no restart", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    seedEntered(ctx.i, [{ name: "Kitchen", ip: "192.168.1.11" }]);
    await ctx.i.deviceListChanged(["Kitchen"]);
    await flush();
    expect(ctx.calls.map(c => c.device.id)).toEqual(["Living_room", "Kitchen"]);
    expect(settingsWrites(ctx)).toEqual([]);
    expect(ctx.i.restart).not.toHaveBeenCalled();
  });

  it("a device whose address the card changed reconnects there", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    seedEntered(ctx.i, [{ name: "Living room", ip: "192.168.1.20" }]);
    await ctx.i.deviceListChanged();
    await flush();
    expect(ctx.calls.at(-1)?.device).toMatchObject({ id: "Living_room", ip: "192.168.1.20" });
    expect(ctx.i.deviceRecords.get("Living_room")?.ip).toBe("192.168.1.20");
    expect(ctx.i.knownDeviceIps.has("192.168.1.10")).toBe(false);
    expect(ctx.i.log.info).toHaveBeenCalledWith(
      "Living_room: address changed from 192.168.1.10 to 192.168.1.20 — reconnecting it there",
    );
  });

  // Y-27: under "mixed" the search runs while no device is entered by hand — the list decides it, now at runtime too.
  it("the search turns on when the last entered device goes, and off again when one is entered", async () => {
    mocks.found = [{ id: "rx-v6a-2b3c", ip: "192.168.1.30" }];
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls.map(c => c.device.id)).toEqual(["Living_room"]);
    // The card deletes the entered device: the search turns on, and the remembered device starts.
    await ctx.i.removeDevice("Living_room");
    await ctx.i.deviceListChanged();
    await flush();
    expect(ctx.calls.map(c => c.device.id)).toEqual(["Living_room", "rx-v6a-2b3c"]);
    expect(mocks.listeners).toHaveLength(1);
    expect(mocks.discoverYamaha).toHaveBeenCalled();
    // One entered again: the search turns off, the found device stops — its objects stay.
    seedEntered(ctx.i, [{ name: "Kitchen", ip: "192.168.1.11" }]);
    await ctx.i.deviceListChanged(["Kitchen"]);
    await flush();
    expect(mocks.listeners[0].close).toHaveBeenCalled();
    expect([...ctx.i.deviceRecords.keys()]).toEqual(["Kitchen"]);
    expect(ctx.i.objects.has("rx-v6a-2b3c")).toBe(true);
    expect(foundOf(ctx.i).map(record => record.id)).toEqual(["rx-v6a-2b3c"]);
  });

  it("a remembered device starts the moment the search turns on, not when the search ends", async () => {
    mocks.found = [{ id: "rx-v6a-2b3c", ip: "192.168.1.30" }];
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    mocks.discoverYamaha.mockReturnValue(new Promise(() => undefined)); // a search still under way
    await ctx.i.removeDevice("Living_room");
    await ctx.i.deviceListChanged();
    await flush();
    expect(ctx.calls.map(c => c.device.id)).toEqual(["Living_room", "rx-v6a-2b3c"]);
  });

  it("a change the card makes while the start is still on its way is followed at the end of the start", async () => {
    const ctx = setup();
    const subscribe = (ctx.i as unknown as { subscribeStatesAsync: ReturnType<typeof vi.fn> }).subscribeStatesAsync;
    const real = subscribe.getMockImplementation() as (pattern: string) => Promise<void>;
    // After the start read the list, before its devices run: the card adds one.
    subscribe.mockImplementationOnce((pattern: string) => {
      seedEntered(ctx.i, [{ name: "Kitchen", ip: "192.168.1.11" }]);
      void ctx.i.deviceListChanged(["Kitchen"]);
      return real(pattern);
    });
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls.map(c => c.device.id)).toEqual(["Living_room", "Kitchen"]);
  });

  it("a tree that cannot be deleted is said, and the delete reports it", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    (ctx.i as unknown as { delObjectAsync: ReturnType<typeof vi.fn> }).delObjectAsync.mockRejectedValueOnce(
      new Error("objects db read-only"),
    );
    await expect(ctx.i.removeDevice("Living_room")).resolves.toBe(false);
    expect(ctx.i.log.warn).toHaveBeenCalledWith(
      expect.stringContaining('could not remove the object tree of "Living_room" (objects db read-only)'),
    );
    expect(listsOf(ctx.i).entered.map(row => row.id)).toEqual(["Living_room"]);
  });
});

describe("Yamaha stale-object cleanup", () => {
  it("removes the tree of a device that is no longer configured", async () => {
    const ctx = setup();
    ctx.i.objects.set("Old_device", { type: "device", common: {}, native: {} });
    ctx.i.objects.set("Old_device.info.connection", { type: "state", common: {}, native: {} });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.has("Old_device")).toBe(false);
    expect(ctx.i.objects.has("Old_device.info.connection")).toBe(false);
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("from a previous configuration"));
  });

  // An unreadable list is no proof a remembered device is gone (2026-10-02): the store once read as empty on any
  // failure, and the cleanup then deleted the whole tree of every found device that did not run.
  it("deletes no device tree when the device objects cannot be read", async () => {
    const ctx = setup();
    ctx.i.objects.set("Found_one", { type: "device", common: {}, native: { found: { ip: "192.168.1.99" } } });
    ctx.i.objects.set("Found_one.volume", { type: "state", common: {}, native: {} });
    ctx.i.getDevicesAsync.mockRejectedValue(new Error("objects db timeout"));
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.has("Found_one.volume")).toBe(true);
  });

  it("deletes no device tree when only the read of the found devices fails", async () => {
    const ctx = setup();
    ctx.i.objects.set("Found_one", { type: "device", common: {}, native: { found: { ip: "192.168.1.99" } } });
    ctx.i.objects.set("Found_one.volume", { type: "state", common: {}, native: {} });
    const start = ctx.i as unknown as { loadRemembered(): Promise<unknown> };
    const real = start.loadRemembered.bind(ctx.i);
    start.loadRemembered = () => {
      ctx.i.getDevicesAsync.mockRejectedValueOnce(new Error("objects db timeout"));
      return real();
    };
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls.map(c => c.device.id)).toEqual(["Living_room"]);
    expect(ctx.i.objects.has("Found_one.volume")).toBe(true);
  });

  it("the found entry of a deleted device leaves its object, the entry typed by hand stays", async () => {
    mocks.discoveredStore.excluded = [{ id: "Living_room", ip: "192.168.1.10" }];
    const ctx = setup();
    const stored = ctx.i.objects.get("Living_room") as { native: Record<string, unknown> };
    ctx.i.objects.set("Living_room", {
      ...stored,
      native: { ...stored.native, found: { ip: "192.168.1.10" } },
    });
    await ctx.i.onReady();
    await flush();
    const native = ctx.i.objects.get("Living_room")?.native as Record<string, unknown>;
    expect(native.found).toBeUndefined();
    expect(native.entered).toMatchObject({ ip: "192.168.1.10" });
  });

  // Review 2026-10-05, A2 (proof test store-guard-chain): with the table empty the start search read the broken store as
  // empty and WROTE its finds over it before the guard read it — the guard then saw a readable store, and the device in
  // deep standby lost its tree in the same start.
  it("found devices that cannot be read are not written over by the start search, and no remembered tree goes", async () => {
    mocks.discoverYamaha.mockResolvedValue([
      { ip: "10.0.0.5", name: "Wohnzimmer", model: "RX-V6A", identity: { serial: "0A1B2B3C" } },
    ]);
    const ctx = setup({ entered: [] });
    ctx.i.objects.set("wx-030-f504", { type: "device", common: {}, native: { found: { ip: "10.0.0.9" } } });
    ctx.i.objects.set("wx-030-f504.volume", { type: "state", common: {}, native: {} });
    ctx.i.getDevicesAsync.mockRejectedValue(new Error("objects db timeout"));
    await ctx.i.onReady();
    await flush();
    expect(foundOf(ctx.i)).toEqual([{ id: "wx-030-f504", ip: "10.0.0.9" }]);
    expect(ctx.i.objects.has("wx-030-f504.volume")).toBe(true);
    // The find runs all the same — it is only not remembered until the objects read again.
    expect(ctx.calls.map(c => c.device.ip)).toEqual(["10.0.0.5"]);
    expect(ctx.i.log.warn).toHaveBeenCalledWith(expect.stringContaining("the found devices' objects cannot be read"));
  });

  it("while the found devices cannot be read, a later search does not start a running found device a second time", async () => {
    const find = { ip: "10.0.0.5", name: "Wohnzimmer", model: "RX-V6A", identity: { serial: "0A1B2B3C" } };
    mocks.discoverYamaha.mockResolvedValue([find]);
    const ctx = setup({ entered: [] });
    ctx.i.getDevicesAsync.mockRejectedValue(new Error("objects db timeout"));
    await ctx.i.onReady();
    await flush();
    await ctx.i.discoverAdditionalDevices(ctx.i.pushReceiver);
    await flush();
    expect([...ctx.i.deviceRecords.keys()]).toEqual(["rx-v6a-2b3c"]);
    expect(ctx.calls.filter(c => c.device.ip === "10.0.0.5")).toHaveLength(1);
  });

  // Review 2026-10-05, A31 (proof test REVIEW I): the exclusion filter ran on the automatic path only — with the search
  // off, a deleted device a failed store write left behind was listed idle and kept its tree.
  it("a deleted device a failed write left in the store is neither idle nor kept when the search is off", async () => {
    mocks.found = [{ id: "deleted-one", ip: "192.168.1.40" }];
    mocks.discoveredStore.excluded = [{ id: "deleted-one", ip: "192.168.1.40" }];
    const ctx = setup({ discovery: "never" });
    ctx.i.objects.set("deleted-one", { type: "device", common: {}, native: {} });
    ctx.i.objects.set("deleted-one.info.connection", { type: "state", common: { write: false }, native: {} });
    await ctx.i.onReady();
    await flush();
    const lines = ctx.i.log.info.mock.calls.map(c => String(c[0]));
    expect(lines.some(line => line.includes("stay idle"))).toBe(false);
    expect(ctx.i.objects.has("deleted-one")).toBe(false);
    // And the store is brought back in step, whatever the search mode.
    expect(foundOf(ctx.i)).toEqual([]);
  });

  // Review 2026-10-05, A28: with excluded.json unreadable every earlier delete is unknown — a new find may be one of them.
  it("while the exclusion list cannot be read, the search takes no new device — a remembered one still moves", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    mocks.discoveredStore.excludedUnreadable = true;
    mocks.discoverYamaha.mockResolvedValue([
      { ip: "192.168.1.25", name: "RX-V685" },
      { ip: "192.168.1.30", name: "WX-030" },
    ]);
    const ctx = setup({ entered: [] }, { leftIps: ["192.168.1.20"] });
    await ctx.i.onReady();
    await flush();
    expect(foundOf(ctx.i)).toEqual([{ id: "RX-V685", ip: "192.168.1.25" }]);
    expect(ctx.calls.map(c => c.device.ip)).toEqual(["192.168.1.20", "192.168.1.25"]);
    expect(ctx.i.log.warn).toHaveBeenCalledWith(expect.stringContaining("excluded.json cannot be read"));
  });

  // A found device whose address a typed row took over does not run (the typed row owns the address), but it
  // is in the store — it is not gone, and its tree stays.
  it("keeps the tree of a found device whose address a typed row took over", async () => {
    mocks.found = [{ id: "Found_one", ip: "192.168.1.10" }];
    const ctx = setup({ discovery: "always" });
    ctx.i.objects.set("Found_one", { type: "device", common: {}, native: {} });
    ctx.i.objects.set("Found_one.volume", { type: "state", common: {}, native: {} });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.has("Found_one.volume")).toBe(true);
  });

  // 2.9.1: the device list and the discovery store are two stores, and only one of them was
  // consulted when the run decided what to delete. With the default search setting the first
  // hand-entered receiver silently took every found device's tree with it.
  it("keeps the tree of a remembered device that this run does not start, and says why", async () => {
    mocks.found = [{ id: "Found_one", ip: "192.168.1.99" }];
    const ctx = setup(); // one typed device + search "Automatic" => the search does not run
    ctx.i.objects.set("Found_one", { type: "device", common: {}, native: {} });
    ctx.i.objects.set("Found_one.volume", { type: "state", common: {}, native: {} });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.has("Found_one.volume")).toBe(true);
    expect(ctx.i.log.warn).toHaveBeenCalledWith(expect.stringContaining("Found_one"));
    expect(ctx.i.log.warn).toHaveBeenCalledWith(expect.stringContaining("set to Automatic"));
  });

  it("stamps the idle device disconnected instead of leaving last run's green", async () => {
    mocks.found = [{ id: "Found_one", ip: "192.168.1.99" }];
    const ctx = setup();
    for (const id of ["Found_one.info.connection", "Found_one.info.transports.ynca"]) {
      ctx.i.objects.set(id, { type: "state", common: {}, native: {} });
      ctx.i.states.set(id, { val: true, ack: true });
    }
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.states.get("Found_one.info.connection")?.val).toBe(false);
    expect(ctx.i.states.get("Found_one.info.transports.ynca")?.val).toBe(false);
  });

  it("creates nothing for an idle device whose tree is already gone", async () => {
    mocks.found = [{ id: "Found_one", ip: "192.168.1.99" }];
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    // No header, no orphan state: a device nobody starts must not be half-built by the stamp.
    expect(ctx.i.states.has("Found_one.info.connection")).toBe(false);
    expect(ctx.i.objects.has("Found_one.info.connection")).toBe(false);
  });

  it("reports the idle devices as a fact, not a problem, when the search is off on purpose", async () => {
    mocks.found = [{ id: "Found_one", ip: "192.168.1.99" }];
    const ctx = setup({ discovery: "never" });
    ctx.i.objects.set("Found_one.volume", { type: "state", common: {}, native: {} });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.has("Found_one.volume")).toBe(true);
    expect(ctx.i.log.info).toHaveBeenCalledWith(expect.stringContaining("stay idle"));
    expect(ctx.i.log.warn).not.toHaveBeenCalledWith(expect.stringContaining("Found_one"));
  });

  // The protection widens the DELETION only. An idle device is not written to at all this run,
  // so neither the rename cleanup nor a switched-off datapoint group may reach into its tree —
  // whatever is in there is settled the next time the device actually runs.
  it("leaves an idle device's tree completely untouched, renamed leftovers included", async () => {
    mocks.found = [{ id: "Found_one", ip: "192.168.1.99" }];
    const ctx = setup({ group_multiroom: false });
    ctx.i.objects.set("Found_one.actualVolume", { type: "state", common: {}, native: {} });
    ctx.i.objects.set("Found_one.multiroom.group.name", { type: "state", common: {}, native: {} });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.has("Found_one.actualVolume")).toBe(true);
    expect(ctx.i.objects.has("Found_one.multiroom.group.name")).toBe(true);
  });

  it("deletes the tree of a device the user removed on its card", async () => {
    mocks.found = []; // the delete took the record out of the store
    const ctx = setup();
    ctx.i.objects.set("Found_one", { type: "device", common: {}, native: {} });
    ctx.i.objects.set("Found_one.volume", { type: "state", common: {}, native: {} });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.has("Found_one.volume")).toBe(false);
  });

  it("keeps a configured device's tree even before it connects", async () => {
    const ctx = setup({ entered: [{ name: "Living room", ip: "192.168.1.10" }] }, { failIds: ["Living room"] });
    ctx.i.objects.set("Living_room.main.power", { type: "state", common: {}, native: {} });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.has("Living_room.main.power")).toBe(true);
  });

  it("removes the objects of a datapoint group the user switched off", async () => {
    const ctx = setup({ group_multiroom: false });
    ctx.i.objects.set("Living_room.multiroom.group.name", { type: "state", common: {}, native: {} });
    await ctx.i.onReady();
    await flush();
    // Turning a group off has to clean up its whole subtree — leftovers would keep
    // showing values that stopped updating.
    expect(ctx.i.objects.has("Living_room.multiroom.group.name")).toBe(false);
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("switched-off datapoint groups"));
  });

  it("says nothing when there was nothing to remove", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    for (const phrase of ["previous configuration", "renamed object", "switched-off datapoint groups"]) {
      expect(ctx.i.log.debug).not.toHaveBeenCalledWith(expect.stringContaining(phrase));
    }
  });

  it("keeps cleaning up when one object cannot be deleted", async () => {
    const ctx = setup();
    ctx.i.objects.set("Old_a", { type: "device", common: {}, native: {} });
    ctx.i.objects.set("Old_b", { type: "device", common: {}, native: {} });
    const del = (ctx.i as unknown as { delObjectAsync: ReturnType<typeof vi.fn> }).delObjectAsync;
    const real = del.getMockImplementation() as (id: string) => Promise<void>;
    del.mockImplementation(async (id: string) => {
      if (id === "Old_a") {
        throw new Error("already gone with its parent");
      }
      return real(id);
    });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.has("Old_b")).toBe(false);
    expect(ctx.calls).toHaveLength(1);
  });
});

describe("Yamaha datapoint balance in the log", () => {
  /**
   * Fire the settle timer the balance line waits on.
   *
   * @param ctx the test context
   * @param ctx.i Adapter internals with the mocked timer
   * @param ctx.i.setTimeout The mocked setTimeout whose 5 s call is fired
   */
  const settle = async (ctx: { i: { setTimeout: ReturnType<typeof vi.fn> } }): Promise<void> => {
    const call = ctx.i.setTimeout.mock.calls.filter(c => c[1] === 5000).at(-1);
    (call?.[0] as (() => void) | undefined)?.();
    // The settle callback awaits the orphan purge before logging the line.
    await flush();
  };

  /**
   * The adapter's real object-creation path, as a connected transport uses it.
   *
   * @param ctx the test context
   * @param ctx.calls Recorded attempt calls, the first carries the deps
   * @returns the upsert callback
   */
  const upsertOf = (ctx: {
    calls: Array<{ deps: Record<string, unknown> }>;
  }): ((id: string, def: unknown, settle?: boolean) => Promise<void>) =>
    ctx.calls[0].deps.upsertObject as (id: string, def: unknown, settle?: boolean) => Promise<void>;

  it("reports the datapoints a device brought into the tree", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const upsert = upsertOf(ctx);
    await upsert("Living_room.main.power", { type: "state", common: { name: "p" } });
    await upsert("Living_room.volume", { type: "state", common: { name: "v" } });
    await settle(ctx);
    expect(ctx.i.log.info).toHaveBeenCalledWith("Object tree updated: created 2 datapoint(s), removed 0 datapoint(s)");
  });

  it("stays silent on a restart that changed nothing", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room.main.power", { type: "state", common: {}, native: {} });
    await ctx.i.onReady();
    await flush();
    await upsertOf(ctx)("Living_room.main.power", { type: "state", common: { name: "p" } });
    await settle(ctx);
    // The datapoint already existed, so touching it again is not a change. Without the
    // start-up snapshot this would report the whole tree as new on every restart.
    expect(ctx.i.log.info).not.toHaveBeenCalledWith(expect.stringContaining("Object tree updated"));
  });

  it("counts a datapoint once, however often the tree touches it again", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const upsert = upsertOf(ctx);
    await upsert("Living_room.main.power", { type: "state", common: { name: "p" } });
    // Every state runs through extendObject again on a reconnect (the role/unit retrofit).
    await upsert("Living_room.main.power", { type: "state", common: { name: "p" } });
    await settle(ctx);
    expect(ctx.i.log.info).toHaveBeenCalledWith("Object tree updated: created 1 datapoint(s), removed 0 datapoint(s)");
  });

  it("puts removals and additions into one line", async () => {
    const ctx = setup();
    ctx.i.objects.set("Old_device", { type: "device", common: {}, native: {} });
    ctx.i.objects.set("Old_device.volume", { type: "state", common: {}, native: {} });
    await ctx.i.onReady();
    await flush();
    await upsertOf(ctx)("Living_room.main.power", { type: "state", common: { name: "p" } });
    await settle(ctx);
    // The user made ONE change, so they read ONE result — not a removal line now and an
    // addition line later.
    expect(ctx.i.log.info).toHaveBeenCalledWith("Object tree updated: created 1 datapoint(s), removed 1 datapoint(s)");
  });

  it("counts only datapoints, not the channels and device nodes around them", async () => {
    const ctx = setup();
    ctx.i.objects.set("Old_device", { type: "device", common: {}, native: {} });
    ctx.i.objects.set("Old_device.player", { type: "channel", common: {}, native: {} });
    ctx.i.objects.set("Old_device.player.volume", { type: "state", common: {}, native: {} });
    await ctx.i.onReady();
    await flush();
    await upsertOf(ctx)("Living_room.player", { type: "channel", common: { name: "c" } });
    await settle(ctx);
    // Three objects go and one arrives, but the user only ever counts datapoints.
    expect(ctx.i.log.info).toHaveBeenCalledWith("Object tree updated: created 0 datapoint(s), removed 1 datapoint(s)");
  });

  it("at the completion of a read-in, a shrinking dropdown loses its stale entries (#619)", async () => {
    const ctx = setup();
    // The object exists from an earlier version with the old, wider list — read at start.
    ctx.i.objects.set("Living_room.input", {
      type: "state",
      common: { name: "i", type: "string", states: { HDMI1: "HDMI1", Spotify: "Spotify" } },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    await upsertOf(ctx)(
      "Living_room.input",
      {
        type: "state",
        common: { name: "i", type: "string", states: { HDMI1: "HDMI1" } },
      },
      true,
    );
    const states = (ctx.i.objects.get("Living_room.input")?.common as { states: Record<string, string> }).states;
    expect(states).toEqual({ HDMI1: "HDMI1" });
  });

  // krobi 2026-10-02: a receiver that was read in keeps its tree — a transport that drops, comes back or answers
  // in standby takes nothing away. On 2026-10-01 a power cut left XML alone for 18 ms, and its definition without a
  // list emptied soundProgram, sleep, zone 2 sleep and Adaptive DRC.
  it("running, a shorter list or none at all takes nothing away, and a longer one adds", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room.soundProgram", {
      type: "state",
      common: { name: "p", type: "string", states: { Straight: "Straight", Jazz: "Jazz" } },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    const upsert = upsertOf(ctx);
    await upsert("Living_room.soundProgram", { type: "state", common: { name: "p", type: "string" } });
    await upsert("Living_room.soundProgram", {
      type: "state",
      common: { name: "p", type: "string", states: { Straight: "Straight" } },
    });
    expect(
      (ctx.i.objects.get("Living_room.soundProgram")?.common as { states: Record<string, string> }).states,
    ).toEqual({ Straight: "Straight", Jazz: "Jazz" });
    await upsert("Living_room.soundProgram", {
      type: "state",
      common: { name: "p", type: "string", states: { Straight: "Straight", Drama: "Drama" } },
    });
    expect(
      (ctx.i.objects.get("Living_room.soundProgram")?.common as { states: Record<string, string> }).states,
    ).toEqual({ Straight: "Straight", Jazz: "Jazz", Drama: "Drama" });
  });

  // krobi 2026-10-05: names the user gives in the receiver follow it while the adapter runs (liveLabels). A renamed
  // input reached the dropdown only after an adapter update, because only missing keys were added.
  it("running, a list of the receiver's names takes the new labels — and still loses no entry", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room.input", {
      type: "state",
      common: { name: "i", type: "string", role: "text", write: true, states: { HDMI1: "Apple TV", AV1: "Phono" } },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    const upsert = upsertOf(ctx);
    const extend = (ctx.i as unknown as { extendObject: ReturnType<typeof vi.fn> }).extendObject;
    extend.mockClear();
    await upsert("Living_room.input", {
      type: "state",
      liveLabels: true,
      common: { name: "x", type: "number", role: "level", write: false, states: { HDMI1: "Kino", HDMI2: "Konsole" } },
    });
    const common = ctx.i.objects.get("Living_room.input")?.common as Record<string, unknown>;
    expect(common.states).toEqual({ HDMI1: "Kino", AV1: "Phono", HDMI2: "Konsole" });
    // Type, role, write flag and name stay as they were.
    expect(common).toMatchObject({ name: "i", type: "string", role: "text", write: true });
    // Nothing changed — nothing written.
    extend.mockClear();
    await upsert("Living_room.input", {
      type: "state",
      liveLabels: true,
      common: { name: "x", type: "string", states: { HDMI1: "Kino" } },
    });
    expect(extend).not.toHaveBeenCalled();
  });

  it("running, a list WITHOUT live labels keeps the labels it has", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room.soundProgram", {
      type: "state",
      common: { name: "p", type: "string", states: { Straight: "Straight" } },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    await upsertOf(ctx)("Living_room.soundProgram", {
      type: "state",
      common: { name: "p", type: "string", states: { Straight: "Direct" } },
    });
    const states = (ctx.i.objects.get("Living_room.soundProgram")?.common as { states: Record<string, string> }).states;
    expect(states).toEqual({ Straight: "Straight" });
  });

  it("running, a folder or datapoint gains the explanation it does not carry yet — nothing else", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room.info", { type: "channel", common: { name: "Info" }, native: {} });
    await ctx.i.onReady();
    await flush();
    await upsertOf(ctx)("Living_room.info", { type: "channel", common: { name: "Information", desc: "What it is" } });
    const common = ctx.i.objects.get("Living_room.info")?.common as { name: unknown; desc: unknown };
    expect(common.desc).toBe("What it is");
    // The name stays the one the device header gave it.
    expect(common.name).not.toBe("Information");
  });

  it("running, a stored bound stays — only a missing one is added", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room.sound.bass", {
      type: "state",
      common: { name: "b", type: "number", min: -6, max: 6 },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    await upsertOf(ctx)("Living_room.sound.bass", {
      type: "state",
      common: { name: "b", type: "number", min: -12, max: 12, step: 0.5 },
    });
    const common = ctx.i.objects.get("Living_room.sound.bass")?.common as Record<string, unknown>;
    expect([common.min, common.max, common.step]).toEqual([-6, 6, 0.5]);
  });

  it("running, a datapoint whose stored object is no state gets no list", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room.input", { type: "channel", common: { name: "i" }, native: {} });
    await ctx.i.onReady();
    await flush();
    await upsertOf(ctx)("Living_room.input", {
      type: "state",
      common: { name: "i", type: "string", states: { HDMI1: "HDMI1" } },
    });
    expect((ctx.i.objects.get("Living_room.input")?.common as { states?: unknown }).states).toBeUndefined();
  });

  it("shows the handle a datapoint as it stands in the tree — from the start-up read", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room.sleep", { type: "state", common: { name: "s", type: "number" }, native: {} });
    await ctx.i.onReady();
    await flush();
    const existing = ctx.calls[0].deps.existing as (id: string) => unknown;
    expect(existing("sleep")).toEqual({ type: "state", common: { name: "s", type: "number" } });
    expect(existing("nothing.here")).toBeUndefined();
  });

  it("running, a list emptied by an earlier version comes back with the next definition that carries it", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room.sleep", {
      type: "state",
      common: { name: "s", type: "string", states: null },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    await upsertOf(ctx)("Living_room.sleep", {
      type: "state",
      common: { name: "s", type: "string", states: { Off: "Off", "30 min": "30 min" } },
    });
    // The labels come from the value table (system language); what matters here are the values.
    expect(
      Object.keys((ctx.i.objects.get("Living_room.sleep")?.common as { states: Record<string, string> }).states),
    ).toEqual(["Off", "30 min"]);
  });

  it("at the completion of a read-in, a datapoint that has no list any more loses the stored one", async () => {
    const ctx = setup();
    // Written by an earlier run with a list borrowed from another transport (live RX-V6A 2026-09-30).
    ctx.i.objects.set("Living_room.sleep", {
      type: "state",
      common: { name: "s", type: "string", states: { 0: "Off", 30: "30 min" } },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    await upsertOf(ctx)("Living_room.sleep", { type: "state", common: { name: "s", type: "string" } }, true);
    // The key goes, not `null`: the tree a fresh installation builds carries none (upgrade suite 2026-10-06).
    expect("states" in (ctx.i.objects.get("Living_room.sleep")?.common as object)).toBe(false);
  });

  // Upgrade suite 2026-10-06: `sleep` kept "min" after it became a dropdown, `adaptiveDrc` kept `states: null`.
  it("at the completion of a read-in, a unit, bounds and a list the new form lacks leave as keys", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room.sleep", {
      type: "state",
      common: { name: "s", type: "number", role: "level.timer.sleep", unit: "min", min: 0, max: 120, step: 30 },
      native: {},
    });
    ctx.i.objects.set("Living_room.sound.adaptiveDrc", {
      type: "state",
      common: { name: "d", type: "string", role: "state", states: { Off: "Off", Auto: "Auto" } },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    await upsertOf(ctx)(
      "Living_room.sleep",
      {
        type: "state",
        common: { name: "s", type: "string", role: "state", states: { Off: "Off", "30 min": "30 min" } },
      },
      true,
    );
    await upsertOf(ctx)(
      "Living_room.sound.adaptiveDrc",
      { type: "state", common: { name: "d", type: "boolean", role: "switch" } },
      true,
    );
    const sleep = ctx.i.objects.get("Living_room.sleep")?.common as Record<string, unknown>;
    expect(["unit", "min", "max", "step"].filter(key => key in sleep)).toEqual([]);
    const drc = ctx.i.objects.get("Living_room.sound.adaptiveDrc")?.common as Record<string, unknown>;
    expect([drc.type, drc.role, "states" in drc]).toEqual(["boolean", "switch", false]);
  });

  // Server test 2026-10-06 (Y-01): an update with the receiver switched off leaves the objects in their stored form
  // until the switched-on read — and the transports already report in the new one. That value waits.
  it("while a read-in is open, a value in another form than the stored object waits for the completion", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room.sound.adaptiveDrc", {
      type: "state",
      common: { name: "d", type: "string", role: "state", states: { Off: "Off", Auto: "Auto" } },
      native: {},
    });
    ctx.i.objects.set("Living_room.sound.bass", {
      type: "state",
      common: { name: "b", type: "number", role: "level", unit: "", min: -12, max: 12, step: 1 },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;
    const drc = { type: "state", common: { name: "d", type: "boolean", role: "switch", read: true, write: true } };
    const bass = {
      type: "state",
      common: { name: "b", type: "number", role: "level", unit: "dB", min: -6, max: 6, step: 0.5 },
    };
    await upsertOf(ctx)("Living_room.sound.adaptiveDrc", drc);
    await upsertOf(ctx)("Living_room.sound.bass", bass);
    setStateAck("Living_room.sound.adaptiveDrc", false);
    setStateAck("Living_room.sound.bass", -3.5);
    await flush();
    expect((ctx.i.objects.get("Living_room.sound.adaptiveDrc")?.common as { type: string }).type).toBe("string");
    expect(ctx.i.states.has("Living_room.sound.adaptiveDrc")).toBe(false);
    expect(ctx.i.states.has("Living_room.sound.bass")).toBe(false);

    // The switched-on read completes the read-in: the new form, then its value.
    await upsertOf(ctx)("Living_room.sound.adaptiveDrc", drc, true);
    await upsertOf(ctx)("Living_room.sound.bass", bass, true);
    setStateAck("Living_room.sound.adaptiveDrc", false);
    setStateAck("Living_room.sound.bass", -3.5);
    await flush();
    expect(ctx.i.states.get("Living_room.sound.adaptiveDrc")).toEqual({ val: false, ack: true });
    expect(ctx.i.states.get("Living_room.sound.bass")).toEqual({ val: -3.5, ack: true });
  });

  it("a value held back for its new form says so once, not on every report", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room.sound.adaptiveDrc", {
      type: "state",
      common: { name: "d", type: "string", role: "state", states: { Off: "Off", Auto: "Auto" } },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;
    await upsertOf(ctx)("Living_room.sound.adaptiveDrc", {
      type: "state",
      common: { name: "d", type: "boolean", role: "switch", read: true, write: true },
    });
    setStateAck("Living_room.sound.adaptiveDrc", false);
    setStateAck("Living_room.sound.adaptiveDrc", true);
    setStateAck("Living_room.sound.adaptiveDrc", false);
    await flush();
    const lines = ctx.i.log.debug.mock.calls.filter(c => String(c[0]).includes("value kept back"));
    expect(lines).toHaveLength(1);
  });

  it("a read-in that is complete holds back no value", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room.sound.bass", {
      type: "state",
      common: { name: "b", type: "number", role: "level", unit: "dB", min: -6, max: 6, step: 0.5 },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    const profile = ctx.i.profiles.get("Living_room") as unknown as {
      tree: { settledVersion?: string };
      setTree(tree: object): void;
    };
    profile.setTree({ ...profile.tree, settledVersion: (ctx.i as unknown as { version: string }).version });
    // A read that declares other bounds (a zone answering less) is no reason to keep the value back.
    await upsertOf(ctx)("Living_room.sound.bass", {
      type: "state",
      common: { name: "b", type: "number", role: "level", unit: "dB", min: -3, max: 3, step: 0.5 },
    });
    (ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void)("Living_room.sound.bass", -1);
    await flush();
    expect(ctx.i.states.get("Living_room.sound.bass")).toEqual({ val: -1, ack: true });
  });

  it("an unchanged or growing dropdown is written once, without the clearing write", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room.input", {
      type: "state",
      common: { name: "i", type: "string", states: { HDMI1: "HDMI1" } },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    const extend = (ctx.i as unknown as { extendObject: ReturnType<typeof vi.fn> }).extendObject;
    const before = extend.mock.calls.length;
    await upsertOf(ctx)("Living_room.input", {
      type: "state",
      common: { name: "i", type: "string", states: { HDMI1: "HDMI1", AV1: "AV1" } },
    });
    expect(extend.mock.calls.length - before).toBe(1);
    expect((ctx.i.objects.get("Living_room.input")?.common as { states: Record<string, string> }).states).toEqual({
      HDMI1: "HDMI1",
      AV1: "AV1",
    });
  });

  it("a dropdown shrunk twice in one run clears against what was last written, not against the start", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const upsert = upsertOf(ctx);
    await upsert(
      "Living_room.input",
      {
        type: "state",
        common: { name: "i", type: "string", states: { HDMI1: "HDMI1", AV1: "AV1", Spotify: "Spotify" } },
      },
      true,
    );
    await upsert(
      "Living_room.input",
      {
        type: "state",
        common: { name: "i", type: "string", states: { HDMI1: "HDMI1" } },
      },
      true,
    );
    expect((ctx.i.objects.get("Living_room.input")?.common as { states: Record<string, string> }).states).toEqual({
      HDMI1: "HDMI1",
    });
  });
});

describe("Yamaha bounds an update no longer declares", () => {
  // `extendObject` MERGES, so a `min`/`max` an older version wrote outlives the definition that
  // put it there — and unlike a dropdown a bound has no neutral value to overwrite it with: a
  // written `null` stays in the object and js-controller's range check reads it as 0. Measured on
  // `tuner.frequency`, whose FM-only envelope had to go once a DAB receiver reported 180064 kHz.
  // The key therefore leaves by ONE `setForeignObject` write of a copy without it.
  it("drops a bound the new definition no longer carries, keeping the rest of the object", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room.tuner.frequency", {
      type: "state",
      // `smartName` stands for everything only the STORED object carries — the repair writes a
      // COPY of what it read, so a field the new definition does not mention rides along.
      common: { name: "f", type: "number", unit: "kHz", min: 87500, max: 108000, smartName: "Radio" },
      native: { learned: true },
    });
    await ctx.i.onReady();
    await flush();
    const upsert = ctx.calls[0].deps.upsertObject as (id: string, def: unknown, settle?: boolean) => Promise<void>;
    const deleted = (ctx.i as unknown as { delObjectAsync: ReturnType<typeof vi.fn> }).delObjectAsync;
    const before = deleted.mock.calls.filter(c => String(c[0]).includes("tuner.frequency")).length;

    // Running, a definition without the bounds takes nothing away (2026-10-02).
    await upsert("Living_room.tuner.frequency", {
      type: "state",
      common: { name: "f", type: "number", unit: "kHz", role: "level", read: true, write: true },
    });
    expect((ctx.i.objects.get("Living_room.tuner.frequency")?.common as Record<string, unknown>).max).toBe(108000);

    // The completion of a read-in drops them.
    await upsert(
      "Living_room.tuner.frequency",
      {
        type: "state",
        common: { name: "f", type: "number", unit: "kHz", role: "level", read: true, write: true },
      },
      true,
    );

    const stored = ctx.i.objects.get("Living_room.tuner.frequency") as Record<string, unknown>;
    const common = stored.common as Record<string, unknown>;
    expect("min" in common, "min still declared").toBe(false);
    expect("max" in common, "max still declared").toBe(false);
    // ONE write of a copy, never a delete: `delObject` would drop the state's value and strip the
    // id out of every enum — the user's room and function assignments — and nothing a re-create
    // writes brings those back (fleet rule, krobi 2026-09-12).
    expect(
      deleted.mock.calls.filter(c => String(c[0]).includes("tuner.frequency")).length,
      "the object was deleted instead of rewritten",
    ).toBe(before);
    expect(common.smartName).toBe("Radio");
    expect(common.unit).toBe("kHz");
    expect(stored.native).toEqual({ learned: true });

    // And the snapshot moves on with the WRITE: a second upsert of the same definition must
    // find nothing left to drop. Without that the repair reads and rewrites the object on
    // every single upsert of that datapoint, for the life of the instance.
    const wrote = (ctx.i as unknown as { setForeignObject: ReturnType<typeof vi.fn> }).setForeignObject;
    const calls = wrote.mock.calls.length;
    await upsert(
      "Living_room.tuner.frequency",
      {
        type: "state",
        common: { name: "f", type: "number", unit: "kHz", role: "level", read: true, write: true },
      },
      true,
    );
    expect(wrote.mock.calls.length, "the bound repair ran a second time").toBe(calls);
  });

  it("leaves the snapshot on the OLD bounds when the rewrite fails", async () => {
    // Remembering bounds that never reached the database would make the next run believe the
    // removal happened — the stale bound would then sit in the object for good, and every
    // value beyond it draws a js-controller warning.
    const ctx = setup();
    ctx.i.objects.set("Living_room.tuner.frequency", {
      type: "state",
      common: { name: "f", type: "number", unit: "kHz", min: 87500, max: 108000 },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    const upsert = ctx.calls[0].deps.upsertObject as (id: string, def: unknown, settle?: boolean) => Promise<void>;
    const wrote = (ctx.i as unknown as { setForeignObject: ReturnType<typeof vi.fn> }).setForeignObject;
    wrote.mockRejectedValueOnce(new Error("objects db read-only"));
    const shrunk = {
      type: "state" as const,
      common: { name: "f", type: "number", unit: "kHz", role: "level", read: true, write: true },
    };

    await upsert("Living_room.tuner.frequency", shrunk, true);
    const after = wrote.mock.calls.length;
    await upsert("Living_room.tuner.frequency", shrunk, true);

    expect(wrote.mock.calls.length, "the failed repair was never retried").toBe(after + 1);
  });

  it("leaves an object alone when the new definition still declares its bounds", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room.volume", {
      type: "state",
      common: { name: "v", type: "number", min: -80.5, max: 0, step: 0.5, unit: "dB" },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    const upsert = ctx.calls[0].deps.upsertObject as (id: string, def: unknown) => Promise<void>;
    const deleted = (ctx.i as unknown as { delObjectAsync: ReturnType<typeof vi.fn> }).delObjectAsync;
    const before = deleted.mock.calls.length;

    await upsert("Living_room.volume", {
      type: "state",
      common: {
        name: "v",
        type: "number",
        role: "level.volume",
        write: true,
        min: -80.5,
        max: 0,
        step: 0.5,
        unit: "dB",
      },
    });

    // No delete, no churn: the repair costs a read and a rewrite and must only ever run when a
    // bound REALLY disappeared.
    expect(deleted.mock.calls.length).toBe(before);
    expect((ctx.i.objects.get("Living_room.volume")?.common as Record<string, unknown>).max).toBe(0);
  });
});

describe("Yamaha volume as 0…100 % (the one switch)", () => {
  /** The scale a MusicCast receiver's main zone declares once the raw range is read on it. */
  const dbVolume = {
    type: "state",
    common: { type: "number", role: "level.volume", write: true, min: -80.5, max: 0, step: 0.5, unit: "dB" },
  };

  /**
   * Percent on for every device, the way an instance upgraded from 2.8.0 arrives: the switch is
   * on the INSTANCE object; the first start writes it down at every device object and drops it (one
   * settings write, the start ends) — the start after it is the one that runs the devices.
   *
   * @param config extra native config fields for this run
   * @returns the start after the hand-over, not yet run
   */
  async function percentFromUpgrade(config: Record<string, unknown> = {}): Promise<Ctx> {
    const first = setup(config);
    first.i.foreignObjects.set("system.adapter.yamaha.0", { native: { volumeAsPercent: true } });
    await first.i.onReady();
    await flush();
    return nextStart(first);
  }

  // The switch is per DEVICE since 2.9.0, and it reaches every zone of that device — one that
  // reached only the main zone would rebuild the mixed tree 2.8.0 removed.
  it("reaches every zone of every device", async () => {
    const ctx = await percentFromUpgrade({
      entered: [
        { name: "Living room", ip: "192.168.1.10" },
        { name: "Kitchen", ip: "192.168.1.11" },
      ],
    });
    await ctx.i.onReady();
    await flush();

    for (const [index, device] of ["Living_room", "Kitchen"].entries()) {
      const upsert = ctx.calls[index].deps.upsertObject as (id: string, def: unknown) => Promise<void>;
      for (const id of ["volume", "multiroom.zone2.volume", "multiroom.zone3.volume", "multiroom.zone4.volume"]) {
        await upsert(`${device}.${id}`, dbVolume);
        const common = ctx.i.objects.get(`${device}.${id}`)?.common as Record<string, unknown>;
        expect(common.min, `${device}.${id}`).toBe(0);
        expect(common.max, `${device}.${id}`).toBe(100);
        expect(common.unit, `${device}.${id}`).toBe("%");
      }
    }
  });

  // Off is the default and the honest setting: the datapoint carries what the device shows.
  it("leaves the device's own scale alone while the switch is off", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const upsert = ctx.calls[0].deps.upsertObject as (id: string, def: unknown) => Promise<void>;

    await upsert("Living_room.volume", dbVolume);
    const common = ctx.i.objects.get("Living_room.volume")?.common as Record<string, unknown>;
    expect(common.max).toBe(0);
    expect(common.unit).toBe("dB");
  });

  // Rule D19 of the fleet (krobi 2026-10-29): the name is qualified where every definition is written, so a zone's
  // datapoint never shares its name with the main zone's on any protocol. The id stays, a channel keeps its name.
  it("writes a zone's datapoint with its zone in the name and leaves the main zone's and a channel's alone", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const upsert = ctx.calls[0].deps.upsertObject as (id: string, def: unknown) => Promise<void>;
    const mute = { type: "boolean", role: "media.mute", read: true, write: true };

    await upsert("Living_room.mute", { type: "state", common: { ...mute, name: { en: "Mute", de: "Stumm" } } });
    await upsert("Living_room.multiroom.zone2", { type: "channel", common: { name: { en: "Zone 2", de: "Zone 2" } } });
    await upsert("Living_room.multiroom.zone2.mute", {
      type: "state",
      common: { ...mute, name: { en: "Mute", de: "Stumm" } },
    });

    const nameOf = (id: string): Record<string, string> =>
      (ctx.i.objects.get(id)?.common as { name: Record<string, string> }).name;
    expect(nameOf("Living_room.mute")).toMatchObject({ en: "Mute", de: "Stumm" });
    expect(nameOf("Living_room.multiroom.zone2.mute")).toMatchObject({ en: "Zone 2 Mute", de: "Zone 2 Stumm" });
    expect(nameOf("Living_room.multiroom.zone2")).toMatchObject({ en: "Zone 2", de: "Zone 2" });
  });

  it("converts a device report into percent and a user write back", async () => {
    const ctx = await percentFromUpgrade();
    await ctx.i.onReady();
    await flush();
    const deps = ctx.calls[0].deps;
    const upsert = deps.upsertObject as (id: string, def: unknown) => Promise<void>;
    const setStateAck = deps.setStateAck as (id: string, value: unknown) => void;
    await upsert("Living_room.volume", dbVolume);

    // -40 dB sits 40.5 of the 80.5 dB the receiver accepts above its floor: 50.31 %, which the
    // percent grid carries as 50.5. Writing that back lands on -39.85 and snaps to the receiver's
    // own half-decibel grid at -40 — the value it reported, which is what makes the mode usable.
    setStateAck("Living_room.volume", -40);
    expect(ctx.i.states.get("Living_room.volume")).toEqual({ val: 50.5, ack: true });

    ctx.i.onStateChange("yamaha.0.Living_room.volume", { val: 50.5, ack: false });
    expect(ctx.handles[0].changes).toEqual([{ id: "Living_room.volume", ack: false, value: -40 }]);
  });

  // A VIS input or MQTT hands the number over as TEXT. Passed on unconverted, "50" reached a
  // MusicCast speaker as its raw step 50 — 83 % of a 0…60 scale (audit 2026-09-24, D1).
  it("converts a number written as text like the number, and drops what is no number", async () => {
    const ctx = await percentFromUpgrade();
    await ctx.i.onReady();
    await flush();
    const upsert = ctx.calls[0].deps.upsertObject as (id: string, def: unknown) => Promise<void>;
    await upsert("Living_room.volume", dbVolume);

    ctx.i.onStateChange("yamaha.0.Living_room.volume", { val: "50.5", ack: false });
    ctx.i.onStateChange("yamaha.0.Living_room.volume", { val: "loud", ack: false });
    ctx.i.onStateChange("yamaha.0.Living_room.volume", { val: false, ack: false });
    expect(ctx.handles[0].changes).toEqual([{ id: "Living_room.volume", ack: false, value: -40 }]);
  });

  // The adapter subscribes to its own namespace, so every value it acks comes straight back as an
  // ACKED change. Converting that one too would read the percent as decibels and walk the value
  // down the scale on every single poll.
  it("does not convert its own acked echo", async () => {
    const ctx = await percentFromUpgrade();
    await ctx.i.onReady();
    await flush();
    const upsert = ctx.calls[0].deps.upsertObject as (id: string, def: unknown) => Promise<void>;
    await upsert("Living_room.volume", dbVolume);

    ctx.i.onStateChange("yamaha.0.Living_room.volume", { val: 50.5, ack: true });
    expect(ctx.handles[0].changes).toEqual([{ id: "Living_room.volume", ack: true, value: 50.5 }]);
  });

  // Every other datapoint carrying "volume" is a different quantity on a different scale.
  it("touches no other volume-named datapoint", async () => {
    const ctx = await percentFromUpgrade();
    await ctx.i.onReady();
    await flush();
    const deps = ctx.calls[0].deps;
    const upsert = deps.upsertObject as (id: string, def: unknown) => Promise<void>;
    const setStateAck = deps.setStateAck as (id: string, value: unknown) => void;

    await upsert("Living_room.advanced.maxVolume", dbVolume);
    setStateAck("Living_room.advanced.maxVolume", -40);
    const common = ctx.i.objects.get("Living_room.advanced.maxVolume")?.common as Record<string, unknown>;
    expect(common.unit).toBe("dB");
    expect(ctx.i.states.get("Living_room.advanced.maxVolume")).toEqual({ val: -40, ack: true });
  });

  // A re-coordination can hand the same datapoint a definition WITHOUT bounds — a transport
  // dropping out, a device answering less than it did. The remembered scale has to go with it:
  // converting against ends the current definition no longer carries would be a number the
  // datapoint does not claim.
  it("forgets a scale the datapoint no longer declares", async () => {
    const ctx = await percentFromUpgrade();
    await ctx.i.onReady();
    await flush();
    const deps = ctx.calls[0].deps;
    const upsert = deps.upsertObject as (id: string, def: unknown) => Promise<void>;
    const setStateAck = deps.setStateAck as (id: string, value: unknown) => void;

    await upsert("Living_room.volume", dbVolume);
    setStateAck("Living_room.volume", -40);
    expect(ctx.i.states.get("Living_room.volume")).toEqual({ val: 50.5, ack: true });

    await upsert("Living_room.volume", { type: "state", common: { type: "number", role: "level.volume" } });
    setStateAck("Living_room.volume", -40);
    expect(ctx.i.states.get("Living_room.volume")).toEqual({ val: -40, ack: true });
  });

  // A range the device never declared gives percent nothing to mean. The datapoint keeps the
  // device's own scale rather than carrying a number derived from invented ends.
  it("keeps the device's scale where no range is declared", async () => {
    const ctx = await percentFromUpgrade();
    await ctx.i.onReady();
    await flush();
    const deps = ctx.calls[0].deps;
    const upsert = deps.upsertObject as (id: string, def: unknown) => Promise<void>;
    const setStateAck = deps.setStateAck as (id: string, value: unknown) => void;

    await upsert("Living_room.volume", { type: "state", common: { type: "number", role: "level.volume" } });
    setStateAck("Living_room.volume", 42);
    const common = ctx.i.objects.get("Living_room.volume")?.common as Record<string, unknown>;
    expect(common.max).toBeUndefined();
    expect(ctx.i.states.get("Living_room.volume")).toEqual({ val: 42, ack: true });
  });
});

describe("Yamaha search warnings and the remembered model (audit 2026-09-24, A15/A22)", () => {
  // Repeated every five minutes while a device is offline: said once, then only at debug.
  it("warns about a find at a taken address once, then at debug", async () => {
    // Another receiver answering at the address a remembered one holds: its find is skipped, and said so.
    mocks.found = [{ id: "Living", ip: "192.168.1.10", identity: { serial: "0A0A0A0A" } }];
    mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.10", name: "Living", identity: { serial: "0E897553" } }]);
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    await ctx.i.discoverAdditionalDevices(ctx.i.pushReceiver);
    await flush();
    const warns = ctx.i.log.warn.mock.calls.filter(c => String(c[0]).includes("its address belongs to device"));
    expect(warns).toHaveLength(1);
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("its address belongs to device"));
  });

  // A discovery-schema bump empties the capability profile; the model the orphan match needs stays
  // in native.model next to the identity.
  it("remembers the model from native.model when the profile is empty", async () => {
    const ctx = setup({ entered: [{ name: "192.168.1.10", ip: "192.168.1.10" }] });
    ctx.i.objects.set("192_168_1_10", { type: "device", common: {}, native: { model: "RX-V685" } });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.rememberedModelOf("192_168_1_10")).toBe("RX-V685");
  });

  it("stores a reported model in native.model", async () => {
    const ctx = setup({ entered: [{ name: "Living room", ip: "192.168.1.10" }] });
    await ctx.i.onReady();
    await flush();
    (ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void)("Living_room.info.model", "RX-A2070");
    for (const call of ctx.i.setTimeout.mock.calls.filter(c => c[1] === 4500)) {
      (call[0] as () => void)();
    }
    await flush();
    expect((ctx.i.objects.get("Living_room")?.native as Record<string, unknown>).model).toBe("RX-A2070");
  });
});

describe("Yamaha written definitions per device (audit 2026-09-24, A14)", () => {
  // Shared across connection attempts, so a device that comes back writes only what changed —
  // and forgotten on every delete, or an object built again after a purge would be skipped.
  it("hands every attempt of a device the same map and forgets it when an object of the device is deleted", async () => {
    const ctx = setup({ entered: [{ name: "Living room", ip: "192.168.1.10" }] });
    await ctx.i.onReady();
    await flush();
    const map = ctx.calls[0].deps.writtenObjects as unknown as Map<string, string>;
    expect(map).toBe(ctx.i.writtenObjects.get("Living_room"));
    map.set("volume", "{}");
    ctx.i.forgetWritten("yamaha.0.Living_room.volume");
    expect(map.size).toBe(0);
  });
});

describe("Yamaha transport plumbing", () => {
  it("gates object creation and values on the datapoint group", async () => {
    const ctx = setup({ group_multiroom: false });
    await ctx.i.onReady();
    await flush();
    const deps = ctx.calls[0].deps;
    const upsert = deps.upsertObject as (id: string, def: unknown) => Promise<void>;
    const setStateAck = deps.setStateAck as (id: string, value: unknown) => void;

    await upsert("Living_room.multiroom.group.name", { type: "state", common: { name: "n" } });
    setStateAck("Living_room.multiroom.group.name", "x");
    // A switched-off group must seed neither an object nor an orphan value.
    expect(ctx.i.objects.has("Living_room.multiroom.group.name")).toBe(false);
    expect(ctx.i.states.has("Living_room.multiroom.group.name")).toBe(false);

    await upsert("Living_room.main.power", { type: "state", common: { name: "p" } });
    setStateAck("Living_room.main.power", true);
    expect(ctx.i.objects.has("Living_room.main.power")).toBe(true);
    expect(ctx.i.states.get("Living_room.main.power")).toEqual({ val: true, ack: true });
  });

  it("paints the device-class silhouette once the model is reported", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;

    setStateAck("Living_room.info.model", "YSP-1600");
    await flush();
    const icon = (ctx.i.objects.get("Living_room")?.common as { icon?: string }).icon;
    expect(icon).toMatch(/^data:image\/svg\+xml;base64,/);

    const extend = (ctx.i as unknown as { extendObject: ReturnType<typeof vi.fn> }).extendObject;
    const before = extend.mock.calls.length;
    setStateAck("Living_room.info.model", "YSP-1600");
    await flush();
    // The model is reported on every reconnect; re-writing the object each time
    // churns the object DB for nothing.
    expect(extend.mock.calls.length).toBe(before);
  });

  it("does not read an empty or non-string model report as a model", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;
    const extend = (ctx.i as unknown as { extendObject: ReturnType<typeof vi.fn> }).extendObject;
    const before = extend.mock.calls.length;
    setStateAck("Living_room.info.model", "");
    setStateAck("Living_room.info.model", 42);
    await flush();
    // Neither report is a model, so neither the icon nor the name is touched — the node
    // keeps the default silhouette it was seeded with when it was created.
    expect(extend.mock.calls.length).toBe(before);
    expect((ctx.i.objects.get("Living_room")?.common as { icon?: string }).icon).toBe(iconForModel(undefined));
  });

  it("replaces the placeholder name (the device id) with the reported model", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;
    // Fresh from the start the node is called by its id — the adapter's own placeholder.
    expect((ctx.i.objects.get("Living_room")?.common as { name?: string }).name).toBe("Living_room");
    setStateAck("Living_room.info.model", "RX-V481");
    await flushPatches(ctx);
    expect((ctx.i.objects.get("Living_room")?.common as { name?: string }).name).toBe("RX-V481");
  });

  it("prefers the name the device reports over its model", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const deps = ctx.calls[0].deps as unknown as {
      setStateAck: (id: string, value: unknown) => void;
      onDeviceName?: (name: string) => void;
    };
    deps.setStateAck("Living_room.info.model", "RX-V481");
    await flush();
    deps.onDeviceName?.("Wohnzimmer");
    await flushPatches(ctx);
    expect((ctx.i.objects.get("Living_room")?.common as { name?: string }).name).toBe("Wohnzimmer");

    // And a later model report does not drag it back to the model designation.
    deps.setStateAck("Living_room.info.model", "RX-V481");
    await flushPatches(ctx);
    expect((ctx.i.objects.get("Living_room")?.common as { name?: string }).name).toBe("Wohnzimmer");
  });

  it("never overwrites a name the user typed", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const node = ctx.i.objects.get("Living_room") as { common: { name?: string } };
    node.common.name = "AVR Küche";
    const deps = ctx.calls[0].deps as unknown as {
      setStateAck: (id: string, value: unknown) => void;
      onDeviceName?: (name: string) => void;
    };
    deps.setStateAck("Living_room.info.model", "RX-V481");
    deps.onDeviceName?.("Wohnzimmer");
    await flush();
    expect((ctx.i.objects.get("Living_room")?.common as { name?: string }).name).toBe("AVR Küche");
  });

  it("never overwrites a multilingual name the user gave the device object", async () => {
    // A name edited in the Admin can be a translation object; until 2.10.0 anything that was
    // not a string counted as the adapter's own placeholder and was replaced.
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const node = ctx.i.objects.get("Living_room") as { common: { name?: unknown } };
    node.common.name = { en: "Kitchen AVR", de: "AVR Küche" };
    const deps = ctx.calls[0].deps as unknown as {
      setStateAck: (id: string, value: unknown) => void;
      onDeviceName?: (name: string) => void;
    };
    deps.setStateAck("Living_room.info.model", "RX-V481");
    deps.onDeviceName?.("Wohnzimmer");
    await flush();
    expect((ctx.i.objects.get("Living_room")?.common as { name?: unknown }).name).toEqual({
      en: "Kitchen AVR",
      de: "AVR Küche",
    });
  });

  it("seeds a device node with the default silhouette before any model is known", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    // Without this an upgraded instance shows a device with no symbol at all until the
    // first model report, and a device that never answers keeps showing none.
    expect((ctx.i.objects.get("Living_room")?.common as { icon?: string }).icon).toBe(iconForModel(undefined));
  });

  it("replaces an older adapter's drawing on an OFFLINE device with the pictogram of its remembered model", async () => {
    // krobi's receiver was off during the 2.10.0 update: its device object carried the 2.9.x icon
    // (fixed colour, <rect> body — invisible in the dark themes) and no model report was coming.
    // The capability profile knows the model even so.
    const oldIcon = `data:image/svg+xml;base64,${Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="2" y="7"/></svg>',
    ).toString("base64")}`;
    const ctx = setup({}, { failIds: ["Living_room"] });
    ctx.i.objects.set("Living_room", {
      type: "device",
      common: { name: "Living room", icon: oldIcon },
      native: {
        capabilityProfile: JSON.stringify({
          schema: 3,
          adapterVersion: "2.9.2",
          learnedAt: "2026-09-11T16:15:58.609Z",
          identity: { ynca: { model: "YSP-1600", firmware: "1.0" } },
          memory: { yncaCapabilities: { model: "YSP-1600", firmware: "1.0", subunits: {} } },
        }),
      },
    });
    await ctx.i.onReady();
    await flush();
    expect((ctx.i.objects.get("Living_room")?.common as { icon?: string }).icon).toBe(DEVICE_TYPE_ICONS.soundbar);
  });

  it("draws an OFFLINE device with the pictogram of the model its profile file remembers", async () => {
    const oldIcon = `data:image/svg+xml;base64,${Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="2" y="7"/></svg>',
    ).toString("base64")}`;
    const ctx = setup({}, { failIds: ["Living_room"] });
    writeFileSync(
      join(dataDirs.dir, "profiles.json"),
      JSON.stringify({
        Living_room: {
          schema: DISCOVERY_SCHEMA,
          memory: { yncaCapabilities: { model: "YSP-1600", firmware: "1.0", subunits: {} } },
        },
      }),
    );
    ctx.i.objects.set("Living_room", { type: "device", common: { name: "Living room", icon: oldIcon }, native: {} });
    await ctx.i.onReady();
    await flush();
    expect((ctx.i.objects.get("Living_room")?.common as { icon?: string }).icon).toBe(DEVICE_TYPE_ICONS.soundbar);
  });

  it("leaves a current pictogram alone at start and does not rewrite it on the model report", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room", {
      type: "device",
      common: { name: "Living room", icon: DEVICE_TYPE_ICONS.avReceiver },
      native: {},
    });
    const extendObject = (ctx.i as unknown as { extendObject: ReturnType<typeof vi.fn> }).extendObject;
    await ctx.i.onReady();
    await flush();
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;
    setStateAck("Living_room.info.model", "RX-V6A");
    await flush();
    const iconWrites = extendObject.mock.calls.filter(
      c => c[0] === "Living_room" && (c[1] as { common?: { icon?: unknown } }).common?.icon !== undefined,
    );
    expect(iconWrites).toEqual([]);
    expect((ctx.i.objects.get("Living_room")?.common as { icon?: string }).icon).toBe(DEVICE_TYPE_ICONS.avReceiver);
  });

  it("hands the attempt the shared push receiver and the other devices' IPs", async () => {
    const ctx = setup({
      entered: [
        { name: "A", ip: "192.168.1.10" },
        { name: "B", ip: "192.168.1.11" },
      ],
    });
    await ctx.i.onReady();
    await flush();
    // The IP set is how a multiroom client is resolved back to a configured device.
    expect([...ctx.calls[0].deps.knownDeviceIps]).toEqual(["192.168.1.10", "192.168.1.11"]);
    expect(mocks.pushReceivers).toHaveLength(1);
    expect(mocks.pushReceivers[0].start).toHaveBeenCalledTimes(1);

    const register = ctx.calls[0].deps.registerPush as (ip: string, cb: () => void) => unknown;
    register("192.168.1.10", () => undefined);
    expect(mocks.pushReceivers[0].registered).toEqual(["192.168.1.10"]);
  });

  // Fleet suite D9 (2026-10-22): 130 of 130 buttons stayed true — a press the device took falls back to false, ack.
  it("sets a pressed button back to false once the handle reports the press taken", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const { device, deps } = ctx.calls[0];
    (deps.confirmPress as (id: string) => void)("player.browse.back");
    await flush();
    expect(ctx.i.states.get(`${device.id}.player.browse.back`)).toEqual({ val: false, ack: true });
  });

  it("hands the attempt MANAGED timers, and a keepalive that can be cancelled", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const deps = ctx.calls[0].deps;
    const cb = (): void => undefined;

    (deps.timers as unknown as { schedule(c: () => void, ms: number): unknown }).schedule(cb, 10);
    expect(ctx.i.setTimeout).toHaveBeenCalledWith(cb, 10);
    const stop = (deps.scheduleKeepalive as (h: () => void, ms: number) => () => void)(cb, 20);
    expect(ctx.i.setInterval).toHaveBeenCalledWith(cb, 20);
    stop();
    // Native timers are not cleared on unload — js-controller SIGKILLs over them.
    expect(ctx.i.clearInterval).toHaveBeenCalled();
  });

  it("reads the XML poll interval from the config, with a sane floor", async () => {
    const ctx = setup({ xmlPollInterval: 15 });
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls[0].deps.xmlPollIntervalMs).toBe(15_000);

    // A blank, zero or negative field must not turn into a hot loop against the receiver.
    for (const value of [undefined, "", 0, -5, "abc"]) {
      const c = setup({ xmlPollInterval: value });
      expect(c.i.xmlPollIntervalMs()).toBe(60_000);
    }
  });

  it("persists the YNCA capability probe on the DEVICE object, not the instance", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room", {
      type: "device",
      common: {},
      native: { yncaAvail: { probedAt: 1, subunits: ["MAIN"] } },
    });
    await ctx.i.onReady();
    await flush();
    // Writing an INSTANCE object's native restarts the adapter — a probe result
    // stored there would restart the instance on every reconnect.
    expect(ctx.i.objects.get("Living_room")?.native).toMatchObject({ yncaAvail: expect.anything() });
    expect(ctx.i.foreignObjects.has("system.adapter.yamaha.0")).toBe(false);
  });

  it("ignores a capability snapshot that does not have the expected shape", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room", { type: "device", common: {}, native: { yncaAvail: "garbage" } });
    await ctx.i.onReady();
    await flush();
    const cache = ctx.calls[0].deps.yncaSubunitCache as unknown as { get(): unknown };
    // A hand-edited or half-migrated object would otherwise make the YNCA layer
    // skip its capability probe and drive a receiver by a snapshot it invented.
    expect(cache.get()).toBeUndefined();
  });

  it("uses a well-formed capability snapshot so the probe is skipped on a reconnect", async () => {
    const ctx = setup();
    const snapshot = { schema: DISCOVERY_SCHEMA, subunits: ["MAIN"], model: "RX-V685", firmware: "1.93" };
    ctx.i.objects.set("Living_room", { type: "device", common: {}, native: { yncaAvail: snapshot } });
    await ctx.i.onReady();
    await flush();
    const cache = ctx.calls[0].deps.yncaSubunitCache as unknown as { get(): unknown };
    expect(cache.get()).toEqual(snapshot);
  });

  it("starts with an empty capability cache when the device object cannot be read", async () => {
    const ctx = setup();
    (ctx.i as unknown as { getObjectAsync: ReturnType<typeof vi.fn> }).getObjectAsync.mockRejectedValue(
      new Error("objects db down"),
    );
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls).toHaveLength(1);
  });
});

describe("Yamaha state changes", () => {
  it("routes a write to the addressed device only", async () => {
    const ctx = setup({
      entered: [
        { name: "A", ip: "192.168.1.10" },
        { name: "B", ip: "192.168.1.11" },
      ],
    });
    await ctx.i.onReady();
    await flush();

    ctx.i.onStateChange("yamaha.0.A.main.power", { val: true, ack: false });
    // The id's first segment IS the device, so the write goes straight to its supervisor.
    // Offering every change to every device was wasted work on the hottest path: the
    // adapter subscribes to its whole namespace, so it sees each of its own acked writes
    // once per configured device.
    expect(ctx.handles[0].changes).toEqual([{ id: "A.main.power", ack: false, value: true }]);
    expect(ctx.handles[1].changes).toEqual([]);
  });

  it("ignores a deleted state", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    ctx.i.onStateChange("yamaha.0.Living_room.main.power", null);
    ctx.i.onStateChange("yamaha.0.Living_room.main.power", undefined);
    expect(ctx.handles[0].changes).toEqual([]);
  });

  it("does not throw for a write before anything connected — and routes it nowhere", () => {
    const ctx = setup({ entered: [] });
    expect(() => ctx.i.onStateChange("yamaha.0.x.y.z", { val: 1, ack: false })).not.toThrow();
    // No supervisor exists for "x": nothing is dispatched, and nothing is logged about it either
    // (the supervisor's own "device offline" line needs a supervisor to say it).
    expect(ctx.handles).toEqual([]);
    expect(ctx.i.log.warn).not.toHaveBeenCalled();
    expect(ctx.i.log.debug).not.toHaveBeenCalledWith(expect.stringContaining("x.y.z"));
  });
});

describe("Yamaha onUnload", () => {
  it("closes the push receiver and every connection, and always calls back", async () => {
    const ctx = setup({
      entered: [
        { name: "A", ip: "192.168.1.10" },
        { name: "B", ip: "192.168.1.11" },
      ],
    });
    await ctx.i.onReady();
    await flush();
    const cb = vi.fn();

    ctx.i.onUnload(cb);
    await flush();
    expect(mocks.pushReceivers[0].close).toHaveBeenCalledTimes(1);
    expect(ctx.handles.map(h => h.closed)).toEqual([1, 1]);
    expect(ctx.i.states.get("info.connection")).toEqual({ val: false, ack: true });
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("takes every device marker and the overview down, callback last", async () => {
    const ctx = setup({
      entered: [
        { name: "A", ip: "192.168.1.10" },
        { name: "B", ip: "192.168.1.11" },
      ],
    });
    await ctx.i.onReady();
    await flush();
    const cb = vi.fn();

    ctx.i.onUnload(cb);
    await flush();

    // The per-device marker is what paints the symbol in the object tree — the
    // instance-wide info.connection alone leaves every device green.
    expect(ctx.i.states.get("A.info.connection")).toEqual({ val: false, ack: true });
    expect(ctx.i.states.get("B.info.connection")).toEqual({ val: false, ack: true });
    expect(ctx.i.states.get("info.devicesOnline")).toEqual({ val: 0, ack: true });
    expect(ctx.i.states.get("info.devicesAllOnline")).toEqual({ val: false, ack: true });
    // How many devices there are did not change because the adapter is off.
    expect(ctx.i.states.get("info.devicesTotal")).toEqual({ val: 2, ack: true });
  });

  it("still calls back when a teardown step throws", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    mocks.pushReceivers[0].close.mockImplementation(() => {
      throw new Error("boom");
    });
    const cb = vi.fn();
    // A missed callback is a SIGKILL — js-controller does not wait.
    expect(() => ctx.i.onUnload(cb)).not.toThrow();
    await flush();
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("unloads cleanly before anything was started", async () => {
    const ctx = setup();
    const cb = vi.fn();
    expect(() => ctx.i.onUnload(cb)).not.toThrow();
    await flush();
    expect(cb).toHaveBeenCalledTimes(1);
  });
});

describe("Yamaha device overview", () => {
  it("counts the devices and how many are connected, in the same round as the single markers", async () => {
    const ctx = setup(
      {
        entered: [
          { name: "A", ip: "192.168.1.10" },
          { name: "B", ip: "192.168.1.11" },
        ],
      },
      { failIds: ["B"] },
    );
    await ctx.i.onReady();
    await flush();

    expect(ctx.i.states.get("info.devicesTotal")).toEqual({ val: 2, ack: true });
    expect(ctx.i.states.get("info.devicesOnline")).toEqual({ val: 1, ack: true });
    expect(ctx.i.states.get("info.devicesAllOnline")).toEqual({ val: false, ack: true });

    ctx.i.reportConnection("B", true);
    expect(ctx.i.states.get("info.devicesOnline")).toEqual({ val: 2, ack: true });
    expect(ctx.i.states.get("info.devicesAllOnline")).toEqual({ val: true, ack: true });
  });

  it("marks a device that never answers as disconnected at startup", async () => {
    // ioBroker keeps the last value forever: without the startup stamp a device that was
    // connected before a crash stays green for good while it never answers again.
    const ctx = setup({ entered: [{ name: "A", ip: "192.168.1.10" }] }, { failIds: ["A"] });
    ctx.i.states.set("A.info.connection", { val: true, ack: true });

    await ctx.i.onReady();
    await flush();

    expect(ctx.i.states.get("A.info.connection")).toEqual({ val: false, ack: true });
    expect(ctx.i.states.get("info.devicesOnline")).toEqual({ val: 0, ack: true });
  });
});

describe("Yamaha passes the installation's language on (audit 2026-09-29, C48)", () => {
  it("hands system.config's language to every device attempt, and nothing for a missing one", async () => {
    const ctx = setup();
    ctx.i.foreignObjects.set("system.config", { common: { language: "de" } });
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls[0].deps.systemLanguage).toBe("de");
    const none = setup();
    none.i.foreignObjects.set("system.config", { common: { language: 7 } });
    await none.i.onReady();
    await flush();
    expect(none.calls[0].deps.systemLanguage).toBeUndefined();
  });
});

describe("Yamaha SSDP search", () => {
  /**
   * Run onReady in auto mode with the REAL search/fetch wired into a fake
   * discovery, so the ssdpSearch and fetchUrl bodies actually execute.
   *
   * @param config extra native config for this run
   * @returns the context plus the captured search/fetch callbacks
   */
  async function withRealSearch(config: Record<string, unknown> = {}): Promise<{
    ctx: Ctx;
    search: (target: string, ms: number) => Promise<Array<{ location: string; address: string }>>;
    fetch: (url: string) => Promise<string>;
  }> {
    let search!: (target: string, ms: number) => Promise<Array<{ location: string; address: string }>>;
    let fetchUrl!: (url: string) => Promise<string>;
    mocks.discoverYamaha.mockImplementation((deps?: unknown) => {
      const d = deps as {
        search: typeof search;
        fetch: typeof fetchUrl;
      };
      search = d.search;
      fetchUrl = d.fetch;
      return Promise.resolve([]);
    });
    const ctx = setup({ entered: [], ...config });
    await ctx.i.onReady();
    await flush();
    return { ctx, search, fetch: fetchUrl };
  }

  it("searches on every routable interface when none is configured", async () => {
    net.interfaces.value = {
      en0: [{ address: "192.168.1.5", family: "IPv4", internal: false }],
      en1: [{ address: "10.0.0.5", family: "IPv4", internal: false }],
      lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    };
    const { ctx, search } = await withRealSearch();
    const pending = search("urn:schemas-upnp-org:device:MediaRenderer:1", 3000);

    // On a multi-homed host the default route often is NOT the AV network — a
    // single socket would never reach the receiver.
    expect(net.sockets.map(s => s.bindAddr).sort()).toEqual(["10.0.0.5", "192.168.1.5"]);
    // Binding only sets the SOURCE address; the egress interface is IP_MULTICAST_IF.
    expect(net.sockets.flatMap(s => s.mcastIf).sort()).toEqual(["10.0.0.5", "192.168.1.5"]);

    // The burst: multicast is lossy, one dropped request must not hide a receiver.
    const bursts = ctx.i.setTimeout.mock.calls.filter(c => typeof c[1] === "number" && c[1] < 3000);
    expect(bursts.length).toBeGreaterThanOrEqual(6);
    for (const [cb] of bursts) {
      (cb as () => void)();
    }
    expect(net.sockets[0].sent).toHaveLength(3);
    expect(net.sockets[0].sent[0]).toMatchObject({ port: 1900, address: "239.255.255.250" });
    expect(net.sockets[0].sent[0].msg).toContain("ST: urn:schemas-upnp-org:device:MediaRenderer:1");

    net.sockets[0].emit("message", Buffer.from("HTTP/1.1 200 OK\r\nLOCATION: http://192.168.1.20/desc.xml\r\n"), {
      address: "192.168.1.20",
    });
    const finish = ctx.i.setTimeout.mock.calls.filter(c => c[1] === 3000).at(-1);
    (finish?.[0] as () => void)();
    await expect(pending).resolves.toEqual([{ location: "http://192.168.1.20/desc.xml", address: "192.168.1.20" }]);
    // Every socket has to be closed, or the instance leaks a UDP handle per scan.
    expect(net.sockets.every(s => s.closed === 1)).toBe(true);
  });

  // js-controller clears the adapter's timers on stop, so the search's own settle timer never fires:
  // in compact mode its sockets stayed bound and its promise open (audit 2026-09-29, E4).
  it("a search in flight is ended by the unload — sockets closed, finds handed back", async () => {
    net.interfaces.value = { en0: [{ address: "192.168.1.5", family: "IPv4", internal: false }] };
    const { ctx, search } = await withRealSearch();
    const pending = search("urn:schemas-upnp-org:device:MediaRenderer:1", 3000);
    expect(net.sockets.every(s => s.closed === 0)).toBe(true);
    await new Promise<void>(resolve => ctx.i.onUnload(resolve));
    await expect(pending).resolves.toEqual([]);
    expect(net.sockets.every(s => s.closed === 1)).toBe(true);
  });

  it("searches only on the configured interface", async () => {
    net.interfaces.value = {
      en0: [{ address: "192.168.1.5", family: "IPv4", internal: false }],
      en1: [{ address: "10.0.0.5", family: "IPv4", internal: false }],
    };
    const { ctx, search } = await withRealSearch({ bind: "10.0.0.5" });
    void search("x", 5000);
    expect(net.sockets.map(s => s.bindAddr)).toEqual(["10.0.0.5"]);
    void ctx;
  });

  it("falls back to the default route when no interface is usable", async () => {
    net.interfaces.value = { lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true }] };
    const { search } = await withRealSearch();
    void search("x", 5000);
    expect(net.sockets).toHaveLength(1);
    expect(net.sockets[0].bindAddr).toBeUndefined();
    // Without a chosen interface, pinning the egress would be a guess.
    expect(net.sockets[0].mcastIf).toEqual([]);
  });

  it("keeps searching on the other interfaces when one socket fails", async () => {
    net.interfaces.value = {
      en0: [{ address: "192.168.1.5", family: "IPv4", internal: false }],
      en1: [{ address: "10.0.0.5", family: "IPv4", internal: false }],
    };
    const { ctx, search } = await withRealSearch();
    const pending = search("x", 5000);
    net.sockets[0].emit("error", new Error("EADDRNOTAVAIL"));
    // A stale selected IP after a DHCP change must not kill the whole scan — and
    // the message has to point at the setting the user can fix.
    expect(ctx.i.log.warn).toHaveBeenCalledWith(expect.stringContaining("check the Network Interface setting"));
    const finish = ctx.i.setTimeout.mock.calls.filter(c => c[1] === 5000).at(-1);
    (finish?.[0] as () => void)();
    await expect(pending).resolves.toEqual([]);
  });

  it("survives an interface that refuses the egress pin and a send on a dead socket", async () => {
    net.interfaces.value = { en0: [{ address: "192.168.1.5", family: "IPv4", internal: false }] };
    net.fail.mcastIf = true;
    const { ctx, search } = await withRealSearch();
    const pending = search("x", 5000);
    expect(ctx.i.log.info).toHaveBeenCalledWith(expect.stringContaining("could not pin multicast egress"));

    net.fail.send = true;
    const burst = ctx.i.setTimeout.mock.calls.filter(c => c[1] === 0).at(-1);
    expect(() => (burst?.[0] as () => void)()).not.toThrow();
    const finish = ctx.i.setTimeout.mock.calls.filter(c => c[1] === 5000).at(-1);
    (finish?.[0] as () => void)();
    await expect(pending).resolves.toEqual([]);
  });

  it("stops sending as soon as the collect window closed", async () => {
    net.interfaces.value = { en0: [{ address: "192.168.1.5", family: "IPv4", internal: false }] };
    const { ctx, search } = await withRealSearch();
    const pending = search("x", 5000);
    const bursts = ctx.i.setTimeout.mock.calls.filter(c => c[1] === 0 || c[1] === 1000 || c[1] === 2000);
    const finish = ctx.i.setTimeout.mock.calls.filter(c => c[1] === 5000).at(-1);

    (finish?.[0] as () => void)();
    await expect(pending).resolves.toEqual([]);
    net.sockets[0].sent.length = 0;
    // Every burst timer is still pending when the window closes. Sending on the
    // closed socket throws inside dgram — the guard is what keeps that out of the
    // adapter's timer callback.
    for (const [cb] of bursts) {
      expect(() => (cb as () => void)()).not.toThrow();
    }
    expect(net.sockets[0].sent).toEqual([]);
  });

  it("closes each socket exactly once, even if the settle runs twice", async () => {
    net.interfaces.value = {
      en0: [{ address: "192.168.1.5", family: "IPv4", internal: false }],
      en1: [{ address: "10.0.0.5", family: "IPv4", internal: false }],
    };
    const { ctx, search } = await withRealSearch();
    const pending = search("x", 5000);
    const finish = ctx.i.setTimeout.mock.calls.filter(c => c[1] === 5000).at(-1);
    (finish?.[0] as () => void)();
    (finish?.[0] as () => void)();
    await expect(pending).resolves.toEqual([]);
    // Closing an already-closed dgram socket throws; doing it per interface per
    // stray timer turns one scan into a stream of exceptions in the callback.
    expect(net.sockets.map(s => s.closed)).toEqual([1, 1]);
  });

  it("resolves even when closing the socket throws", async () => {
    net.interfaces.value = { en0: [{ address: "192.168.1.5", family: "IPv4", internal: false }] };
    net.fail.close = true;
    const { ctx, search } = await withRealSearch();
    const pending = search("x", 5000);
    const finish = ctx.i.setTimeout.mock.calls.filter(c => c[1] === 5000).at(-1);
    // A socket the OS already tore down must not leave the caller hanging.
    (finish?.[0] as () => void)();
    await expect(pending).resolves.toEqual([]);
  });

  it("ignores responses without a LOCATION header", async () => {
    net.interfaces.value = { en0: [{ address: "192.168.1.5", family: "IPv4", internal: false }] };
    const { ctx, search } = await withRealSearch();
    const pending = search("x", 5000);
    net.sockets[0].emit("message", Buffer.from("HTTP/1.1 200 OK\r\nSERVER: something\r\n"), { address: "1.2.3.4" });
    const finish = ctx.i.setTimeout.mock.calls.filter(c => c[1] === 5000).at(-1);
    (finish?.[0] as () => void)();
    await expect(pending).resolves.toEqual([]);
  });
});

describe("Yamaha description fetch", () => {
  async function realFetch(): Promise<(url: string) => Promise<string>> {
    let fetchUrl!: (url: string) => Promise<string>;
    mocks.discoverYamaha.mockImplementation((deps?: unknown) => {
      fetchUrl = (deps as { fetch: typeof fetchUrl }).fetch;
      return Promise.resolve([]);
    });
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    return fetchUrl;
  }

  it("returns the body of the description document", async () => {
    const fetchUrl = await realFetch();
    net.http.body = "<root><device><modelName>RX-V685</modelName></device></root>";
    await expect(fetchUrl("http://192.168.1.20/desc.xml")).resolves.toContain("RX-V685");
    expect(net.httpCalls).toContain("http://192.168.1.20/desc.xml");
  });

  it("rejects instead of hanging on a device that never answers", async () => {
    const fetchUrl = await realFetch();
    net.http.error = new Error("timeout");
    // Discovery collects from several addresses; one dead device holding the
    // request open would stall the whole scan.
    await expect(fetchUrl("http://192.168.1.99/desc.xml")).rejects.toThrow(/fetch timed out/);
    expect(net.http.lastReq?.timeoutMs).toBe(4000);
  });

  it("rejects on a transport error", async () => {
    const fetchUrl = await realFetch();
    net.http.error = new Error("ECONNREFUSED");
    await expect(fetchUrl("http://192.168.1.99/desc.xml")).rejects.toThrow("ECONNREFUSED");
  });

  // A friendlyName split inside a multi-byte character became "K��che" — and sanitizeId made a
  // second id of it for the same device (audit 2026-09-24, A20).
  it("decodes a name split inside a multi-byte character as a whole", async () => {
    const fetchUrl = await realFetch();
    const bytes = Buffer.from("<root><friendlyName>Küche</friendlyName></root>", "utf8");
    const cut = bytes.indexOf(0xc3) + 1;
    net.http.body = [bytes.subarray(0, cut), bytes.subarray(cut)];
    await expect(fetchUrl("http://192.168.1.20/desc.xml")).resolves.toContain("Küche");
  });

  it("rejects a description that streams past the size cap instead of buffering it", async () => {
    const fetchUrl = await realFetch();
    // A description document is a few KB. Whatever answers on that address with more is
    // not a Yamaha — and buffering it without a cap grows the process without bound.
    net.http.body = "x".repeat(MAX_HTTP_BODY_BYTES + 1);
    await expect(fetchUrl("http://192.168.1.20/desc.xml")).rejects.toThrow(/too large/);
  });
});

describe("Yamaha removes what a device no longer has only when its read-in completes (2026-10-02)", () => {
  const settle = (ctx: { i: { setTimeout: ReturnType<typeof vi.fn> } }): void => {
    const call = ctx.i.setTimeout.mock.calls.filter(c => c[1] === 5000).at(-1);
    (call?.[0] as (() => void) | undefined)?.();
  };

  // krobi 2026-10-02: "why does the normal running code delete or empty datapoints" — a connect, a
  // reconnect and the balance pass after it delete nothing; until 3.1.3 the never-filled purge ran there.
  it("a connect and the balance after it delete nothing", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room", { type: "device", common: {}, native: {} });
    ctx.i.objects.set("Living_room.sound.direct", { type: "state", common: { read: true }, native: {} });
    ctx.i.objects.set("Living_room.player.server", { type: "channel", common: {}, native: {} });
    await ctx.i.onReady();
    await flush();
    settle(ctx);
    await flush();
    expect(ctx.i.objects.has("Living_room.sound.direct")).toBe(true);
    expect(ctx.i.objects.has("Living_room.player.server")).toBe(true);
  });

  it("the completion removes the renamed and the never-filled datapoints no transport built, and empty folders", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room", { type: "device", common: {}, native: {} });
    // Never filled, not built: gone. Filled, not built: stays (some are built only once the device reports them).
    ctx.i.objects.set("Living_room.sound.direct", { type: "state", common: { read: true }, native: {} });
    ctx.i.objects.set("Living_room.player.track", { type: "state", common: { read: true }, native: {} });
    ctx.i.states.set("Living_room.player.track", { val: "Song", ack: true, lc: 7 } as never);
    // Built: stays, never filled or not.
    ctx.i.objects.set("Living_room.volume", { type: "state", common: { read: true }, native: {} });
    // The adapter's own header is never a transport's.
    ctx.i.objects.set("Living_room.info.model", { type: "state", common: { read: true }, native: {} });
    // A datapoint this version renamed, filled or not.
    ctx.i.objects.set("Living_room.inputText", { type: "state", common: { read: true }, native: {} });
    ctx.i.states.set("Living_room.inputText", { val: "HDMI 1", ack: true, lc: 7 } as never);
    // A folder left without a datapoint.
    ctx.i.objects.set("Living_room.player.server", { type: "channel", common: {}, native: {} });
    await ctx.i.onReady();
    await flush();
    await (ctx.calls[0].deps.settleTree as (built: ReadonlySet<string>) => Promise<void>)(new Set(["volume"]));
    await flush();
    expect(ctx.i.objects.has("Living_room.sound.direct")).toBe(false);
    expect(ctx.i.objects.has("Living_room.player.track")).toBe(true);
    expect(ctx.i.objects.has("Living_room.volume")).toBe(true);
    expect(ctx.i.objects.has("Living_room.info.model")).toBe(true);
    expect(ctx.i.objects.has("Living_room.inputText")).toBe(false);
    expect(ctx.i.objects.has("Living_room.player.server")).toBe(false);
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("read-in complete"));
  });

  // Upgrade suite 2026-10-06: 3.3.0 builds no player block for the RX-A2A's zone 4 (no network source); its values went
  // at the completion, its keys — write-only, never a value — stayed, and the folder with them.
  it("the completion removes the keys no transport built, and their folder", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room", { type: "device", common: {}, native: {} });
    ctx.i.objects.set("Living_room.multiroom.zone4.player", { type: "channel", common: {}, native: {} });
    ctx.i.objects.set("Living_room.multiroom.zone4.player.play", {
      type: "state",
      common: { role: "button.play", read: false, write: true },
      native: {},
    });
    // A key a transport built stays.
    ctx.i.objects.set("Living_room.player.play", {
      type: "state",
      common: { role: "button.play", read: false, write: true },
      native: {},
    });
    await ctx.i.onReady();
    await flush();
    await (ctx.calls[0].deps.settleTree as (built: ReadonlySet<string>) => Promise<void>)(new Set(["player.play"]));
    await flush();
    expect(ctx.i.objects.has("Living_room.multiroom.zone4.player.play")).toBe(false);
    expect(ctx.i.objects.has("Living_room.multiroom.zone4.player")).toBe(false);
    expect(ctx.i.objects.has("Living_room.player.play")).toBe(true);
  });

  it("a completion that arrives after the adapter began to stop removes nothing", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room", { type: "device", common: {}, native: {} });
    ctx.i.objects.set("Living_room.sound.direct", { type: "state", common: { read: true }, native: {} });
    await ctx.i.onReady();
    await flush();
    (ctx.i as unknown as { unloading: boolean }).unloading = true;
    await (ctx.calls[0].deps.settleTree as (built: ReadonlySet<string>) => Promise<void>)(new Set());
    await flush();
    expect(ctx.i.objects.has("Living_room.sound.direct")).toBe(true);
  });

  it("the completion touches no other device's tree", async () => {
    const ctx = setup({
      entered: [
        { name: "Living room", ip: "192.168.1.10" },
        { name: "Attic", ip: "192.168.1.11" },
      ],
    });
    ctx.i.objects.set("Attic", { type: "device", common: {}, native: {} });
    ctx.i.objects.set("Attic.sound.direct", { type: "state", common: { read: true }, native: {} });
    ctx.i.objects.set("Attic.inputText", { type: "state", common: { read: true }, native: {} });
    await ctx.i.onReady();
    await flush();
    const living = ctx.calls.find(call => call.device.id === "Living_room")!;
    await (living.deps.settleTree as (built: ReadonlySet<string>) => Promise<void>)(new Set());
    await flush();
    expect(ctx.i.objects.has("Attic.sound.direct")).toBe(true);
    expect(ctx.i.objects.has("Attic.inputText")).toBe(true);
  });
});

describe("Yamaha guarded database writes (audit 2026-09-02 — a hiccup must not restart the instance)", () => {
  const writeWarnings = (ctx: Ctx): string[] =>
    ctx.i.log.warn.mock.calls.map(c => String(c[0])).filter(m => m.includes("could not write"));

  it("logs a failed state write once at warn, repeats at debug, and re-arms after a success", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;
    // js-controller turns an unhandled promise rejection into an adapter stop (exit code 6),
    // and setState rejects whenever the states database is not reachable for a moment. A
    // bare `void setState` on a device-pushed value would have restarted the instance.
    ctx.i.setStateFail = new Error("States database not connected");
    setStateAck("Living_room.volume", -30);
    setStateAck("Living_room.mute", true);
    await flush();
    expect(writeWarnings(ctx)).toHaveLength(1);
    expect(writeWarnings(ctx)[0]).toContain("could not write state Living_room.volume");
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("could not write state Living_room.mute"));
    // A successful write re-arms the warning for the next outage.
    ctx.i.setStateFail = null;
    setStateAck("Living_room.volume", -29);
    await flush();
    ctx.i.setStateFail = new Error("connection is closed");
    setStateAck("Living_room.volume", -28);
    await flush();
    expect(writeWarnings(ctx)).toHaveLength(2);
  });

  it("observes the connection markers and the overview the same way", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    ctx.i.setStateFail = new Error("States database not connected");
    ctx.i.reportConnection("Living_room", false);
    await flush();
    expect(writeWarnings(ctx)).toHaveLength(1);
  });

  it("observes the writes of the profile file too: one warning, the repeat at debug", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    // The file was read at the start (there was none); now a directory sits where it would be replaced.
    mkdirSync(join(dataDirs.dir, "profiles.json"));
    ctx.i.setTimeout.mockClear();
    const windows = (): unknown[][] => ctx.i.setTimeout.mock.calls.filter(c => c[1] === 4500);
    const cache = ctx.calls[0].deps.yncaSubunitCache as unknown as { set(snapshot: unknown): void };
    cache.set({ subunits: ["MAIN"], model: "RX", firmware: "1.0" });
    const memory = ctx.calls[0].deps.probeMemory as unknown as { set(key: string, value: unknown): void };
    memory.set("features", { zones: [] });
    // Both changes sit in ONE coalescing window; its timer firing is the write that fails.
    expect(windows()).toHaveLength(1);
    (windows()[0][0] as () => void)();
    await vi.waitFor(() => expect(writeWarnings(ctx)).toHaveLength(1));
    expect(writeWarnings(ctx)[0]).toContain("could not write the profile file");
    // The next window fails as well — at debug: a failed profile file does not end the outage.
    memory.set("features", { zones: ["MAIN"] });
    expect(windows()).toHaveLength(2);
    (windows()[1][0] as () => void)();
    await vi.waitFor(() =>
      expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("could not write the profile file")),
    );
    expect(writeWarnings(ctx)).toHaveLength(1);
  });

  it("stays silent about failed writes while unloading — the database goes down with the adapter", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;
    ctx.i.onUnload(vi.fn());
    ctx.i.setStateFail = new Error("connection is closed");
    setStateAck("Living_room.volume", -30);
    await flush();
    expect(writeWarnings(ctx)).toEqual([]);
  });
});

describe("Yamaha protocol flags at start and stop (audit 2026-09-02)", () => {
  it("resets stale protocol flags at startup — a crash must not leave 'YNCA connected' on the card", async () => {
    // ioBroker keeps the last value: after a crash the card would show a green YNCA badge
    // next to a red connection dot, for good if the device never answers again. The attempt
    // here never answers — so the reset must come from the start itself, not from the
    // disconnect path a failed attempt would take.
    const ctx = setup({ entered: [{ name: "A", ip: "192.168.1.10" }] }, { hangIds: ["A"] });
    ctx.i.states.set("A.info.transports.ynca", { val: true, ack: true });
    ctx.i.states.set("A.info.transports.yxc", { val: true, ack: true });
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls).toHaveLength(1);
    for (const proto of ["ynca", "yxc", "xml"]) {
      expect(ctx.i.states.get(`A.info.transports.${proto}`)).toEqual({ val: false, ack: true });
    }
  });

  it("takes the protocol flags down on unload, with the connection", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    (ctx.calls[0].deps.onTransports as (names: string[]) => void)(["ynca", "yxc"]);
    expect(ctx.i.states.get("Living_room.info.transports.ynca")).toEqual({ val: true, ack: true });
    ctx.i.onUnload(vi.fn());
    await flush();
    for (const proto of ["ynca", "yxc", "xml"]) {
      expect(ctx.i.states.get(`Living_room.info.transports.${proto}`)).toEqual({ val: false, ack: true });
    }
  });
});

// Review 2026-10-05, B8: the adapter's message path had no test — the Expert tab waits for its answer.
describe("Yamaha diagnostics messages", () => {
  function messaging(): {
    i: { onMessage(obj: unknown): Promise<void> };
    handle: ReturnType<typeof vi.fn>;
    sendTo: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
  } {
    const ctx = setup();
    const internals = ctx.i as unknown as {
      onMessage(obj: unknown): Promise<void>;
      diagnostics: { handle: unknown };
      sendTo: unknown;
    };
    const handle = vi.fn();
    const sendTo = vi.fn();
    internals.diagnostics.handle = handle;
    internals.sendTo = sendTo;
    return { i: internals, handle, sendTo, warn: ctx.i.log.warn };
  }

  it("answers the report the handler built", async () => {
    const m = messaging();
    m.handle.mockResolvedValue({ devices: ["rx-v6a-2b3c"] });
    await m.i.onMessage({ command: "diagnostics", message: { action: "list" }, from: "admin.0", callback: { id: 1 } });
    expect(m.handle).toHaveBeenCalledWith({ action: "list" });
    expect(m.sendTo).toHaveBeenCalledWith("admin.0", "diagnostics", { devices: ["rx-v6a-2b3c"] }, { id: 1 });
  });

  it("a failing handler still answers — with the error, so the card stops waiting", async () => {
    const m = messaging();
    m.handle.mockRejectedValue(new Error("device not running"));
    await m.i.onMessage({
      command: "diagnostics",
      message: { action: "export" },
      from: "admin.0",
      callback: { id: 2 },
    });
    expect(m.sendTo).toHaveBeenCalledWith("admin.0", "diagnostics", { error: "device not running" }, { id: 2 });
    expect(m.warn).toHaveBeenCalledWith(expect.stringContaining("diagnostics message failed: device not running"));
  });

  it("leaves the device manager's dm:* to dm-utils", async () => {
    const m = messaging();
    await m.i.onMessage({ command: "dm:loadDevices", message: {}, from: "admin.0", callback: { id: 3 } });
    expect(m.handle).not.toHaveBeenCalled();
    expect(m.sendTo).not.toHaveBeenCalled();
  });

  it("answers an unknown command with an error instead of leaving the sender waiting (fleet suite D10)", async () => {
    const m = messaging();
    await m.i.onMessage({ command: "somethingElse", message: {}, from: "admin.0", callback: { id: 4 } });
    expect(m.handle).not.toHaveBeenCalled();
    expect(m.sendTo).toHaveBeenCalledWith(
      "admin.0",
      "somethingElse",
      { error: "unknown command somethingElse" },
      {
        id: 4,
      },
    );
  });
});

describe("Yamaha start and stop overlapping (review 2026-10-05, A12/A29/A57)", () => {
  // Proof test REVIEW A: the unload came while onReady still ran; push socket and SSDP listener came up behind it and
  // nothing closed them — in compact mode :41100 stayed bound in the host until it restarted.
  it("an unload while the start still runs opens no push socket and no SSDP listener", async () => {
    const ctx = setup({ discovery: "always" });
    let stopping = false;
    // js-controller refuses new timers once the stop began (adapter.js setTimeout: _stopInProgress).
    ctx.i.setTimeout.mockImplementation(() => (stopping ? undefined : { kind: "timeout" }));
    let unloaded = false;
    (ctx.i as unknown as { subscribeStatesAsync: unknown }).subscribeStatesAsync = vi.fn(async () => {
      stopping = true;
      ctx.i.onUnload(() => (unloaded = true));
      await flush();
    });
    await ctx.i.onReady();
    await flush();
    expect(unloaded).toBe(true);
    expect(mocks.pushReceivers).toHaveLength(0);
    expect(mocks.listeners).toHaveLength(0);
    expect(ctx.calls).toHaveLength(0);
  });

  // Inventory run of 2026-12-25 (fleet suite D4): a stop during the start wrote info.connection's object after the
  // unload callback — lost, the host closes the databases then. The stop is played at every single database call.
  describe(
    "a stop at any database call writes nothing after the callback, and loses nothing",
    { timeout: 60_000 },
    () => {
      // A hundred stops with five waits each: turns of the event loop, no timers — a Windows timer takes 15 ms.
      const turns = async (): Promise<void> => {
        for (let n = 0; n < 20; n++) {
          await new Promise(resolve => setImmediate(resolve));
        }
      };
      const READS = [
        "getStatesAsync",
        "getStateAsync",
        "getObjectAsync",
        "getObjectListAsync",
        "getDevicesAsync",
        "getAdapterObjectsAsync",
        "getForeignObjectAsync",
        "getForeignObjectsAsync",
        "getForeignStatesAsync",
      ];
      const WRITES = [
        "setState",
        "setStateChangedAsync",
        "extendObject",
        "setObjectNotExistsAsync",
        "setForeignObject",
        "setForeignObjectAsync",
        "extendForeignObjectAsync",
        "setForeignStateAsync",
        "delObjectAsync",
        "delForeignObjectAsync",
      ];

      /**
       * Play one run again and again, stopped at its first, second, … database call.
       *
       * @param prepare a fresh adapter as the run finds it
       * @param run what is stopped
       * @param after judges the adapter once the stopped run ended
       * @returns the writes behind the callback, and how many database calls the run makes
       */
      async function stopEverywhere(
        prepare: () => Ctx | Promise<Ctx>,
        run: (ctx: Ctx) => Promise<unknown>,
        after: (ctx: Ctx, stopAt: number) => void | Promise<void> = () => undefined,
      ): Promise<{ late: string[]; calls: number }> {
        const late: string[] = [];
        for (let stopAt = 1; ; stopAt++) {
          rmSync(dataDirs.dir, { recursive: true, force: true });
          mkdirSync(dataDirs.dir);
          const ctx = await prepare();
          let calls = 0;
          let called = false;
          const doubles = ctx.i as unknown as Record<string, ReturnType<typeof vi.fn>>;
          for (const name of [...READS, ...WRITES]) {
            const real = doubles[name].getMockImplementation() as (...args: unknown[]) => Promise<unknown>;
            doubles[name].mockImplementation(async (...args: unknown[]) => {
              if (called && WRITES.includes(name)) {
                late.push(`stopped at call ${stopAt}: ${name} ${String(args[0])}`);
                throw new Error("DB closed");
              }
              calls++;
              if (calls === stopAt) {
                ctx.i.onUnload(() => (called = true));
                await turns();
              }
              return real(...args);
            });
          }
          await run(ctx);
          await turns();
          if (calls < stopAt) {
            return { late, calls };
          }
          expect(called).toBe(true);
          await after(ctx, stopAt);
        }
      }

      const start = (ctx: Ctx): Promise<void> => ctx.i.onReady();

      it.each([
        ["a found device idle beside an entered one", { discovery: "auto" }],
        ["both running", { discovery: "always" }],
      ])("a start with %s", async (_what, config) => {
        const { late, calls } = await stopEverywhere(() => {
          mocks.found = [{ id: "found-one", ip: "192.168.1.20" }];
          const ctx = setup(config);
          const stored = { type: "state", common: { name: "old" }, native: {} };
          for (const id of ["info.connection", "found-one.info.connection", "gone.volume", "gone.mute"]) {
            ctx.i.objects.set(id, structuredClone(stored));
          }
          return ctx;
        }, start);
        expect(calls).toBeGreaterThan(10);
        expect(late).toEqual([]);
      });

      const device = (ctx: Ctx, id: string, name: string, native: Record<string, unknown>, volume: number): void => {
        ctx.i.objects.set(id, { type: "device", common: { name }, native });
        ctx.i.objects.set(`${id}.volume`, {
          type: "state",
          common: { name: "Volume", type: "number", custom: { "history.0": { enabled: true } } },
          native: {},
        });
        ctx.i.states.set(`${id}.volume`, { val: volume, ack: true });
      };
      const scenes: Array<[string, () => Ctx]> = [
        [
          "the device table of 2.x and a due move",
          () => {
            const ctx = setup({ entered: [] });
            const devices = [{ name: "Büro", ip: "192.168.1.30" }];
            ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { devices } });
            const native = { identity: { serial: "0E1A2B3C" }, model: "WX-030", label: "Büro", labelRank: 2 };
            device(ctx, "B_ro", "Büro", native, 25);
            return ctx;
          },
        ],
        [
          "a final id that only lacks its mark",
          () => {
            mocks.found = [{ id: "wx-030-2b3c", ip: "192.168.1.30", identity: { serial: "0E1A2B3C" } }];
            const ctx = setup({ entered: [] });
            device(ctx, "wx-030-2b3c", "Büro", { model: "WX-030" }, 25);
            return ctx;
          },
        ],
        [
          "an old journal to another device",
          () => {
            mocks.found = [
              { id: "Bad", ip: "192.168.1.51", identity: { serial: "0E1A2B3C" } },
              { id: "rx-v473", ip: "192.168.1.52", identity: { serial: "0F002B3C" } },
            ];
            const ctx = setup({ entered: [] });
            device(ctx, "Bad", "Bad", { movingTo: "rx-v473", model: "RX-V473" }, 11);
            device(ctx, "rx-v473", "Flur", { idScheme: 3 }, 22);
            return ctx;
          },
        ],
        [
          "a decided move whose target is held",
          () => {
            mocks.found = [
              { id: "Bad", ip: "192.168.1.51" },
              { id: "rx-v473", ip: "192.168.1.52" },
            ];
            const ctx = setup({ entered: [] });
            device(ctx, "Bad", "Bad", { nextId: "rx-v473" }, 11);
            device(ctx, "rx-v473", "Flur", { idScheme: 3 }, 22);
            return ctx;
          },
        ],
      ];
      // Every volume with its recording, wherever its device stands after three more starts.
      const settled = async (first: Ctx): Promise<unknown[]> => {
        let ctx = first;
        for (let n = 0; n < 3; n++) {
          ctx = nextStart(ctx);
          await ctx.i.onReady();
          await turns();
        }
        return [...ctx.i.states]
          .filter(([id]) => id.endsWith(".volume"))
          .map(([id, { val }]) => [
            id,
            val,
            (ctx.i.objects.get(id)?.common as { custom?: unknown } | undefined)?.custom,
          ])
          .sort(([a], [b]) => String(a).localeCompare(String(b)));
      };

      it.each(scenes)("a start with %s", async (_what, prepare) => {
        const whole = prepare();
        await whole.i.onReady();
        await turns();
        const wanted = await settled(whole);
        const differs: string[] = [];
        const { late, calls } = await stopEverywhere(prepare, start, async (ctx, stopAt) => {
          const got = await settled(ctx);
          if (JSON.stringify(got) !== JSON.stringify(wanted)) {
            differs.push(`stopped at call ${stopAt}: ${JSON.stringify(got)}`);
          }
        });
        expect(wanted.length).toBeGreaterThan(0);
        expect(calls).toBeGreaterThan(10);
        expect(late).toEqual([]);
        expect(differs).toEqual([]);
      });

      // What runs beside the start is not waited for: its write paths are closed once the stop wrote its last word.
      const running = async (): Promise<Ctx> => {
        mocks.discoverYamaha.mockResolvedValue([]);
        mocks.found = [{ id: "found-one", ip: "192.168.1.20" }];
        const ctx = setup({ discovery: "always" });
        await ctx.i.onReady();
        await turns();
        return ctx;
      };

      it("a find being set up while the adapter runs", async () => {
        const { late, calls } = await stopEverywhere(running, ctx => {
          mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.21", name: "WX-021" }]);
          return ctx.i.discoverAdditionalDevices(ctx.i.pushReceiver);
        });
        expect(calls).toBeGreaterThan(5);
        expect(late).toEqual([]);
      });

      it("a device being deleted while the adapter runs", async () => {
        const { late, calls } = await stopEverywhere(running, ctx => ctx.i.removeDevice("found-one"));
        expect(calls).toBeGreaterThan(1);
        expect(late).toEqual([]);
      });
    },
  );

  it("the offline markers stand before the stop waits for a start that hangs", async () => {
    const ctx = setup();
    let release: () => void = () => undefined;
    (ctx.i as unknown as { subscribeStatesAsync: unknown }).subscribeStatesAsync = vi.fn(
      () => new Promise<void>(resolve => (release = resolve)),
    );
    const ready = ctx.i.onReady();
    await flush();
    ctx.i.states.set("info.connection", { val: true, ack: true });
    ctx.i.states.set("info.devicesOnline", { val: 1, ack: true });
    const callback = vi.fn();
    ctx.i.onUnload(callback);
    await flush();
    expect(ctx.i.states.get("info.devicesAllOnline")).toEqual({ val: false, ack: true });
    expect(callback).not.toHaveBeenCalled();
    release();
    await ready;
    await flush();
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("a stop while the translations load ends the start before its first read", async () => {
    const ctx = setup();
    const init = vi.mocked(I18n.init);
    init.mockImplementationOnce(() => new Promise(resolve => ctx.i.onUnload(() => resolve(undefined as never))));
    await ctx.i.onReady();
    expect((ctx.i as unknown as { getStatesAsync: ReturnType<typeof vi.fn> }).getStatesAsync).not.toHaveBeenCalled();
    expect(ctx.calls).toHaveLength(0);
  });

  it("a stop during one device's move leaves the next device for the next start", async () => {
    const ctx = setup({
      entered: [
        { name: "Bad", ip: "192.168.1.10" },
        { name: "Flur", ip: "192.168.1.11" },
      ],
    });
    for (const [id, nextId] of [
      ["Bad", "rx-v473"],
      ["Flur", "rx-v473-2"],
    ]) {
      ctx.i.objects.set(id, { ...ctx.i.objects.get(id), type: "device", native: { nextId } });
    }
    const remove = (ctx.i as unknown as { delObjectAsync: ReturnType<typeof vi.fn> }).delObjectAsync;
    const real = remove.getMockImplementation() as (id: string) => Promise<void>;
    remove.mockImplementationOnce(async (id: string) => {
      ctx.i.onUnload(() => undefined);
      await flush();
      return real(id);
    });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.has("rx-v473")).toBe(true);
    expect(ctx.i.objects.get("Flur")?.native).toMatchObject({ nextId: "rx-v473-2" });
    expect(ctx.i.objects.has("rx-v473-2")).toBe(false);
  });

  // Inventory run of 2026-12-25: 51 calls within a minute against 50 — a restart began with empty windows.
  describe("the call windows over a restart", () => {
    const host = "192.168.77.1";
    const file = (): string => join(dataDirs.dir, "rate-limits.json");

    it("the start takes over what the process before it sent, the stop hands it on", async () => {
      const end = Date.now() - 1_000;
      writeFileSync(file(), JSON.stringify({ http: { [host]: [end] } }));
      const ctx = setup();
      await ctx.i.onReady();
      await flush();
      expect(HOST_HOLD.memory()[host]).toEqual([end]);
      rmSync(file());
      await new Promise<void>(resolve => ctx.i.onUnload(resolve));
      expect(JSON.parse(readFileSync(file(), "utf8"))).toMatchObject({ http: { [host]: [end] } });
    });

    it("a stop before the start read them leaves the file as it is", async () => {
      const kept = JSON.stringify({ http: { "192.168.77.2": [1] } });
      writeFileSync(file(), kept);
      const ctx = setup();
      await new Promise<void>(resolve => ctx.i.onUnload(resolve));
      expect(readFileSync(file(), "utf8")).toBe(kept);
    });

    it("a file that cannot be written costs only the windows, never the stop's last writes", async () => {
      mkdirSync(file());
      const ctx = setup();
      await ctx.i.onReady();
      await flush();
      ctx.i.states.set("info.devicesOnline", { val: 3, ack: true });
      await new Promise<void>(resolve => ctx.i.onUnload(resolve));
      expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("not handed on to the next start"));
      expect(ctx.i.states.get("info.connection")).toEqual({ val: false, ack: true });
    });
  });

  it("a listener whose bind finishes after the unload is closed at once", async () => {
    const ctx = setup({ discovery: "always" });
    mocks.listenerStart = () => ctx.i.onUnload(() => undefined);
    try {
      await ctx.i.onReady();
      await flush();
    } finally {
      mocks.listenerStart = undefined;
    }
    expect(mocks.listeners).toHaveLength(1);
    expect(mocks.listeners[0].close).toHaveBeenCalled();
  });

  it("a search asked for while the adapter stops opens no socket and fetches nothing", async () => {
    const ctx = setup({ entered: [] });
    let search: ((target: string, ms: number) => Promise<unknown[]>) | undefined;
    let fetch: ((url: string) => Promise<string>) | undefined;
    mocks.discoverYamaha.mockImplementation((deps: unknown) => {
      ({ search, fetch } = deps as { search: typeof search; fetch: typeof fetch });
      return Promise.resolve([]);
    });
    await ctx.i.onReady();
    await flush();
    ctx.i.onUnload(() => undefined);
    net.sockets.length = 0;
    await expect(search!("upnp:rootdevice", 5000)).resolves.toEqual([]);
    expect(net.sockets).toHaveLength(0);
    await expect(fetch!("http://192.168.1.20/desc.xml")).rejects.toThrow(/stopping/);
  });

  // Proof test REVIEW B: a device deleted while the start loop had not reached it yet was set up again — header back,
  // counted in the overview.
  it("a device deleted before the start loop reaches it is not set up again", async () => {
    mocks.found = [{ id: "found-one", ip: "192.168.1.20" }];
    const ctx = setup({ discovery: "always" });
    let deleted = false;
    // The user deletes the found card while the first (table) device's header is being written.
    const extend = (ctx.i as unknown as { extendObject: ReturnType<typeof vi.fn> }).extendObject;
    const real = extend.getMockImplementation() as (id: string, obj: unknown) => Promise<unknown>;
    extend.mockImplementation(async (id: string, obj: unknown) => {
      if (id === "Living_room.info.connection" && !deleted) {
        deleted = true;
        await ctx.i.removeDevice("found-one");
      }
      return real(id, obj);
    });
    await ctx.i.onReady();
    await flush();
    expect(deleted).toBe(true);
    expect(ctx.i.objects.has("found-one")).toBe(false);
    expect(ctx.i.deviceRecords.has("found-one")).toBe(false);
    expect(ctx.calls.map(c => c.device.id)).toEqual(["Living_room"]);
    expect(ctx.i.states.get("info.devicesTotal")?.val).toBe(1);
  });

  // Proof test REVIEW J: the first setup searched the network, and the background search ran right behind it.
  it("the first setup searches the network once", async () => {
    mocks.discoverYamaha.mockResolvedValue([
      {
        ip: "192.168.1.20",
        name: "Wohnzimmer",
        model: "WX-030",
        identity: { serial: "0A1B2B3C", mac: "00A0DE0A1B2C" },
      },
    ]);
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    expect(mocks.discoverYamaha).toHaveBeenCalledTimes(1);
    expect(ctx.calls.map(c => c.device.ip)).toEqual(["192.168.1.20"]);
  });
});

describe("Yamaha teardown races (audit 2026-09-02)", () => {
  it("does not start a device the background search hands over after unload", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    let release: (found: Array<{ ip: string; name: string }>) => void = () => undefined;
    mocks.discoverYamaha.mockImplementation(() => new Promise(resolve => (release = resolve)));
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    expect(ctx.calls.map(c => c.device.ip)).toEqual(["192.168.1.20"]);
    ctx.i.onUnload(vi.fn());
    // The search outlived the adapter: a device started now would hold sockets and timers
    // on an instance that is already gone.
    release([{ ip: "192.168.1.21", name: "WX-021" }]);
    await flush();
    expect(ctx.calls.map(c => c.device.ip)).toEqual(["192.168.1.20"]);
    // Nor does a stopped adapter announce a find it will not act on.
    expect(ctx.i.log.info).not.toHaveBeenCalledWith(expect.stringContaining("discovery found"));
  });

  it("does not bring the instance up when the initial network search ends after unload", async () => {
    // First setup without remembered devices: onReady waits for the search. A stop in that
    // window used to be ignored — the push socket, the subscriptions and every found device
    // came up afterwards on a dead instance, with no onUnload left to close them.
    let release: (found: Array<{ ip: string; name: string }>) => void = () => undefined;
    mocks.discoverYamaha.mockImplementation(() => new Promise(resolve => (release = resolve)));
    const ctx = setup({ entered: [] });
    const ready = ctx.i.onReady();
    await flush();
    ctx.i.onUnload(vi.fn());
    release([{ ip: "192.168.1.21", name: "WX-021" }]);
    await ready;
    await flush();
    expect(ctx.calls).toEqual([]);
    expect(mocks.pushReceivers).toHaveLength(0);
    expect(ctx.i.subscribed).toEqual([]);
  });

  it("refuses to arm timers and keepalives for the transports after unload", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const deps = ctx.calls[0].deps;
    ctx.i.onUnload(vi.fn());
    ctx.i.setTimeout.mockClear();
    ctx.i.setInterval.mockClear();
    // A connect attempt still in flight resolves into a closing adapter — the framework
    // would refuse the timer with a warn line per attempt, so the deps refuse it quietly.
    const timer = (deps.timers as unknown as { schedule(cb: () => void, ms: number): unknown }).schedule(
      () => undefined,
      10,
    );
    expect(timer).toBeUndefined();
    expect(ctx.i.setTimeout).not.toHaveBeenCalled();
    const stop = (deps.scheduleKeepalive as (h: () => void, ms: number) => () => void)(() => undefined, 20);
    expect(ctx.i.setInterval).not.toHaveBeenCalled();
    expect(() => stop()).not.toThrow();
  });
});

describe("Yamaha probe memory persistence (audit 2026-09-02)", () => {
  it("restores the remembered device answers from the device object", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room", {
      type: "device",
      common: {},
      native: {
        probeCache: JSON.stringify({ __schema: DISCOVERY_SCHEMA, xmlModel: "RX-V771", features: { zones: [] } }),
      },
    });
    await ctx.i.onReady();
    await flush();
    const memory = ctx.calls[0].deps.probeMemory as unknown as { remembered(key: string): unknown };
    // This is what makes a restart fast — without it every start re-asks everything.
    expect(memory.remembered("xmlModel")).toBe("RX-V771");
    expect(memory.remembered("features")).toEqual({ zones: [] });
  });

  it("starts with an empty memory when the stored value is not a JSON object", async () => {
    for (const stored of ["not json", JSON.stringify([1, 2]), JSON.stringify("text"), 42]) {
      const ctx = setup();
      ctx.i.objects.set("Living_room", { type: "device", common: {}, native: { probeCache: stored } });
      await ctx.i.onReady();
      await flush();
      const memory = ctx.calls[0].deps.probeMemory as unknown as { remembered(key: string): unknown };
      // A hand-edited or half-written object must not feed the tree from invented answers —
      // not even an array's or a string's index positions as keys.
      expect(memory.remembered("xmlModel")).toBeUndefined();
      expect(memory.remembered("0")).toBeUndefined();
    }
  });
});

describe("per-device memory and the discovery schema (2.6.0)", () => {
  it("drops a probe memory learned under another discovery schema and says so", async () => {
    const ctx = setup();
    ctx.i.objects.set("Living_room", {
      type: "device",
      common: {},
      native: { probeCache: JSON.stringify({ __schema: DISCOVERY_SCHEMA - 1, xmlModel: "RX-V771" }) },
    });
    await ctx.i.onReady();
    await flush();
    const memory = ctx.calls[0].deps.probeMemory as unknown as { remembered(key: string): unknown };
    // The remembered answers were turned into objects by an older discovery logic — the device
    // is re-learned with the current one on this very connect.
    expect(memory.remembered("xmlModel")).toBeUndefined();
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("discovery logic changed"));
  });

  it("drops a YNCA subunit snapshot of another discovery schema like a model mismatch", async () => {
    const ctx = setup();
    const snapshot = { schema: DISCOVERY_SCHEMA - 1, subunits: ["MAIN"], model: "RX-V685", firmware: "1.93" };
    ctx.i.objects.set("Living_room", { type: "device", common: {}, native: { yncaAvail: snapshot } });
    await ctx.i.onReady();
    await flush();
    const cache = ctx.calls[0].deps.yncaSubunitCache as unknown as { get(): unknown };
    expect(cache.get()).toBeUndefined();
  });

  it("coalesces the profile writes of one device: three changes within the window, one write of the file", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const extendObject = (ctx.i as unknown as { extendObject: ReturnType<typeof vi.fn> }).extendObject;
    extendObject.mockClear();
    ctx.i.setTimeout.mockClear();
    const memory = ctx.calls[0].deps.probeMemory as unknown as { set(key: string, value: unknown): void };
    memory.set("a", 1);
    memory.set("b", 2);
    memory.set("c", 3);
    // Nothing written yet — one timer armed for the device …
    expect(profileFileOf()).toBeUndefined();
    expect(ctx.i.setTimeout).toHaveBeenCalledTimes(1);
    // … and when it fires, ONE write carries the latest snapshot — into the profile file, not the device object.
    (ctx.i.setTimeout.mock.calls[0][0] as () => void)();
    await vi.waitFor(() => expect(profileFileOf()?.Living_room).toBeDefined());
    const stored = profileFileOf()?.Living_room;
    expect(stored?.schema).toBe(DISCOVERY_SCHEMA);
    expect(stored?.memory).toMatchObject({ a: 1, b: 2, c: 3 });
    expect(extendObject.mock.calls.filter(call => call[0] === "Living_room")).toEqual([]);
  });

  it("flushes a pending profile write on unload, before the callback", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const memory = ctx.calls[0].deps.probeMemory as unknown as { set(key: string, value: unknown): void };
    memory.set("late", true);
    expect(profileFileOf()).toBeUndefined();
    // The callback comes only after the write — the host tears the process down on it.
    let atCallback: Record<string, ProfileEntry> | undefined;
    const cb = vi.fn(() => {
      atCallback = profileFileOf();
    });
    ctx.i.onUnload(cb);
    // The pending snapshot is written now (behind the device's write queue); its timer is
    // cleared, not left to fire on a dead adapter.
    expect(ctx.i.clearTimeout).toHaveBeenCalled();
    await vi.waitFor(() => expect(cb).toHaveBeenCalledTimes(1));
    expect(atCallback?.Living_room?.memory).toMatchObject({ late: true });
  });

  it("takes over a profile an earlier version left at the device object — the key goes once the file holds it", async () => {
    const ctx = setup();
    const profile = { schema: DISCOVERY_SCHEMA, learnedAt: "2026-11-01T10:00:00.000Z", memory: { xmlModel: "RX-V6A" } };
    ctx.i.objects.set("Living_room", {
      type: "device",
      common: { name: "Living room" },
      native: { [PROFILE_KEY]: JSON.stringify(profile) },
    });
    await ctx.i.onReady();
    await flushPatches(ctx);
    await vi.waitFor(() => expect(profileFileOf()?.Living_room?.memory).toMatchObject({ xmlModel: "RX-V6A" }));
    await vi.waitFor(() => expect(ctx.i.objects.get("Living_room")?.native).toHaveProperty(PROFILE_KEY, null));
  });

  it.each([
    ["no JSON", "{ half"],
    ["no profile map", "[1]"],
  ])("keeps a profile file that holds %s — the run learns in memory only", async (_what, content) => {
    const ctx = setup();
    writeFileSync(join(dataDirs.dir, "profiles.json"), content, "utf8");
    await ctx.i.onReady();
    await flush();
    const memory = ctx.calls[0].deps.probeMemory as unknown as { set(key: string, value: unknown): void };
    memory.set("a", 1);
    await flushPatches(ctx);
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("profiles.json: not written"));
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("Living_room: profile not stored"));
    expect(readFileSync(join(dataDirs.dir, "profiles.json"), "utf8")).toBe(content);
  });

  it("writes nothing over a profile file it could not read", async () => {
    const ctx = setup();
    // Not a missing file: something the adapter cannot read sits in its place.
    mkdirSync(join(dataDirs.dir, "profiles.json"));
    await ctx.i.onReady();
    await flush();
    const memory = ctx.calls[0].deps.probeMemory as unknown as { set(key: string, value: unknown): void };
    memory.set("a", 1);
    await flushPatches(ctx);
    expect(ctx.i.log.debug).toHaveBeenCalledWith(expect.stringContaining("Living_room: profile not stored"));
    expect(readdirSync(join(dataDirs.dir, "profiles.json"))).toEqual([]);
  });

  it("removeDevice takes the device's profile out of the profile file — the others stay", async () => {
    mocks.found = [{ id: "RX-V685", ip: "192.168.1.20" }];
    const other = { schema: DISCOVERY_SCHEMA, memory: { xmlModel: "RX-V6A" } };
    writeFileSync(
      join(dataDirs.dir, "profiles.json"),
      JSON.stringify({ "RX-V685": { schema: DISCOVERY_SCHEMA, memory: { xmlModel: "RX-V685" } }, Other: other }),
    );
    const ctx = setup({ entered: [] });
    await ctx.i.onReady();
    await flush();
    await ctx.i.removeDevice("RX-V685");
    await vi.waitFor(() => expect(profileFileOf()).toEqual({ Other: other }));
  });
});

// Three operating modes out of two independent things: the device table and the `discovery`
// setting. Before 2.9.0 the table WAS the switch, so mixed operation did not exist and making
// one discovered device manual took every other one down with it.
describe("the device table and the network search side by side", () => {
  const started = (ctx: Ctx): string[] => ctx.calls.map(call => call.device.id).sort();

  it("auto: searches while the table is empty — what every installation did before", async () => {
    mocks.found = [{ id: "Found", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [], discovery: "auto" });
    await ctx.i.onReady();
    await flush();
    expect(started(ctx)).toEqual(["Found"]);
  });

  it("auto: a filled table turns the search off — the upgrade keeps behaving as it did", async () => {
    mocks.found = [{ id: "Found", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [{ name: "Typed", ip: "192.168.1.10" }], discovery: "auto" });
    await ctx.i.onReady();
    await flush();
    expect(started(ctx)).toEqual(["Typed"]);
  });

  it("auto: a table holding only migrated rows keeps the search on — nobody typed those addresses", async () => {
    // The 0.5.4 upgrade writes `{ name: ip, ip }`; under `auto` that row used to switch the
    // search off, and a migrated device that moved was never found again.
    mocks.found = [{ id: "Found", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [{ name: "192.168.1.10", ip: "192.168.1.10" }], discovery: "auto" });
    await ctx.i.onReady();
    await flush();
    expect(started(ctx)).toEqual(["192_168_1_10", "Found"]);
  });

  it("auto: one typed row next to a migrated one turns the search off, as before", async () => {
    mocks.found = [{ id: "Found", ip: "192.168.1.20" }];
    const ctx = setup({
      entered: [
        { name: "192.168.1.10", ip: "192.168.1.10" },
        { name: "Typed", ip: "192.168.1.11" },
      ],
      discovery: "auto",
    });
    await ctx.i.onReady();
    await flush();
    expect(started(ctx)).toEqual(["192_168_1_10", "Typed"]);
  });

  it("always, with rows and nothing remembered: the rows start at once, the search runs behind them", async () => {
    // A find is read against the RUNNING rows (their identity, their offline state) — a search
    // that ran before the rows would take a moved row for a stranger and start it twice.
    let release: (found: Array<{ ip: string; name: string }>) => void = () => undefined;
    mocks.discoverYamaha.mockReturnValueOnce(
      new Promise<Array<{ ip: string; name: string }>>(resolve => {
        release = resolve;
      }),
    );
    const ctx = setup({ entered: [{ name: "Typed", ip: "192.168.1.10" }], discovery: "always" });
    await ctx.i.onReady();
    expect(started(ctx)).toEqual(["Typed"]); // onReady did not wait for the search
    release([{ ip: "192.168.1.20", name: "Found" }]);
    await flush();
    expect(started(ctx)).toEqual(["Typed", "found"]); // `started` sorts; the order was proven above
  });

  it("always: mixed operation — the typed device and the found ones run together", async () => {
    mocks.found = [{ id: "Found", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [{ name: "Typed", ip: "192.168.1.10" }], discovery: "always" });
    await ctx.i.onReady();
    await flush();
    expect(started(ctx)).toEqual(["Found", "Typed"]);
  });

  it("never: the table alone, even with devices remembered from an earlier search", async () => {
    mocks.found = [{ id: "Found", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [{ name: "Typed", ip: "192.168.1.10" }], discovery: "never" });
    await ctx.i.onReady();
    await flush();
    expect(started(ctx)).toEqual(["Typed"]);
  });

  it("a missing setting reads as auto — an upgraded instance has no value written", async () => {
    mocks.found = [{ id: "Found", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [] });
    delete ctx.i.config.discovery;
    await ctx.i.onReady();
    await flush();
    expect(started(ctx)).toEqual(["Found"]);
  });

  it("counts the configured devices in the start-up line — the found ones report themselves", async () => {
    mocks.found = [
      { id: "Found", ip: "192.168.1.20" },
      { id: "Other", ip: "192.168.1.21" },
    ];
    const ctx = setup({ entered: [{ name: "Typed", ip: "192.168.1.10" }], discovery: "always" });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.log.debug).toHaveBeenCalledWith("connecting 1 configured device(s)");
    expect(ctx.i.log.info.mock.calls.some(c => String(c[0]).includes("configured device"))).toBe(false);
  });

  it("reads the object tree once at start — the snapshot and the cleanup share the listing", async () => {
    const ctx = setup();
    const objectsRead = (ctx.i as unknown as { getAdapterObjectsAsync: ReturnType<typeof vi.fn> })
      .getAdapterObjectsAsync;
    await ctx.i.onReady();
    await flush();
    expect(objectsRead).toHaveBeenCalledTimes(1);
  });

  // Review 2026-10-05, C4 / Y-27: `native.source` was written on every start and read nowhere — exactly the "how a device
  // got into the list" marker Y-27 rules out. In memory the origin still drives behaviour (a typed address is the user's).
  it("marks nowhere how a device got into the list, and takes an old marker off once", async () => {
    mocks.found = [{ id: "Found", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [{ name: "Typed", ip: "192.168.1.10" }], discovery: "always" });
    ctx.i.objects.set("Found", {
      type: "device",
      common: { name: "Found", custom: { "history.0": { enabled: true } } },
      native: { source: "discovered", label: "Kitchen", labelRank: LABEL_RANK.user },
    });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.get("Typed")?.native).not.toHaveProperty("source");
    const found = ctx.i.objects.get("Found") as { common: Record<string, unknown>; native: Record<string, unknown> };
    expect(found.native).not.toHaveProperty("source");
    // The rest of the object stays: the header and everything a user attached.
    expect(found.native).toMatchObject({ label: "Kitchen", labelRank: LABEL_RANK.user });
    expect(found.common).toMatchObject({ name: "Kitchen", custom: { "history.0": { enabled: true } } });
    expect(ctx.i.deviceRecords.get("Typed")?.source).toBe("manual");
    expect(ctx.i.deviceRecords.get("Found")?.source).toBe("discovered");
  });

  it("only a discovered device arms the search that can find it again", async () => {
    mocks.found = [{ id: "Found", ip: "192.168.1.20" }];
    const ctx = setup({ entered: [{ name: "Typed", ip: "192.168.1.10" }], discovery: "always" });
    await ctx.i.onReady();
    await flush();
    const armed = (): unknown[] => ctx.i.setTimeout.mock.calls.filter(c => Number(c[1]) > 200000);
    const before = armed().length;
    // A device whose address the user typed cannot have "moved" — it is simply off.
    ctx.i.reportConnection("Typed", false);
    expect(armed()).toHaveLength(before);
    ctx.i.reportConnection("Found", false);
    expect(armed().length).toBeGreaterThan(before);
  });
});

// The switch is a DEVICE setting now, and turning it has to reach the object AND the value on it
// — in that order. A value written against the old definition is out of range, and the
// js-controller says so on every refresh (the defect 2.8.0 fixed for the device's own scale
// change; the same trap is here).
describe("the percent switch on and off again (review 2026-10-05, A24/A34)", () => {
  // Proof test percent-unit: a MusicCast speaker declares its own step count with NO unit. Percent on wrote "%", and
  // back on the device scale the merge kept it: 0…60 steps labelled "%" for good (Y-05).
  it("back on the device's own scale, a unit-less volume loses the percent unit", async () => {
    const ctx = setup();
    const internals = ctx.i as unknown as {
      writePresented(id: string, def: unknown): Promise<void>;
      known: { get(id: string): { common: Record<string, unknown> } | undefined };
    };
    const speaker = {
      id: "volume",
      type: "state",
      common: {
        name: "Volume",
        type: "number",
        role: "level.volume",
        read: true,
        write: true,
        min: 0,
        max: 60,
        step: 1,
      },
    };
    await internals.writePresented("wx.volume", speaker);
    await ctx.i.setVolumePercent("wx", true);
    expect(internals.known.get("wx.volume")?.common).toMatchObject({ unit: "%", min: 0, max: 100, step: 0.5 });
    await ctx.i.setVolumePercent("wx", false);
    const after = internals.known.get("wx.volume")?.common;
    expect(after).toMatchObject({ min: 0, max: 60, step: 1 });
    expect(after).not.toHaveProperty("unit");
    expect((ctx.i.objects.get("wx.volume")?.common as Record<string, unknown>).unit).toBeUndefined();
  });

  // Proof test REVIEW G: a report that arrived while the switch was applied was converted twice — −40 dB → 50.5 % →
  // read again as decibels → 100 %.
  it("a volume report during the switch is converted once", async () => {
    const dbVolume = {
      type: "state",
      common: { type: "number", role: "level.volume", write: true, min: -80.5, max: 0, step: 0.5, unit: "dB" },
    };
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const deps = ctx.calls[0].deps;
    const upsert = deps.upsertObject as (id: string, def: unknown) => Promise<void>;
    const setStateAck = deps.setStateAck as (id: string, value: unknown) => void;
    await upsert("Living_room.volume", dbVolume);
    setStateAck("Living_room.volume", -40);
    await flush();
    const internals = ctx.i as unknown as { extendObject: ReturnType<typeof vi.fn> };
    const realExtend = internals.extendObject.getMockImplementation() as (id: string, o: unknown) => Promise<void>;
    internals.extendObject.mockImplementation(async (id: string, obj: unknown) => {
      await realExtend(id, obj);
      if ((obj as { native?: { volumeAsPercent?: unknown } }).native?.volumeAsPercent === true) {
        // the receiver re-reports its (unchanged) volume while the switch is being applied
        setStateAck("Living_room.volume", -40);
        await flush();
      }
    });
    await ctx.i.setVolumePercent("Living_room", true);
    await flush();
    expect(ctx.i.states.get("Living_room.volume")?.val).toBe(50.5);
    // And back: the device's own value, not a percentage read as decibels.
    internals.extendObject.mockImplementation(realExtend);
    await ctx.i.setVolumePercent("Living_room", false);
    await flush();
    expect(ctx.i.states.get("Living_room.volume")?.val).toBe(-40);
  });
});

describe("switching one device to percent while the adapter runs", () => {
  const dbVolume = {
    type: "state",
    common: { type: "number", role: "level.volume", write: true, min: -80.5, max: 0, step: 0.5, unit: "dB" },
  };

  it("rebuilds the datapoint and converts the value that stands on it, both ways", async () => {
    const ctx = setup({
      entered: [
        { name: "Living room", ip: "192.168.1.10" },
        { name: "Kitchen", ip: "192.168.1.11" },
      ],
    });
    await ctx.i.onReady();
    await flush();
    for (const call of ctx.calls) {
      const upsert = call.deps.upsertObject as (id: string, def: unknown) => Promise<void>;
      const ack = call.deps.setStateAck as (id: string, value: unknown) => void;
      await upsert(`${call.device.id}.volume`, dbVolume);
      ack(`${call.device.id}.volume`, -40);
    }
    expect(ctx.i.states.get("Living_room.volume")).toEqual({ val: -40, ack: true });

    await ctx.i.setVolumePercent("Living_room", true);

    expect(ctx.i.objects.get("Living_room.volume")?.common).toMatchObject({ min: 0, max: 100, unit: "%" });
    // -40 dB sits 40.5 of the 80.5 dB above the floor: 50.31 %, on the half-percent grid 50.5.
    expect(ctx.i.states.get("Living_room.volume")).toEqual({ val: 50.5, ack: true });
    // The other device on the same instance is untouched — that is the whole point.
    expect(ctx.i.objects.get("Kitchen.volume")?.common).toMatchObject({ unit: "dB" });
    expect(ctx.i.states.get("Kitchen.volume")).toEqual({ val: -40, ack: true });

    await ctx.i.setVolumePercent("Living_room", false);
    expect(ctx.i.objects.get("Living_room.volume")?.common).toMatchObject({ unit: "dB" });
    expect(ctx.i.states.get("Living_room.volume")?.val).toBe(-40);
  });

  it("writes the answer to the device object, so a restart keeps it", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    await ctx.i.setVolumePercent("Living_room", true);
    expect((ctx.i.objects.get("Living_room")?.native as { volumeAsPercent?: boolean }).volumeAsPercent).toBe(true);
  });

  it("a device's own answer beats the instance switch it once inherited", async () => {
    const ctx = setup();
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { volumeAsPercent: true } });
    // The user turned THIS device back to the scale its receiver shows. The instance value from
    // 2.8.0 is still sitting in the instance object and must not undo that.
    ctx.i.objects.set("Living_room", { type: "device", common: {}, native: { volumeAsPercent: false } });
    await ctx.i.onReady();
    await flush();
    // Every known device carries its own answer: the old key goes (one write, the start ends).
    expect(
      (ctx.i.foreignObjects.get("system.adapter.yamaha.0")?.native as Record<string, unknown>).volumeAsPercent,
    ).toBeNull();
    const next = nextStart(ctx);
    await next.i.onReady();
    await flush();
    const upsert = next.calls[0].deps.upsertObject as (id: string, def: unknown) => Promise<void>;
    await upsert("Living_room.volume", dbVolume);
    expect(next.i.objects.get("Living_room.volume")?.common).toMatchObject({ unit: "dB" });
    expect((next.i.objects.get("Living_room")?.native as { volumeAsPercent?: boolean }).volumeAsPercent).toBe(false);
  });

  // js-controller never deletes a native key: every key an earlier release declared stayed in
  // every installation for good. The old percent switch goes once every known device carries its
  // own answer — dropped first, the inheritance would have nothing left to inherit (round 38).
  it("the settings an earlier release declared go at once, the percent switch once every device took it down", async () => {
    mocks.found = [{ id: "Found_one", ip: "192.168.1.99" }];
    const ctx = setup();
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", {
      native: { volumeAsPercent: true, intervall: 30, useRealtime: true, hasXmlDevice: false, webserverPort: 8080 },
    });
    await ctx.i.onReady();
    await flush();
    // Every known device has its object — the device list lives there —, so each takes the switch down at once.
    expect((ctx.i.objects.get("Living_room")?.native as { volumeAsPercent?: boolean }).volumeAsPercent).toBe(true);
    expect((ctx.i.objects.get("Found_one")?.native as { volumeAsPercent?: boolean }).volumeAsPercent).toBe(true);
    const native = (ctx.i.foreignObjects.get("system.adapter.yamaha.0") as { native: Record<string, unknown> }).native;
    expect(native).toMatchObject({
      volumeAsPercent: null,
      intervall: null,
      useRealtime: null,
      hasXmlDevice: null,
      webserverPort: null,
    });
  });

  it("the percent switch stays while the device objects cannot be read — an empty list proves nothing", async () => {
    const ctx = setup();
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { volumeAsPercent: true } });
    ctx.i.getDevicesAsync.mockRejectedValue(new Error("objects db timeout"));
    await ctx.i.onReady();
    await flush();
    const native = (ctx.i.foreignObjects.get("system.adapter.yamaha.0") as { native: Record<string, unknown> }).native;
    expect(native.volumeAsPercent).toBe(true);
  });

  it("the percent switch stays while the device list has not moved into the device objects whole", async () => {
    mocks.discoveredStore.fileUnreadable = true;
    const ctx = setup({ entered: [] });
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", {
      native: { devices: [{ name: "Kitchen", ip: "192.168.1.11" }], volumeAsPercent: true },
    });
    await ctx.i.onReady();
    await flush();
    const native = (ctx.i.foreignObjects.get("system.adapter.yamaha.0") as { native: Record<string, unknown> }).native;
    expect(native.volumeAsPercent).toBe(true);
    expect(native.devices).toEqual([{ name: "Kitchen", ip: "192.168.1.11" }]);
  });

  it("an idle device takes the old percent switch down at its object, and the key goes", async () => {
    mocks.found = [{ id: "Found_one", ip: "192.168.1.99" }];
    const ctx = setup({ entered: [], discovery: "never" });
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", {
      native: { discovery: "never", volumeAsPercent: true, intervall: 30 },
    });
    await ctx.i.onReady();
    await flush();
    const native = (ctx.i.foreignObjects.get("system.adapter.yamaha.0") as { native: Record<string, unknown> }).native;
    expect(native.intervall).toBeNull();
    expect(native.volumeAsPercent).toBeNull();
    expect((ctx.i.objects.get("Found_one")?.native as { volumeAsPercent?: boolean }).volumeAsPercent).toBe(true);
  });

  // A delete whose tree removal failed leaves the object behind; the start cleanup takes it, not the hand-over.
  it("a device the user deleted takes the old percent switch down nowhere", async () => {
    mocks.found = [
      { id: "Found_one", ip: "192.168.1.99" },
      { id: "Deleted_one", ip: "192.168.1.98" },
    ];
    mocks.discoveredStore.excluded = [{ id: "Deleted_one", ip: "192.168.1.98" }];
    const ctx = setup();
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { volumeAsPercent: true } });
    await ctx.i.onReady();
    await flush();
    const tookDown = (ctx.i as unknown as { extendObject: ReturnType<typeof vi.fn> }).extendObject.mock.calls
      .filter(call => (call[1] as { native?: { volumeAsPercent?: unknown } }).native?.volumeAsPercent === true)
      .map(call => call[0] as string);
    expect(tookDown).toEqual(["Living_room", "Found_one"]);
  });

  it("an upgraded instance hands its old instance-wide switch to every device, once", async () => {
    const ctx = setup();
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { volumeAsPercent: true } });
    await ctx.i.onReady();
    await flush();
    // Inherited AND written down: the next start reads the device's own answer, so turning one
    // device back does not get undone by the instance value still sitting there.
    expect((ctx.i.objects.get("Living_room")?.native as { volumeAsPercent?: boolean }).volumeAsPercent).toBe(true);
  });
});

describe("Yamaha writes only what changed (audit 2026-09-15 — setStateChangedAsync)", () => {
  /**
   * Fire every pending supervisor retry timer (jittered 1 s, 2 s, 4 s … backoff) once.
   *
   * @param ctx the adapter under test
   */
  const retry = async (ctx: Ctx): Promise<void> => {
    const pending = ctx.i.setTimeout.mock.calls.filter(c => Number(c[1]) > 0 && Number(c[1]) <= 60000);
    ctx.i.setTimeout.mockClear();
    for (const call of pending) {
      (call[0] as () => void)();
    }
    await flush();
  };
  const writesOf = (ctx: Ctx, id: string): number => ctx.i.writes.filter(w => w === id).length;

  it("stamps a device that never answers once — three failed attempts add no write", async () => {
    const ctx = setup({}, { failIds: ["Living_room"] });
    await ctx.i.onReady();
    await flush();
    await retry(ctx);
    await retry(ctx);
    await retry(ctx);
    expect(ctx.calls.length).toBeGreaterThanOrEqual(4);
    // The disconnected stamp before the first attempt is the one write; every failed attempt
    // reports the same false again and the database already holds it.
    expect(writesOf(ctx, "Living_room.info.connection")).toBe(1);
    for (const proto of ["ynca", "yxc", "xml"]) {
      expect(writesOf(ctx, `Living_room.info.transports.${proto}`)).toBe(1);
    }
    expect(writesOf(ctx, "info.connection")).toBe(1);
    expect(writesOf(ctx, "info.devicesOnline")).toBe(1);
    expect(writesOf(ctx, "info.devicesAllOnline")).toBe(1);
    // The rediscovery arming and the reporting itself still happen on every attempt.
    expect(ctx.i.states.get("Living_room.info.connection")).toEqual({ val: false, ack: true });
  });

  it("writes a repeated identical report once, and a changed one again", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;
    setStateAck("Living_room.volume", -30);
    setStateAck("Living_room.volume", -30);
    setStateAck("Living_room.volume", -30);
    await flush();
    expect(writesOf(ctx, "Living_room.volume")).toBe(1);
    setStateAck("Living_room.volume", -29);
    await flush();
    expect(writesOf(ctx, "Living_room.volume")).toBe(2);
  });

  // A state only the adapter writes is compared in memory — never a database read, not even the first time:
  // after the start's bulk read a state the mirror does not hold has no value (round 77 resource check); a
  // writable one keeps the database compare, which corrects a lost user command (audit 2026-09-29, E3).
  it("the start marker info.connection is compared in memory — the manifest declares it read-only", async () => {
    const ctx = setup();
    (ctx.i as unknown as { ioPack: unknown }).ioPack = {
      instanceObjects: [
        { _id: "info.connection", type: "state", common: { write: false } },
        { _id: "info.devicesTotal", type: "state", common: { write: true } },
      ],
    };
    ctx.i.states.set("info.connection", { val: false, ack: true });
    await ctx.i.onReady();
    await flush();
    const changedAsync = (ctx.i as unknown as { setStateChangedAsync: { mock: { calls: unknown[][] } } })
      .setStateChangedAsync;
    expect(changedAsync.mock.calls.filter(c => c[0] === "info.connection")).toHaveLength(0);
  });

  it("a writable state keeps the database compare — it corrects a lost user command", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const deps = ctx.calls[0].deps;
    const upsert = deps.upsertObject as (id: string, def: unknown) => Promise<void>;
    const setStateAck = deps.setStateAck as (id: string, value: unknown) => void;
    await upsert("Living_room.sound.direct", {
      id: "sound.direct",
      type: "state",
      common: { name: "Direct", type: "boolean", role: "switch", read: true, write: true },
    });
    setStateAck("Living_room.sound.direct", true);
    await flush();
    const changedAsync = (ctx.i as unknown as { setStateChangedAsync: { mock: { calls: unknown[][] } } })
      .setStateChangedAsync;
    expect(changedAsync.mock.calls.filter(c => c[0] === "Living_room.sound.direct").length).toBeGreaterThan(0);
  });

  // Werkbank lab 2026-10-07 13:13: a stop that arrives before the start's bulk read wrote the three offline markers
  // through the database compare — one read each. A read-only state the mirror cannot judge is written, never read.
  describe("an unload before the start's bulk read went in", () => {
    const MARKERS = ["info.connection", "info.devicesOnline", "info.devicesAllOnline"];
    const prepared = (bulk: () => Promise<Record<string, unknown>>): Ctx => {
      const ctx = setup();
      (ctx.i as unknown as { ioPack: unknown }).ioPack = {
        instanceObjects: MARKERS.map(id => ({ _id: id, type: "state", common: { write: false } })),
      };
      (
        ctx.i as unknown as { getStatesAsync: { mockImplementation(f: unknown): void } }
      ).getStatesAsync.mockImplementation(bulk);
      return ctx;
    };
    const asked = (ctx: Ctx): unknown[] =>
      (ctx.i as unknown as { setStateChangedAsync: { mock: { calls: unknown[][] } } }).setStateChangedAsync.mock.calls
        .map(c => c[0])
        .filter(id => MARKERS.includes(id as string));

    it("writes the offline markers without reading them, while the bulk read still runs", async () => {
      let release: (states: Record<string, unknown>) => void = () => undefined;
      const ctx = prepared(() => new Promise(resolve => (release = resolve)));
      const ready = ctx.i.onReady();
      await flush();
      const unloaded = new Promise<void>(resolve => ctx.i.onUnload(resolve));
      await flush();
      release({});
      await ready;
      await unloaded;
      expect(asked(ctx)).toEqual([]);
      for (const id of MARKERS) {
        expect(writesOf(ctx, id)).toBeGreaterThanOrEqual(1);
      }
    });

    it("writes the offline markers without reading them when the bulk read failed", async () => {
      const ctx = prepared(() => Promise.reject(new Error("states database gone")));
      await ctx.i.onReady();
      await flush();
      await new Promise<void>(resolve => ctx.i.onUnload(resolve));
      await flush();
      expect(asked(ctx)).toEqual([]);
    });
  });

  it("a read-only state never asks the database, and is written once", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const deps = ctx.calls[0].deps;
    const upsert = deps.upsertObject as (id: string, def: unknown) => Promise<void>;
    const setStateAck = deps.setStateAck as (id: string, value: unknown) => void;
    await upsert("Living_room.sound.signal.format", {
      id: "sound.signal.format",
      type: "state",
      common: { name: "Format", type: "string", role: "text", read: true, write: false },
    });
    setStateAck("Living_room.sound.signal.format", "PCM");
    await flush();
    setStateAck("Living_room.sound.signal.format", "PCM");
    await flush();
    const changedAsync = (ctx.i as unknown as { setStateChangedAsync: { mock: { calls: unknown[][] } } })
      .setStateChangedAsync;
    const asked = changedAsync.mock.calls.filter(c => c[0] === "Living_room.sound.signal.format");
    expect(asked).toHaveLength(0);
    expect(writesOf(ctx, "Living_room.sound.signal.format")).toBe(1);
  });

  it("confirms a user's write even when the device echoes the value it already had", async () => {
    // A lost command leaves the datapoint at ack:false with the wished value; the next report
    // carries the device's real value — written even if it equals the last acked one, because
    // the acknowledgement itself is the change (js-controller compares ack too).
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;
    setStateAck("Living_room.power", false);
    await flush();
    ctx.i.states.set("Living_room.power", { val: false, ack: false });
    setStateAck("Living_room.power", false);
    await flush();
    expect(writesOf(ctx, "Living_room.power")).toBe(2);
    expect(ctx.i.states.get("Living_room.power")).toEqual({ val: false, ack: true });
  });

  it("does not rewrite a value the database still holds from the previous run", async () => {
    const ctx = setup();
    ctx.i.states.set("Living_room.power", { val: true, ack: true });
    await ctx.i.onReady();
    await flush();
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;
    setStateAck("Living_room.power", true);
    await flush();
    expect(writesOf(ctx, "Living_room.power")).toBe(0);
    setStateAck("Living_room.power", false);
    await flush();
    expect(writesOf(ctx, "Living_room.power")).toBe(1);
  });

  it("runs the icon and name updaters on the first model report of a run and on a model change only", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;
    const objectReads = (ctx.i as unknown as { getObjectAsync: ReturnType<typeof vi.fn> }).getObjectAsync;
    objectReads.mockClear();
    setStateAck("Living_room.info.model", "RX-V6A");
    await flush();
    const readsAfterFirst = objectReads.mock.calls.filter(c => c[0] === "Living_room").length;
    expect(readsAfterFirst).toBeGreaterThanOrEqual(1);
    // The YNCA keepalive re-reports the same model every 30 s — nothing to look up again.
    setStateAck("Living_room.info.model", "RX-V6A");
    setStateAck("Living_room.info.model", "RX-V6A");
    await flush();
    expect(objectReads.mock.calls.filter(c => c[0] === "Living_room")).toHaveLength(readsAfterFirst);
    setStateAck("Living_room.info.model", "YAS-209");
    await flush();
    expect(objectReads.mock.calls.filter(c => c[0] === "Living_room").length).toBeGreaterThan(readsAfterFirst);
    expect(ctx.i.objects.get("Living_room")?.common).toMatchObject({
      icon: expect.stringContaining("data:image/svg+xml"),
    });
  });

  it("forgets the model gate with the device, so a re-added device gets its icon again", async () => {
    const ctx = setup();
    await ctx.i.onReady();
    await flush();
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;
    setStateAck("Living_room.info.model", "RX-V6A");
    await flush();
    const record = ctx.i.deviceRecords.get("Living_room")!;
    await ctx.i.removeDevice("Living_room");
    ctx.i.removed.delete("Living_room");
    await ctx.i.startDevice(record, ctx.i.pushReceiver);
    await flush();
    const again = ctx.calls.at(-1)!.deps.setStateAck as (id: string, value: unknown) => void;
    const objectReads = (ctx.i as unknown as { getObjectAsync: ReturnType<typeof vi.fn> }).getObjectAsync;
    objectReads.mockClear();
    again("Living_room.info.model", "RX-V6A");
    await flush();
    expect(objectReads.mock.calls.filter(c => c[0] === "Living_room").length).toBeGreaterThanOrEqual(1);
  });
});

describe("device ids since 3.0.0 — the one-time move", () => {
  const office = "wx-030-2b3c";
  const officeSerial = { serial: "0E1A2B3C" };

  /** An installation upgraded from 2.x: "Büro" typed into the table, living at `B_ro`. */
  function upgradedOffice(): Ctx {
    const row = { name: "Büro", ip: "192.168.1.30" };
    const ctx = setup({ entered: [] });
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { devices: [row] } });
    ctx.i.objects.set("B_ro", {
      type: "device",
      common: { name: "Büro", statusStates: { onlineId: "yamaha.0.B_ro.info.connection" } },
      native: { identity: officeSerial, model: "WX-030", label: "Büro", labelRank: 2 },
    });
    ctx.i.objects.set("B_ro.volume", {
      type: "state",
      common: { name: "Volume", type: "number", custom: { "influxdb.0": { enabled: true } } },
      native: {},
    });
    ctx.i.states.set("B_ro.volume", { val: 25, ack: true });
    ctx.i.foreignObjects.set("enum.rooms.office", {
      type: "enum",
      common: { name: "Office", members: ["yamaha.0.B_ro", "hm-rpc.0.X.STATE"] },
      native: {},
    });
    ctx.i.foreignObjects.set("alias.0.office.volume", {
      type: "state",
      common: { name: "Volume", alias: { id: "yamaha.0.B_ro.volume" } },
      native: {},
    });
    return ctx;
  }

  it("carries the device's profile to the new id", async () => {
    const ctx = upgradedOffice();
    const profile = { schema: DISCOVERY_SCHEMA, memory: { xmlModel: "WX-030" } };
    writeFileSync(join(dataDirs.dir, "profiles.json"), JSON.stringify({ B_ro: profile }));
    await ctx.i.onReady();
    await vi.waitFor(() => expect(profileFileOf()?.[office]).toEqual(profile));
  });

  it("moves an upgraded device to its model and serial id at the start, with everything that points at it", async () => {
    const ctx = upgradedOffice();
    await ctx.i.onReady();
    await flush();
    // The device list moves into the device objects, and that one settings write restarts the instance: this start
    // ends after it, with everything below the old device moved and carried — its entry with it.
    expect(ctx.calls).toEqual([]);
    expect(ctx.i.objects.has("B_ro.volume")).toBe(false);
    expect(ctx.i.objects.has("B_ro")).toBe(false);
    expect(ctx.i.states.get(`${office}.volume`)).toEqual({ val: 25, ack: true });
    expect(ctx.i.objects.get(office)?.native).toMatchObject({ idScheme: 3, label: "Büro", labelRank: 2 });
    expect(ctx.i.objects.get(office)?.common).toMatchObject({
      name: "Büro",
      statusStates: { onlineId: `yamaha.0.${office}.info.connection` },
    });
    expect((ctx.i.objects.get(`${office}.volume`)?.common as { custom: unknown }).custom).toEqual({
      "influxdb.0": { enabled: true, aliasId: "yamaha.0.B_ro.volume" },
    });
    // The room is carried BEFORE the write that restarts the instance — the device object's own entry too.
    expect(
      [...((ctx.i.foreignObjects.get("enum.rooms.office")?.common as { members: string[] }).members ?? [])].sort(),
    ).toEqual(["hm-rpc.0.X.STATE", `yamaha.0.${office}`]);
    expect((ctx.i.foreignObjects.get("alias.0.office.volume")?.common as { alias: unknown }).alias).toEqual({
      id: `yamaha.0.${office}.volume`,
    });
    // The typed device's entry carries the new id as its name.
    expect(listsOf(ctx.i).entered).toEqual([{ id: office, name: office, ip: "192.168.1.30" }]);
    expect((ctx.i.foreignObjects.get("system.adapter.yamaha.0")?.native as { devices: unknown }).devices).toBeNull();
    expect(ctx.i.log.info).toHaveBeenCalledWith(`Moved yamaha.0.B_ro → yamaha.0.${office}`);
    expect(ctx.i.restart).not.toHaveBeenCalled();

    // The restart: the journal finds the copy whole, the old device object goes, the device runs.
    const next = nextStart(ctx);
    await next.i.onReady();
    await flush();
    expect(next.calls.map(call => call.device.id)).toEqual([office]);
    expect(next.i.objects.has("B_ro")).toBe(false);
    expect(next.i.log.info).not.toHaveBeenCalledWith(expect.stringContaining("Moved "));
    expect(
      [...((next.i.foreignObjects.get("enum.rooms.office")?.common as { members: string[] }).members ?? [])].sort(),
    ).toEqual(["hm-rpc.0.X.STATE", `yamaha.0.${office}`]);
  });

  it("a start cut off right after its settings write loses no room", async () => {
    // The write restarts the instance: whatever this start would have done after it never happens. Every
    // assignment must already stand under the new id when the settings are written (audit 2026-09-29, A23).
    const ctx = upgradedOffice();
    ctx.i.foreignObjects.set("enum.functions.audio", {
      type: "enum",
      common: { name: "Audio", members: ["yamaha.0.B_ro.volume"] },
      native: {},
    });
    const write = (ctx.i as unknown as { extendForeignObjectAsync: ReturnType<typeof vi.fn> }).extendForeignObjectAsync;
    let membersAtWrite: string[] = [];
    const original = write.getMockImplementation() as (id: string, patch: Record<string, unknown>) => Promise<void>;
    write.mockImplementation((id: string, patch: Record<string, unknown>) => {
      if (id === "system.adapter.yamaha.0") {
        membersAtWrite = (ctx.i.foreignObjects.get("enum.functions.audio")?.common as { members: string[] }).members;
      }
      return original(id, patch);
    });
    await ctx.i.onReady();
    await flush();
    expect(membersAtWrite).toEqual([`yamaha.0.${office}.volume`]);
  });

  it("keeps the room when the delete writes the enums back from a stale cache", async () => {
    // js-controller's delete removes the old ids from every enum and writes each one back WHOLE from
    // the adapter's enum cache — one that may not know the new id yet (enum-carry.ts).
    const ctx = upgradedOffice();
    const stale = JSON.parse(JSON.stringify(ctx.i.foreignObjects.get("enum.rooms.office"))) as {
      common: { members: string[] };
    };
    const del = (ctx.i as unknown as { delObjectAsync: ReturnType<typeof vi.fn> }).delObjectAsync;
    const original = del.getMockImplementation() as (id: string) => Promise<void>;
    del.mockImplementation((id: string) => {
      if (id === "yamaha.0.B_ro.volume") {
        stale.common.members = stale.common.members.filter(member => !member.startsWith("yamaha.0.B_ro"));
        ctx.i.foreignObjects.set("enum.rooms.office", JSON.parse(JSON.stringify(stale)) as Record<string, unknown>);
      }
      return original(id);
    });
    await ctx.i.onReady();
    await flush();
    expect((ctx.i.foreignObjects.get("enum.rooms.office")?.common as { members: string[] }).members).toContain(
      `yamaha.0.${office}`,
    );
  });

  it("moves a found device and renames its record in the discovery store", async () => {
    mocks.found = [{ id: "Yamaha_RX-V685", ip: "192.168.1.40", identity: { serial: "0D6D7E8F" } }];
    const ctx = setup({ entered: [] });
    ctx.i.objects.set("Yamaha_RX-V685", {
      type: "device",
      common: { name: "Wohnzimmer" },
      native: { model: "RX-V685", label: "Wohnzimmer", labelRank: 2 },
    });
    await ctx.i.onReady();
    await flush();
    expect(foundOf(ctx.i).map(record => record.id)).toEqual(["rx-v685-7e8f"]);
    expect(ctx.calls.map(call => call.device.id)).toEqual(["rx-v685-7e8f"]);
    expect(ctx.i.objects.has("Yamaha_RX-V685")).toBe(false);
    expect(ctx.i.foreignObjects.has("system.adapter.yamaha.0")).toBe(false); // no table write, no restart
  });

  it("two upgraded devices of one model whose serials end alike: the second takes the whole serial", async () => {
    mocks.found = [
      { id: "Bad", ip: "192.168.1.31", identity: { serial: "0B11AA22" } },
      { id: "Flur", ip: "192.168.1.32", identity: { serial: "0C33AA22" } },
    ];
    const ctx = setup({ entered: [] });
    ctx.i.objects.set("Bad", { type: "device", common: { name: "Bad" }, native: { model: "WX-010" } });
    ctx.i.objects.set("Flur", { type: "device", common: { name: "Flur" }, native: { model: "WX-010" } });
    await ctx.i.onReady();
    await flush();
    expect(foundOf(ctx.i).map(record => record.id)).toEqual(["wx-010-aa22", "wx-010-0c33aa22"]);
  });

  it("a device marked at the start is not judged again when it connects", async () => {
    mocks.found = [{ id: office, ip: "192.168.1.30", identity: officeSerial }];
    const ctx = setup({ entered: [] });
    ctx.i.objects.set(office, { type: "device", common: { name: "Büro" }, native: { model: "WX-030" } });
    ctx.i.rememberedModelOf = () => "WX-030";
    const extendObject = (ctx.i as unknown as { extendObject: ReturnType<typeof vi.fn> }).extendObject;
    await ctx.i.onReady();
    await flushPatches(ctx);
    // The start marks it once; the listing this start goes on with carries the mark, so the connect decides nothing.
    const marks = extendObject.mock.calls.filter(
      call => call[0] === office && (call[1] as { native?: { idScheme?: unknown } }).native?.idScheme !== undefined,
    );
    expect(marks).toHaveLength(1);
  });

  it("a device already under its final id is only marked — at the start, before it answers", async () => {
    mocks.found = [{ id: office, ip: "192.168.1.30", identity: officeSerial }];
    const ctx = setup({ entered: [] }, { hangIds: [office] });
    ctx.i.objects.set(office, { type: "device", common: { name: "Büro" }, native: { model: "WX-030" } });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.get(office)?.native).toMatchObject({ idScheme: 3 });
    expect(ctx.calls.map(call => call.device.id)).toEqual([office]);
    expect(ctx.i.log.info).not.toHaveBeenCalledWith(expect.stringContaining("Moved "));
    expect(ctx.i.log.warn).not.toHaveBeenCalled();
  });

  it("keeps the id when both of its new ids are held by other devices", async () => {
    mocks.found = [
      { id: "Bad", ip: "192.168.1.31", identity: officeSerial },
      { id: office, ip: "192.168.1.30", identity: { serial: "0F002B3C" } },
      { id: "wx-030-0e1a2b3c", ip: "192.168.1.33", identity: { serial: "0F112B3C" } },
    ];
    const ctx = setup({ entered: [] });
    ctx.i.objects.set("Bad", { type: "device", common: { name: "Bad" }, native: { model: "WX-030" } });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.has("Bad")).toBe(true);
    expect(ctx.i.log.warn).toHaveBeenCalledWith(
      "Bad: its device id would be wx-030-0e1a2b3c, which another device holds — it keeps Bad",
    );
  });

  it("completes a move a previous start was cut short in", async () => {
    const ctx = upgradedOffice();
    const journal = ctx.i.objects.get("B_ro")!;
    ctx.i.objects.set("B_ro", { ...journal, native: { ...(journal.native as object), movingTo: office } });
    // The copy had begun: one object stands already, the device object and its mark do not.
    ctx.i.objects.set(`${office}.volume`, { type: "state", common: { name: "Volume" }, native: {} });
    await ctx.i.onReady();
    await flush();
    const next = nextStart(ctx);
    await next.i.onReady();
    await flush();
    expect(next.calls.map(call => call.device.id)).toEqual([office]);
    expect(next.i.objects.has("B_ro")).toBe(false);
    expect(next.i.objects.get(office)?.native).toMatchObject({ idScheme: 3 });
    expect(next.i.objects.get(office)?.native).not.toHaveProperty("nextId");
  });

  it("two journals of an earlier version naming one target: the first takes it, the second decides afresh", async () => {
    // Before 3.5.0 a journal carried no namespace; before 3.1.0 two devices of one model without a serial, decided in
    // the same run, could name one target (A24).
    mocks.found = [
      { id: "K_che", ip: "192.168.1.50" },
      { id: "Bad", ip: "192.168.1.51" },
    ];
    const ctx = setup({ entered: [] });
    for (const [id, name] of [
      ["Bad", "Bad"],
      ["K_che", "Küche"],
    ]) {
      ctx.i.objects.set(id, { type: "device", common: { name }, native: { movingTo: "rx-v473" } });
      ctx.i.objects.set(`${id}.power`, { type: "state", common: { name: "Power", type: "boolean" }, native: {} });
    }
    ctx.i.rememberedModelOf = () => "RX-V473";
    await ctx.i.onReady();
    await flush();
    expect([...ctx.i.foreignObjects.keys()].filter(id => id.startsWith("rx-v473"))).toEqual([]);
    expect(ctx.calls.map(call => call.device.id).sort()).toEqual(["Bad", "rx-v473"]);
    expect(ctx.i.log.warn).toHaveBeenCalledWith(
      "yamaha.0.Bad is not moved to yamaha.0.rx-v473, yamaha.0.K_che already moves there — yamaha.0.Bad stays as it is",
    );
    expect(ctx.i.objects.get("Bad")?.native).toMatchObject({ nextId: "rx-v473-2" });

    const next = nextStart(ctx);
    await next.i.onReady();
    await flush();
    expect(
      foundOf(next.i)
        .map(record => record.id)
        .sort(),
    ).toEqual(["rx-v473", "rx-v473-2"]);
    expect(next.i.objects.has("rx-v473.power")).toBe(true);
    expect(next.i.objects.has("rx-v473-2.power")).toBe(true);
    expect(next.i.objects.has("Bad")).toBe(false);
    expect(next.i.objects.has("K_che")).toBe(false);
  });

  it("completes a move whose journal names the id in full and that no decision takes up", async () => {
    mocks.found = [{ id: "K_che", ip: "192.168.1.50" }];
    const ctx = setup({ entered: [] });
    ctx.i.objects.set("K_che", {
      type: "device",
      common: { name: "K_che" },
      native: { movingTo: "yamaha.0.rx-v473" },
    });
    ctx.i.objects.set("K_che.power", { type: "state", common: { name: "Power", type: "boolean" }, native: {} });
    await ctx.i.onReady();
    await flush();
    expect(foundOf(ctx.i).map(record => record.id)).toEqual(["rx-v473"]);
    expect(ctx.i.objects.has("rx-v473.power")).toBe(true);
    expect(ctx.i.objects.has("K_che")).toBe(false);
    // The placeholder name follows, and the id is final.
    expect(ctx.i.objects.get("rx-v473")).toMatchObject({ common: { name: "rx-v473" }, native: { idScheme: 3 } });
  });

  it("a move whose delete fails runs the device under its old id, once, and the next start completes it", async () => {
    const ctx = upgradedOffice();
    const del = (ctx.i as unknown as { delObjectAsync: ReturnType<typeof vi.fn> }).delObjectAsync;
    del.mockImplementation((id: string) =>
      id.includes("B_ro") ? Promise.reject(new Error("objects db down")) : Promise.resolve(),
    );
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.log.warn).toHaveBeenCalledWith(expect.stringContaining(`B_ro: could not move to ${office}`));
    expect(listsOf(ctx.i).entered.map(device => device.id)).toEqual(["B_ro"]);
    const next = nextStart(ctx);
    await next.i.onReady();
    await flush();
    expect(next.calls.map(call => call.device.id)).toEqual([office]);
    expect(next.i.objects.has("B_ro")).toBe(false);
    expect(next.i.objects.get(office)?.native).toMatchObject({ idScheme: 3 });
    expect(next.i.objects.get(office)?.native).not.toHaveProperty("nextId");
  });

  it("a device that told its model only now: journal at its first contact, moved at the next start", async () => {
    // Remembered before 2.13.0 kept models: the start knows the serial but not the model.
    mocks.found = [{ id: "B_ro", ip: "192.168.1.30", identity: officeSerial }];
    const first = setup({ entered: [] });
    first.i.objects.set("B_ro", { type: "device", common: { name: "Büro" }, native: {} });
    first.i.rememberedModelOf = () => "WX-030"; // what the first contact reports
    await first.i.onReady();
    await flush();
    expect(first.calls.map(call => call.device.id)).toEqual(["B_ro"]);
    expect(first.i.objects.get("B_ro")?.native).toMatchObject({ nextId: office });
    expect(first.i.log.info).toHaveBeenCalledWith(
      `B_ro: the device told who it is — its objects move to ${office} at the next start`,
    );
    // Never a restart of its own: a move that failed at the start would restart on every connect.
    expect(first.i.restart).not.toHaveBeenCalled();

    const next = setup({ entered: [] });
    for (const [id, obj] of first.i.objects) {
      next.i.objects.set(id, obj);
    }
    await next.i.onReady();
    await flush();
    expect(next.calls.map(call => call.device.id)).toEqual([office]);
    expect(next.i.objects.has("B_ro")).toBe(false);
    expect(next.i.objects.get(office)?.native).toMatchObject({ idScheme: 3 });
  });

  it("a device that tells its model but no serial takes the model as its id", async () => {
    const ctx = setup({ entered: [{ name: "Küche", ip: "192.168.1.50" }] });
    ctx.i.objects.set("K_che", { type: "device", common: { name: "Küche" }, native: {} });
    ctx.i.rememberedModelOf = () => "RX-V473";
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.get("K_che")?.native).toMatchObject({ nextId: "rx-v473" });
  });

  it("a device that tells neither serial nor model keeps its id, and is asked again at its next connect", async () => {
    const ctx = setup({ entered: [{ name: "Küche", ip: "192.168.1.50" }] });
    ctx.i.objects.set("K_che", { type: "device", common: { name: "Küche" }, native: {} });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.get("K_che")?.native).not.toHaveProperty("nextId");
    expect(ctx.i.objects.get("K_che")?.native).not.toHaveProperty("idScheme");
    ctx.i.rememberedModelOf = () => "RX-V473";
    ctx.i.reportConnection("K_che", false);
    ctx.i.reportConnection("K_che", true);
    await flush();
    expect(ctx.i.objects.get("K_che")?.native).toMatchObject({ nextId: "rx-v473" });
  });

  it("a model reported after the connect decides the id then — a YNCA receiver tells it in its sweep", async () => {
    const ctx = setup({ entered: [{ name: "Küche", ip: "192.168.1.50" }] });
    ctx.i.objects.set("K_che", { type: "device", common: { name: "Küche" }, native: {} });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.get("K_che")?.native).not.toHaveProperty("nextId");
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;
    setStateAck("K_che.info.model", "RX-V473");
    await flush();
    expect(ctx.i.objects.get("K_che")?.native).toMatchObject({ nextId: "rx-v473" });
  });

  it("a model reported before the connect decides nothing yet", async () => {
    const ctx = setup({ entered: [{ name: "Küche", ip: "192.168.1.50" }] }, { hangIds: ["K_che"] });
    ctx.i.objects.set("K_che", { type: "device", common: { name: "Küche" }, native: {} });
    await ctx.i.onReady();
    await flush();
    const setStateAck = ctx.calls[0].deps.setStateAck as (id: string, value: unknown) => void;
    setStateAck("K_che.info.model", "RX-V473");
    await flush();
    expect(ctx.i.objects.get("K_che")?.native).not.toHaveProperty("nextId");
  });

  it("a moved 0.5.4 row keeps its address as its name — it goes on following the device", async () => {
    const row = { name: "192.168.1.50", ip: "192.168.1.50" };
    const ctx = setup({ entered: [] });
    ctx.i.foreignObjects.set("system.adapter.yamaha.0", { native: { devices: [row] } });
    ctx.i.objects.set("192_168_1_50", {
      type: "device",
      common: { name: "Wohnzimmer" },
      native: { identity: officeSerial, model: "RX-V475" },
    });
    await ctx.i.onReady();
    await flush();
    expect(listsOf(ctx.i).entered).toEqual([{ id: "rx-v475-2b3c", name: "192.168.1.50", ip: "192.168.1.50" }]);
    const next = nextStart(ctx);
    await next.i.onReady();
    await flush();
    expect(next.i.deviceRecords.get("rx-v475-2b3c")?.source).toBe("migrated");
  });

  it("two devices of one model without a serial, deciding in parallel, get two ids", async () => {
    const ctx = setup({
      entered: [
        { name: "Küche", ip: "192.168.1.50" },
        { name: "Bad", ip: "192.168.1.51" },
      ],
    });
    ctx.i.objects.set("K_che", { type: "device", common: { name: "Küche" }, native: {} });
    ctx.i.objects.set("Bad", { type: "device", common: { name: "Bad" }, native: {} });
    ctx.i.rememberedModelOf = () => "RX-V473";
    await ctx.i.onReady();
    await flush();
    const targets = ["K_che", "Bad"].map(
      id => (ctx.i.objects.get(id)?.native as { nextId?: string } | undefined)?.nextId,
    );
    expect(targets.sort()).toEqual(["rx-v473", "rx-v473-2"]);
  });

  it("a first contact whose short id another device holds takes the whole serial", async () => {
    // Two WX-030 whose serials end alike; the other one holds the short id already.
    mocks.found = [
      { id: "B_ro", ip: "192.168.1.30", identity: officeSerial },
      { id: office, ip: "192.168.1.31", identity: { serial: "0F002B3C" } },
    ];
    const ctx = setup({ entered: [] }, { hangIds: [office] });
    ctx.i.objects.set("B_ro", { type: "device", common: { name: "Büro" }, native: {} });
    ctx.i.objects.set(office, { type: "device", common: { name: "Bad" }, native: { model: "WX-030", idScheme: 3 } });
    ctx.i.rememberedModelOf = id => (id === "B_ro" ? "WX-030" : undefined);
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.get("B_ro")?.native).toMatchObject({ nextId: "wx-030-0e1a2b3c" });
  });

  it("a first contact whose short AND whole serial id other devices hold keeps its id and writes no journal", async () => {
    mocks.found = [
      { id: "B_ro", ip: "192.168.1.30", identity: officeSerial },
      { id: office, ip: "192.168.1.31", identity: { serial: "0F002B3C" } },
      { id: "wx-030-0e1a2b3c", ip: "192.168.1.32", identity: { serial: "0F112B3C" } },
    ];
    const ctx = setup({ entered: [] }, { hangIds: [office, "wx-030-0e1a2b3c"] });
    ctx.i.objects.set("B_ro", { type: "device", common: { name: "Büro" }, native: {} });
    ctx.i.objects.set(office, { type: "device", common: { name: "Bad" }, native: { model: "WX-030", idScheme: 3 } });
    ctx.i.objects.set("wx-030-0e1a2b3c", { type: "device", common: { name: "Flur" }, native: { idScheme: 3 } });
    ctx.i.rememberedModelOf = id => (id === "B_ro" ? "WX-030" : undefined);
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.get("B_ro")?.native).not.toHaveProperty("nextId");
    expect(ctx.i.log.warn).toHaveBeenCalledWith(
      "B_ro: its device id would be wx-030-0e1a2b3c, which another device holds — it keeps B_ro",
    );
  });

  it("a model id another device holds is counted on at the first contact", async () => {
    mocks.found = [{ id: "rx-v473", ip: "192.168.1.51" }];
    const ctx = setup(
      { entered: [{ name: "Küche", ip: "192.168.1.50" }], discovery: "always" },
      { hangIds: ["rx-v473"] },
    );
    ctx.i.objects.set("K_che", { type: "device", common: { name: "Küche" }, native: {} });
    ctx.i.objects.set("rx-v473", { type: "device", common: { name: "Bad" }, native: { idScheme: 3 } });
    ctx.i.rememberedModelOf = () => "RX-V473";
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.get("K_che")?.native).toMatchObject({ nextId: "rx-v473-2" });
  });

  it("a decided device is not judged again", async () => {
    mocks.found = [{ id: office, ip: "192.168.1.30", identity: officeSerial }];
    const ctx = setup({ entered: [] });
    ctx.i.objects.set(office, { type: "device", common: { name: "Büro" }, native: { model: "WX-030", idScheme: 3 } });
    // With a model known a judgement could run — without one it ended at "nothing to decide on yet" either way.
    ctx.i.rememberedModelOf = () => "WX-030";
    const extendObject = (ctx.i as unknown as { extendObject: ReturnType<typeof vi.fn> }).extendObject;
    await ctx.i.onReady();
    // The mark would ride the device object's coalescing window — ended here, or a judgement stayed unseen.
    await flushPatches(ctx);
    const marks = extendObject.mock.calls.filter(
      call => call[0] === office && (call[1] as { native?: { idScheme?: unknown } }).native?.idScheme !== undefined,
    );
    expect(marks).toEqual([]);
    expect(ctx.i.restart).not.toHaveBeenCalled();
  });
});

// 2026-12-25: a receiver of an old model tells no serial — its id is its model, counted on. A move that is only announced
// (`native.nextId`) claims its id too: a new device that took it was written over at the next start, and one of the two
// receivers was gone.
describe("two receivers of one model without a serial never become one", () => {
  const model = "RX-V473";
  const bad = { ip: "192.168.1.51", name: "Bad", model };
  const twin = { ip: "192.168.1.52", name: model, model };

  // The receiver "Bad" under its 2.x id, with a value and a recording.
  function upgraded(discovery: string): Ctx {
    mocks.found = [{ id: "Bad", ip: bad.ip }];
    const ctx = setup({ entered: [], discovery });
    ctx.i.objects.set("Bad", { type: "device", common: { name: "Bad" }, native: {} });
    withValue(ctx, "Bad", 11);
    return ctx;
  }

  // Give a device a recorded volume with a value.
  function withValue(ctx: Ctx, id: string, val: number): void {
    ctx.i.objects.set(`${id}.volume`, {
      type: "state",
      common: { name: "Volume", type: "number", custom: { "history.0": { enabled: true } } },
      native: {},
    });
    ctx.i.states.set(`${id}.volume`, { val, ack: true });
  }

  // The next start with the same settings — the instance object of these tests carries none.
  function restarted(ctx: Ctx): Ctx {
    const next = nextStart(ctx);
    next.i.config = { ...ctx.i.config };
    next.i.rememberedModelOf = () => model;
    return next;
  }

  // Every device of the list with its address and its volume.
  function standing(ctx: Ctx): Array<[string, string, unknown]> {
    const { entered, found } = listsOf(ctx.i);
    return [...entered, ...found]
      .map(({ id, ip }): [string, string, unknown] => [id, ip, ctx.i.states.get(`${id}.volume`)?.val])
      .sort(([a], [b]) => a.localeCompare(b));
  }

  const bothStand = [
    ["rx-v473", bad.ip, 11],
    ["rx-v473-2", twin.ip, 22],
  ];

  function managerOf(ctx: Ctx): {
    addDevice(context: unknown): Promise<unknown>;
    deleteDevice(id: string): Promise<unknown>;
  } {
    return new YamahaDeviceManagement(ctx.i as never) as never;
  }

  const typed = (ip: string, name = ""): unknown => ({
    showForm: () => Promise.resolve({ name, ip }),
    showMessage: vi.fn(() => Promise.resolve()),
  });

  it("the search gives a new receiver no id an announced move claims — both stand after the next start", async () => {
    const ctx = upgraded("auto");
    ctx.i.rememberedModelOf = () => model;
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.get("Bad")?.native).toMatchObject({ nextId: "rx-v473" });

    mocks.discoverYamaha.mockResolvedValue([bad, twin]);
    await ctx.i.discoverAdditionalDevices(ctx.i.pushReceiver);
    await flush();
    expect(foundOf(ctx.i).map(({ id, ip }) => [id, ip])).toEqual([
      ["Bad", bad.ip],
      ["rx-v473-2", twin.ip],
    ]);
    withValue(ctx, "rx-v473-2", 22);

    const next = restarted(ctx);
    await next.i.onReady();
    await flush();
    expect(standing(next)).toEqual(bothStand);
  });

  it("a receiver added by hand takes no id an announced move claims — both stand after the next start", async () => {
    const ctx = upgraded("always");
    ctx.i.rememberedModelOf = () => model;
    await ctx.i.onReady();
    await flush();
    mocks.identifyDevice.mockResolvedValueOnce({ model });
    await managerOf(ctx).addDevice(typed(twin.ip));
    await flush();
    expect(listsOf(ctx.i).entered).toEqual([{ id: "rx-v473-2", name: "rx-v473-2", ip: twin.ip }]);
    withValue(ctx, "rx-v473-2", 22);

    const next = restarted(ctx);
    await next.i.onReady();
    await flush();
    expect(standing(next)).toEqual(bothStand);
  });

  // Holds one call of an adapter method back until released.
  function held(ctx: Ctx, method: string, when: (...args: unknown[]) => boolean): () => void {
    const target = ctx.i as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const real = target[method].bind(ctx.i);
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => (release = resolve));
    target[method] = async (...args) => {
      if (when(...args)) {
        await gate;
      }
      return real(...args);
    };
    return release;
  }
  const decides = (_id: unknown, patch: unknown): boolean =>
    (patch as { native?: { nextId?: unknown } }).native?.nextId !== undefined;

  // "Bad" tells its model now: its id decision starts.
  function tellsModel(ctx: Ctx): void {
    ctx.i.rememberedModelOf = () => model;
    ctx.i.reportConnection("Bad", false);
    ctx.i.reportConnection("Bad", true);
  }

  it("a search during an id decision waits for the claim it writes", async () => {
    const ctx = upgraded("auto");
    await ctx.i.onReady();
    await flush();
    const release = held(ctx, "writeDeviceObject", decides);
    tellsModel(ctx);
    await flush();
    mocks.discoverYamaha.mockResolvedValue([bad, twin]);
    const search = ctx.i.discoverAdditionalDevices(ctx.i.pushReceiver);
    await flush();
    release();
    await search;
    await flush();
    expect(ctx.i.objects.get("Bad")?.native).toMatchObject({ nextId: "rx-v473" });
    expect(foundOf(ctx.i).map(({ id }) => id)).toEqual(["Bad", "rx-v473-2"]);
  });

  it("an id decision during a search waits for the device it writes", async () => {
    const ctx = upgraded("auto");
    await ctx.i.onReady();
    await flush();
    const release = held(ctx, "putFound", record => (record as DeviceRecord).ip === twin.ip);
    mocks.discoverYamaha.mockResolvedValue([bad, twin]);
    const search = ctx.i.discoverAdditionalDevices(ctx.i.pushReceiver);
    await flush();
    tellsModel(ctx);
    await flush();
    release();
    await search;
    await flush();
    expect(foundOf(ctx.i).map(({ id }) => id)).toEqual(["Bad", "rx-v473"]);
    expect(ctx.i.objects.get("Bad")?.native).toMatchObject({ nextId: "rx-v473-2" });
  });

  it("adding by hand during an id decision waits for the claim it writes", async () => {
    const ctx = upgraded("always");
    await ctx.i.onReady();
    await flush();
    const release = held(ctx, "writeDeviceObject", decides);
    tellsModel(ctx);
    await flush();
    mocks.identifyDevice.mockResolvedValueOnce({ model });
    const added = managerOf(ctx).addDevice(typed(twin.ip));
    await flush();
    release();
    await added;
    expect(listsOf(ctx.i).entered.map(({ id }) => id)).toEqual(["rx-v473-2"]);
  });

  it("the search and an add at the same moment give two ids", async () => {
    const ctx = setup({ entered: [], discovery: "always" });
    await ctx.i.onReady();
    await flush();
    const release = held(ctx, "putFound", () => true);
    mocks.discoverYamaha.mockResolvedValue([bad]);
    const search = ctx.i.discoverAdditionalDevices(ctx.i.pushReceiver);
    await flush();
    mocks.identifyDevice.mockResolvedValueOnce({ model });
    const added = managerOf(ctx).addDevice(typed(twin.ip));
    await flush();
    release();
    await Promise.all([search, added]);
    await flush();
    expect(foundOf(ctx.i).map(({ id, ip }) => [id, ip])).toEqual([["rx-v473", bad.ip]]);
    expect(listsOf(ctx.i).entered.map(({ id, ip }) => [id, ip])).toEqual([["rx-v473-2", twin.ip]]);
  });

  it("a find at the address of a receiver added by hand is not its twin that is switched off", async () => {
    mocks.found = [{ id: "rx-v473", ip: bad.ip }];
    const ctx = setup(
      { entered: [{ id: "rx-v473-2", name: "rx-v473-2", ip: twin.ip }], discovery: "always" },
      { failIds: ["rx-v473"] },
    );
    mocks.discoverYamaha.mockResolvedValue([twin]);
    await ctx.i.onReady();
    await flush();
    expect(foundOf(ctx.i).map(({ id, ip }) => [id, ip])).toEqual([["rx-v473", bad.ip]]);
    expect(listsOf(ctx.i).entered.map(({ id, ip }) => [id, ip])).toEqual([["rx-v473-2", twin.ip]]);
  });

  it("a journal of 3.0.0 to 3.4.0 beside a device that holds its target: both keep values and recordings", async () => {
    // Those journals name the target without the namespace; the id is decided afresh, and the holder keeps its own.
    mocks.found = [
      { id: "Bad", ip: bad.ip },
      { id: "rx-v473", ip: twin.ip },
    ];
    const ctx = setup({ entered: [] });
    ctx.i.objects.set("Bad", { type: "device", common: { name: "Bad" }, native: { movingTo: "rx-v473" } });
    ctx.i.objects.set("rx-v473", { type: "device", common: { name: "Flur" }, native: { idScheme: 3 } });
    withValue(ctx, "Bad", 11);
    withValue(ctx, "rx-v473", 22);
    ctx.i.rememberedModelOf = () => model;
    await ctx.i.onReady();
    await flush();
    const next = restarted(ctx);
    await next.i.onReady();
    await flush();
    expect(standing(next)).toEqual([
      ["rx-v473", twin.ip, 22],
      ["rx-v473-2", bad.ip, 11],
    ]);
    for (const id of ["rx-v473", "rx-v473-2"]) {
      expect(next.i.objects.get(`${id}.volume`)?.common).toMatchObject({ custom: { "history.0": { enabled: true } } });
    }
  });

  it("a journal of an earlier version whose target is the same receiver completes the move", async () => {
    mocks.found = [
      { id: "Bad", ip: bad.ip },
      { id: "rx-v473", ip: bad.ip },
    ];
    const ctx = setup({ entered: [] });
    ctx.i.objects.set("Bad", { type: "device", common: { name: "Bad" }, native: { movingTo: "rx-v473" } });
    withValue(ctx, "Bad", 11);
    await ctx.i.onReady();
    await flush();
    expect(standing(ctx)).toEqual([["rx-v473", bad.ip, 11]]);
    expect(ctx.i.objects.has("Bad")).toBe(false);
  });

  it.each([
    ["other serials are two devices, in the list or not", "0E1A2B3C", "0F002B3C", undefined, true],
    ["one serial is one device, whatever the addresses", "0E1A2B3C", "0E1A2B3C", twin.ip, false],
  ])("a journal of an earlier version: %s", async (_case, mine, theirs, address, apart) => {
    mocks.found = [
      { id: "Bad", ip: bad.ip, identity: { serial: mine } },
      ...(address === undefined ? [] : [{ id: "rx-v473", ip: address }]),
    ];
    const ctx = setup({ entered: [] });
    ctx.i.objects.set("Bad", { type: "device", common: { name: "Bad" }, native: { movingTo: "rx-v473" } });
    ctx.i.objects.set("rx-v473", { type: "device", common: { name: "x" }, native: { identity: { serial: theirs } } });
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.has("Bad")).toBe(apart);
  });

  describe("a move that cannot be completed in this start", () => {
    const delOf = (ctx: Ctx): ReturnType<typeof vi.fn> =>
      (ctx.i as unknown as { delObjectAsync: ReturnType<typeof vi.fn> }).delObjectAsync;

    // "Bad" on its way to rx-v473: everything copied, the delete of the old ids fails — for good. `decided`: whether this
    // version decided the move; `announced`: whether an earlier start began it.
    function stuck(decided = true, announced = true): Ctx {
      mocks.found = [{ id: "Bad", ip: bad.ip }];
      const ctx = setup({ entered: [], discovery: "always" });
      ctx.i.objects.set("Bad", {
        type: "device",
        common: { name: "Bad" },
        native: {
          ...(announced ? { movingTo: "yamaha.0.rx-v473" } : {}),
          ...(decided ? { nextId: "rx-v473" } : {}),
        },
      });
      withValue(ctx, "Bad", 11);
      const del = delOf(ctx);
      const works = del.getMockImplementation() as (id: string, options?: unknown) => Promise<void>;
      del.mockImplementation((id: string, options?: unknown) =>
        id.includes("Bad") ? Promise.reject(new Error("objects db down")) : works(id, options),
      );
      ctx.i.rememberedModelOf = () => model;
      return ctx;
    }

    it.each([
      ["decided by this version", true, true],
      ["decided, first tried in this start", true, false],
      ["begun by an earlier version", false, true],
    ])(
      "%s: the device goes on under its old id, and what stands at the new one is no leftover",
      async (_way, own, announced) => {
        const ctx = stuck(own, announced);
        await ctx.i.onReady();
        await flush();
        expect(ctx.calls.map(({ device }) => device.id)).toEqual(["Bad"]);
        expect(ctx.i.objects.has("Bad.volume")).toBe(true);
        expect(ctx.i.objects.has("rx-v473.volume")).toBe(true);
        // Tried once in a start, and nothing is decided anew while it is under way.
        const tried = vi.mocked(ctx.i.log.warn).mock.calls.filter(([line]) => String(line).includes("could not"));
        expect(tried).toHaveLength(1);
        expect((ctx.i.objects.get("Bad")?.native as { nextId?: string }).nextId).toBe(own ? "rx-v473" : undefined);
        expect(ctx.i.objects.get("Bad")?.native).not.toHaveProperty("idScheme");
      },
    );

    it("a new receiver of the model gets another id", async () => {
      const ctx = stuck(false);
      await ctx.i.onReady();
      await flush();
      mocks.discoverYamaha.mockResolvedValue([twin]);
      await ctx.i.discoverAdditionalDevices(ctx.i.pushReceiver);
      await flush();
      expect(foundOf(ctx.i).find(({ ip }) => ip === twin.ip)?.id).toBe("rx-v473-2");
    });

    it("a known receiver of the model decides for another id", async () => {
      const ctx = stuck();
      seedFound(ctx.i, [{ id: "Flur", ip: twin.ip }]);
      ctx.i.objects.set("Flur", { ...ctx.i.objects.get("Flur"), type: "device", common: { name: "Flur" } });
      await ctx.i.onReady();
      await flush();
      expect(ctx.i.objects.get("Flur")?.native).toMatchObject({ nextId: "rx-v473-2" });
    });

    it("a known receiver leaves the target alone before anything stands there", async () => {
      const ctx = stuck(false);
      seedFound(ctx.i, [{ id: "Flur", ip: twin.ip }]);
      const set = (ctx.i as unknown as { setForeignObject: ReturnType<typeof vi.fn> }).setForeignObject;
      const works = set.getMockImplementation() as (id: string, obj: unknown) => Promise<void>;
      set.mockImplementation((id: string, obj: unknown) =>
        id.startsWith("yamaha.0.rx-v473") ? Promise.reject(new Error("objects db down")) : works(id, obj),
      );
      await ctx.i.onReady();
      await flush();
      expect(ctx.i.objects.has("rx-v473")).toBe(false);
      expect(ctx.i.objects.get("Flur")?.native).toMatchObject({ nextId: "rx-v473-2" });
    });

    it("the copy it began is no other device, though the receiver changed its address since", async () => {
      const ctx = stuck(false);
      await ctx.i.onReady();
      await flush();
      const next = restarted(ctx);
      seedFound(next.i, [{ id: "Bad", ip: "192.168.1.77" }]);
      await next.i.onReady();
      await flush();
      expect(next.i.objects.has("Bad")).toBe(false);
      expect(next.calls.map(({ device }) => device.id)).toEqual(["rx-v473"]);
    });

    it("a delete is refused, and the device runs on", async () => {
      const ctx = stuck();
      await ctx.i.onReady();
      await flush();
      expect(await ctx.i.removeDevice("Bad")).toBe(false);
      expect(ctx.i.deviceRecords.has("Bad")).toBe(true);
      expect(ctx.i.log.warn).toHaveBeenCalledWith(
        "Bad: its move to a new id is not complete — restart the instance, then delete it",
      );
    });

    it("a device that stands at a place in between does not run", async () => {
      mocks.found = ["Bad_moving", "Bad"].map(id => ({ id, ip: bad.ip }));
      const ctx = setup({ entered: [] });
      ctx.i.objects.set("Bad_moving", {
        type: "device",
        common: { name: "Bad" },
        native: { movingTo: "yamaha.0.rx-v473", movingFill: false, movingFrom: "yamaha.0.Bad" },
      });
      delOf(ctx).mockImplementation(() => Promise.reject(new Error("objects db down")));
      await ctx.i.onReady();
      await flush();
      expect(ctx.calls).toEqual([]);
      expect(ctx.i.objects.has("Bad_moving")).toBe(true);
      expect(ctx.i.objects.has("rx-v473")).toBe(true);
    });

    it("open moves that cannot be read end the start before a device runs", async () => {
      const ctx = stuck();
      (ctx.i as unknown as { getObjectListAsync: ReturnType<typeof vi.fn> }).getObjectListAsync.mockRejectedValue(
        new Error("objects db down"),
      );
      await ctx.i.onReady();
      await flush();
      expect(ctx.calls).toEqual([]);
      expect(ctx.i.log.error).toHaveBeenCalledWith(expect.stringContaining("objects db down"));
    });
  });

  it("a move whose target another device holds: the device stays, and decides anew at its contact", async () => {
    mocks.found = [
      { id: "Bad", ip: bad.ip },
      { id: "rx-v473", ip: twin.ip },
    ];
    const ctx = setup({ entered: [] });
    ctx.i.objects.set("Bad", { type: "device", common: { name: "Bad" }, native: { nextId: "rx-v473" } });
    ctx.i.objects.set("rx-v473", { type: "device", common: { name: "Flur" }, native: { idScheme: 3 } });
    withValue(ctx, "Bad", 11);
    withValue(ctx, "rx-v473", 22);
    ctx.i.rememberedModelOf = () => model;
    await ctx.i.onReady();
    await flush();
    expect(ctx.calls.map(({ device }) => device.id).sort()).toEqual(["Bad", "rx-v473"]);
    expect(ctx.i.objects.get("Bad")?.native).toMatchObject({ nextId: "rx-v473-2" });
    expect(ctx.i.objects.get("rx-v473")?.native).toMatchObject({ idScheme: 3 });
    expect(ctx.i.states.get("rx-v473.volume")?.val).toBe(22);
  });

  it("a device that tells nothing does not try the same held target at every start", async () => {
    mocks.found = [
      { id: "Bad", ip: bad.ip },
      { id: "rx-v473", ip: twin.ip },
    ];
    const ctx = setup({ entered: [] });
    ctx.i.objects.set("Bad", { type: "device", common: { name: "Bad" }, native: { nextId: "rx-v473" } });
    ctx.i.objects.set("rx-v473", { type: "device", common: { name: "Flur" }, native: { idScheme: 3 } });
    await ctx.i.onReady();
    await flush();
    expect((ctx.i.objects.get("Bad")?.native as { nextId?: unknown }).nextId).toBeNull();
  });

  it("a start cut off between the delete and the settling settles the device at the next one", async () => {
    mocks.found = [{ id: "rx-v473", ip: bad.ip }];
    const ctx = setup({ entered: [] });
    ctx.i.objects.set("rx-v473", {
      type: "device",
      common: { name: "K_che" },
      native: { nextId: "rx-v473", movedCarry: { from: "yamaha.0.K_che", copied: true, enums: {}, aliases: {} } },
    });
    const profile = { schema: DISCOVERY_SCHEMA, memory: { xmlModel: model } };
    writeFileSync(join(dataDirs.dir, "profiles.json"), JSON.stringify({ K_che: profile }));
    await ctx.i.onReady();
    await flush();
    expect(ctx.i.objects.get("rx-v473")).toMatchObject({ common: { name: "rx-v473" }, native: { idScheme: 3 } });
    expect(ctx.i.objects.get("rx-v473")?.native).not.toHaveProperty("nextId");
    expect(profileFileOf()).toHaveProperty("rx-v473");
    expect(profileFileOf()).not.toHaveProperty("K_che");
  });

  // 2026-12-25: a receiver without a serial that shows up ALONE — by its announcement or as a search's only answer — was
  // taken for the first one of its name: that one's tree moved to the newcomer, recordings included.
  describe("a receiver of a known model that shows up alone at a new address", () => {
    const second = { ip: "192.168.1.60", name: model, model };
    const fresh = { ip: "192.168.1.70", name: model, model };
    type Find = typeof fresh;
    const places = (ctx: Ctx): string[][] => foundOf(ctx.i).map(({ id, ip }) => [id, ip]);

    async function running(...ips: string[]): Promise<Ctx> {
      mocks.found = ips.map((ip, n) => ({ id: n === 0 ? "rx-v473" : `rx-v473-${n + 1}`, ip, model }));
      const ctx = setup({ entered: [], discovery: "always" });
      ctx.i.rememberedModelOf = () => model;
      await ctx.i.onReady();
      await flush();
      return ctx;
    }

    async function announces(ctx: Ctx, find: Find): Promise<void> {
      mocks.probeDescription.mockResolvedValue(find);
      ctx.i.onSsdpAlive({ nts: "alive", location: `http://${find.ip}/d.xml` }, find.ip);
      await flush();
    }

    async function searched(ctx: Ctx, ...finds: Find[]): Promise<void> {
      mocks.discoverYamaha.mockResolvedValue(finds);
      await ctx.i.discoverAdditionalDevices(ctx.i.pushReceiver);
      await flush();
    }

    const ways: Array<[string, (ctx: Ctx, find: Find) => Promise<void>]> = [
      ["by its announcement", announces],
      ["as the search's only answer", searched],
    ];

    it.each(ways)("%s: the running first one keeps its address, the newcomer gets its own id", async (_way, shows) => {
      const ctx = await running(bad.ip);
      await shows(ctx, fresh);
      expect(places(ctx)).toEqual([
        ["rx-v473", bad.ip],
        ["rx-v473-2", fresh.ip],
      ]);
      expect(ctx.calls.map(({ device }) => [device.id, device.ip])).toEqual([
        ["rx-v473", bad.ip],
        ["rx-v473-2", fresh.ip],
      ]);
    });

    it.each(ways)("%s: of two known ones the one that no longer answers has moved", async (_way, shows) => {
      const ctx = await running(bad.ip, second.ip);
      ctx.handles[1].there = false;
      await shows(ctx, fresh);
      expect(places(ctx)).toEqual([
        ["rx-v473", bad.ip],
        ["rx-v473-2", fresh.ip],
      ]);
    });

    it.each(ways)("%s: a single one moves with its tree while its old connection still counts", async (_way, shows) => {
      const ctx = await running(bad.ip);
      withValue(ctx, "rx-v473", 11);
      ctx.handles[0].there = false;
      expect(ctx.i.states.get("rx-v473.info.connection")?.val).toBe(true);
      await shows(ctx, fresh);
      expect(standing(ctx)).toEqual([["rx-v473", fresh.ip, 11]]);
      expect(ctx.i.objects.get("rx-v473.volume")?.common).toMatchObject({ custom: { "history.0": { enabled: true } } });
    });

    it("a receiver between two attempts is asked, not taken for gone", async () => {
      const ctx = await running(bad.ip, second.ip);
      // A power cut took both; the first is back and waits for its next attempt, the second got a new address.
      ctx.handles[0].drop();
      ctx.handles[1].drop();
      const connect = mocks.attemptDevice.getMockImplementation()!;
      mocks.attemptDevice.mockImplementation((device: AttemptCall["device"], deps: AttemptCall["deps"]) =>
        device.ip === second.ip ? Promise.resolve(null) : connect(device, deps),
      );
      await announces(ctx, fresh);
      expect(places(ctx)).toEqual([
        ["rx-v473", bad.ip],
        ["rx-v473-2", fresh.ip],
      ]);
    });

    it("known addresses and other models ask nobody", async () => {
      const ctx = await running(bad.ip);
      await searched(ctx, bad, { ip: "192.168.1.80", name: "Küche", model: "WX-030" });
      expect(ctx.handles[0].answers).not.toHaveBeenCalled();
    });

    it("a deleted one takes no record along when it announces itself", async () => {
      const ctx = await running(bad.ip, second.ip);
      await managerOf(ctx).deleteDevice("rx-v473-2");
      ctx.handles[0].there = false;
      await searched(ctx, second);
      expect(places(ctx)).toEqual([["rx-v473", bad.ip]]);
      expect(ctx.handles[0].answers).not.toHaveBeenCalled(); // it announces itself again and again
    });

    it("the adapter stopping while the question runs writes nothing", async () => {
      const ctx = await running(bad.ip);
      let answer: (there: boolean) => void = () => undefined;
      ctx.handles[0].answers = () => new Promise(resolve => (answer = resolve));
      await announces(ctx, fresh);
      await new Promise<void>(resolve => ctx.i.onUnload(resolve));
      answer(true);
      await flush();
      expect(places(ctx)).toEqual([["rx-v473", bad.ip]]);
    });

    it("a receiver taken over from 0.5.4 moves with its tree while its old connection still counts", async () => {
      const ctx = setup({ entered: [{ name: bad.ip, ip: bad.ip }], discovery: "always" });
      ctx.i.rememberedModelOf = () => model;
      await ctx.i.onReady();
      await flush();
      ctx.handles[0].there = false;
      await announces(ctx, fresh);
      expect(listsOf(ctx.i).entered.map(({ ip }) => ip)).toEqual([fresh.ip]);
      expect(places(ctx)).toEqual([]);
    });

    it("a receiver taken over from 0.5.4 that is back at its address hands its tree to nobody", async () => {
      const ctx = setup({ entered: [{ name: bad.ip, ip: bad.ip }], discovery: "always" });
      ctx.i.rememberedModelOf = () => model;
      const connect = mocks.attemptDevice.getMockImplementation()!;
      mocks.attemptDevice.mockResolvedValueOnce(null);
      await ctx.i.onReady();
      await flush();
      mocks.attemptDevice.mockImplementation(connect);
      await announces(ctx, fresh);
      expect(listsOf(ctx.i).entered.map(({ ip }) => ip)).toEqual([bad.ip]);
      // `rx-v473` is what the first one's own id decision claims for the next start.
      expect(places(ctx)).toEqual([["rx-v473-2", fresh.ip]]);
    });
  });

  // The device object of a deleted device stays while the user's deletion options keep a recording below it. It holds no
  // id against that same device — counted, the device admitted again got a second tree.
  describe("a deleted device whose recording stays gets its old id back", () => {
    const v6a = { model: "RX-V6A", identity: { serial: "0E897553" } };

    async function deleted(): Promise<Ctx> {
      const ctx = setup({
        entered: [{ id: "rx-v6a-7553", name: "rx-v6a-7553", ip: "192.168.1.20" }],
        discovery: "always",
        deleteRecordedStates: false,
      });
      withValue(ctx, "rx-v6a-7553", 33);
      await ctx.i.onReady();
      await flush();
      await managerOf(ctx).deleteDevice("rx-v6a-7553");
      await flush();
      expect(ctx.i.objects.has("rx-v6a-7553.volume")).toBe(true);
      expect(ctx.i.objects.get("rx-v6a-7553")?.type).toBe("device");
      return ctx;
    }

    it("deleted, it is off the list although its object stays", async () => {
      const ctx = await deleted();
      expect(listsOf(ctx.i).entered).toEqual([]);
      const next = nextStart(ctx);
      next.i.config = { ...ctx.i.config };
      await next.i.onReady();
      await flush();
      expect(next.calls).toEqual([]);
      expect(next.i.objects.has("rx-v6a-7553.volume")).toBe(true);
    });

    it("found by the search again", async () => {
      const ctx = await deleted();
      mocks.discoveredStore.excluded = [];
      mocks.discoverYamaha.mockResolvedValue([{ ip: "192.168.1.20", name: "Wohnzimmer", ...v6a }]);
      ctx.i.rediscoverNow(["rx-v6a-7553"]);
      await flush();
      expect(foundOf(ctx.i).map(({ id }) => id)).toEqual(["rx-v6a-7553"]);
    });

    it("added by hand again", async () => {
      const ctx = await deleted();
      mocks.identifyDevice.mockResolvedValueOnce(v6a);
      await managerOf(ctx).addDevice(typed("192.168.1.20"));
      await flush();
      expect(listsOf(ctx.i).entered.map(({ id }) => id)).toEqual(["rx-v6a-7553"]);
    });
  });
});

describe("the diagnostics report through the adapter", () => {
  // Server test 2026-10-06: the handler is built in the constructor, js-controller gives the adapter its log only
  // later — a log copied there was undefined, and every export answered "Cannot read properties of undefined".
  it("logs through the log the adapter has when the report is made, not the one it had when it was built", async () => {
    const ctx = setup({ entered: [] });
    const lines: string[] = [];
    const later = { debug: vi.fn(), info: (m: string) => void lines.push(m), warn: (m: string) => void lines.push(m) };
    (ctx.i as unknown as { log: unknown }).log = later;
    const diagnostics = (ctx.i as unknown as { diagnostics: { handle(p: unknown): Promise<unknown> } }).diagnostics;
    expect(await diagnostics.handle({ action: "start", device: "nope" })).toEqual({ error: "unknown device 'nope'" });
    const source = (diagnostics as unknown as { source: { host: { log: unknown }; log: unknown } }).source;
    expect(source.host.log).toBe(later);
    expect(source.log).toBe(later);
  });
});

describe("the settings a diagnostics report shows", () => {
  it("counts the devices entered by hand and never shows an address", async () => {
    const ctx = setup({
      entered: [
        { name: "Wohnzimmer", ip: "192.168.1.10" },
        { name: "Küche", ip: "192.168.1.11" },
      ],
    });
    await ctx.i.onReady();
    await flush();
    const config = (ctx.i as unknown as { diagnosticsConfig(): Record<string, unknown> }).diagnosticsConfig();
    expect(config.enteredDevices).toBe(2);
    expect(JSON.stringify(config)).not.toContain("192.168.1.10");
  });
});

// Plan „Diagnosebericht“, Y3: connected and disconnected once per change, an attempt without a connection with its count.
describe("the diagnostics trail of a device", () => {
  type Trail = { connectionHistory: Array<{ event: string; failedInARow?: number }> } | undefined;
  const trailOf = (ctx: Ctx, index = 0): Trail =>
    (ctx.i as unknown as { diagnosticsDevices(): Array<{ trail?(): Trail }> }).diagnosticsDevices()[index]?.trail?.();

  it("a device that connects says so once; one that does not answer counts its attempts", async () => {
    const ok = setup({ entered: [{ name: "Wohnzimmer", ip: "192.168.1.10" }] });
    await ok.i.onReady();
    await flush();
    expect(trailOf(ok)?.connectionHistory.map(event => event.event)).toEqual(["connected"]);

    const off = setup({ entered: [{ name: "Küche", ip: "192.168.1.11" }] }, { failIds: ["K_che"] });
    await off.i.onReady();
    await flush();
    expect(trailOf(off)?.connectionHistory).toEqual([
      expect.objectContaining({ event: "noConnection", failedInARow: 1 }),
    ]);
  });

  it("an attempt that throws is recorded once, with its count — not as an attempt without a connection too", async () => {
    const ctx = setup({ entered: [{ name: "Bad", ip: "192.168.1.12" }] });
    mocks.attemptDevice.mockImplementation(() => Promise.reject(new Error("object creation failed")));
    await ctx.i.onReady();
    await flush();
    expect(trailOf(ctx)?.connectionHistory).toEqual([
      expect.objectContaining({ event: "attemptFailed", error: "object creation failed", failedInARow: 1 }),
    ]);
  });
});
