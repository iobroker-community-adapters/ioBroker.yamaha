import { API_COUNTERPARTS, type ApiLimit } from "./api-limits";
import type { CommandGateTimers } from "./lifecycle/command-gate";
import { errText } from "./err-text";
import { HttpStatusError } from "./util";

/** The counterpart of `api-limits.json` whose windows every HTTP call to a receiver passes. */
export const HTTP_COUNTERPART = "Yamaha receiver, MusicCast and XML (HTTP)";
/** The wait a 429 without a readable `Retry-After` holds its host for (govee's `call-gate.ts` waits the same). */
const DEFAULT_RETRY_AFTER_MS = 60_000;
/** The longest wait a `Retry-After` may set: a device that comes back is seen within the fleet's 300 s. */
const MAX_RETRY_AFTER_MS = 300_000;
/** Server errors in a row before the host is held — one is a web server still booting, D6 plays one per request. */
const ERRORS_BEFORE_HOLD = 3;
/** The first hold of a series of server errors; each further error doubles it. */
const FIRST_HOLD_MS = 5_000;
/** The longest hold of a series of server errors — a device whose web server recovers answers within a minute. */
const MAX_HOLD_MS = 60_000;

/**
 * The latest a call under way at the stop can end: the process is gone a second after its stop began (js-controller
 * waits `common.stopTimeout`, 500 ms, for the callback and gives pending writes another 500 ms).
 */
const STOP_MS = 1_000;

/** What the next process of the instance must know of a hold's windows: the end of every held place, by host. */
export type HoldMemory = Record<string, number[]>;

/** What one host has answered lately. */
interface HostState {
  /** No call goes out before this time. */
  until: number;
  /** The status the hold answers with, as the host would. */
  status: number;
  /** Server errors (5xx) in a row. */
  errors: number;
  /** A call is under way while the host is in a series of errors — the next one waits for its answer. */
  probing: boolean;
}

/** One call's place in its host's windows: taken when it is sent, held until a window's length after it ended. */
interface Place {
  /** When the call ended — answered or failed; undefined while it is under way. */
  ended?: number;
}

/** A call waiting for a place in its host's windows. */
interface Waiter {
  host: string;
  go: (place: Place) => void;
  stop: (e: Error) => void;
}

/**
 * The HTTP calls of every protocol to one host, held when the host says so (fleet suite D21, 2026-10-22): a 429 holds
 * the host for its `Retry-After`, a series of server errors for a hold that doubles up to a minute, and while a series
 * runs only one call at a time goes out — the MusicCast and the XML gate each fired at the end of a hold and the calls
 * stayed at eight a minute under a 500 to every answer. A held call is answered here like the host would (govee
 * `call-gate.ts`): with the status it answered last, an `HttpStatusError`, so every caller keeps its handling of an
 * answer — the device counts as there, a write falls back to the next protocol (Y-04). A call nobody answered changes
 * nothing; a lost device stays the supervisor's.
 *
 * Every window `api-limits.json` declares for the receivers' HTTP holds too (round 171, krobi 2026-11-07 15:44: every
 * limit of every kind kept): a call waits until it fits each of them, and holds its place from its send until the
 * window's length after it ended — the time the receiver counts it to at the latest. The diagnostics report reads a
 * device whole once more right after its read-in: 91 calls within a second and 131 within a minute to one receiver in
 * the inventory run of 2026-11-05, against the declared 50 and 100.
 *
 * Process-wide on purpose, like the command gates (`GateRegistry`): the hold belongs to the physical device, whichever
 * code path — connection, MusicCast Link partner, network search — talks to it. The windows alone hold the receivers'
 * YNCA connections as well (`YNCA_CONNECTIONS`, {@link tryTake}); what an HTTP answer says never reaches them.
 */
export class HostHold {
  private readonly hosts = new Map<string, HostState>();
  private readonly places = new Map<string, Place[]>();
  private readonly waiting: Waiter[] = [];
  private readonly clocks: CommandGateTimers[] = [];
  private wake: { clock: CommandGateTimers; handle: unknown } | undefined;

  /**
   * @param now the clock
   * @param windows the windows of every host — the receivers' HTTP limits in `api-limits.json`
   */
  public constructor(
    private readonly now: () => number = Date.now,
    private readonly windows: readonly ApiLimit[] = httpWindows(),
  ) {}

  /**
   * Hand the hold a running instance's timers: a call that waits for a place wakes on them, so nothing outlives
   * onUnload. The instances of a compact group share the hold; the newest timers wake it.
   *
   * @param timers the instance's timers
   * @returns gives them back — with no timers left, every waiting call fails
   */
  public attach(timers: CommandGateTimers): () => void {
    this.clocks.push(timers);
    return () => {
      const at = this.clocks.indexOf(timers);
      if (at >= 0) {
        this.clocks.splice(at, 1);
      }
      if (this.wake?.clock === timers) {
        timers.cancel(this.wake.handle);
        this.wake = undefined;
      }
      this.pump();
    };
  }

  /**
   * Send one call to a host through the hold.
   *
   * @param host the host the call goes to
   * @param what what is asked, for the message of a held call
   * @param send sends the call
   * @returns the call's answer; a held call rejects at once with {@link HttpStatusError}
   */
  public run<T>(host: string, what: string, send: () => Promise<T>): Promise<T> {
    const held = this.refusal(host, what);
    if (held) {
      return Promise.reject(held);
    }
    if (!this.waiting.some(waiter => waiter.host === host) && this.waitMs(host) === 0) {
      return this.sendFrom(this.take(host), host, what, send);
    }
    return new Promise<Place>((go, stop) => {
      this.waiting.push({ host, go, stop });
      this.pump();
    }).then(place => this.sendFrom(place, host, what, send));
  }

  /**
   * Take a place in the host's windows now, or none — for a call that must not wait for one: a YNCA connection, whose
   * device attempt opens every protocol at once, would hold the MusicCast and XML read-in back with it.
   *
   * @param host the host
   * @returns ends the place (once, however often it is called), or undefined while the windows are full
   */
  public tryTake(host: string): (() => void) | undefined {
    if (this.waiting.some(waiter => waiter.host === host) || this.waitMs(host) > 0) {
      return undefined;
    }
    const place = this.take(host);
    return () => {
      if (place.ended === undefined) {
        this.ended(place);
      }
    };
  }

  /**
   * The places still held, for the next process of this instance ({@link remember}): a restart within a window would
   * otherwise send a receiver the window a second time (fleet rule of round 171: the restarts of one installation count
   * together; 51 calls against 50 in the inventory run of 2026-12-25).
   *
   * @returns when every held place ended, by host — a call still under way with the latest it can end
   */
  public memory(): HoldMemory {
    const now = this.now();
    const memory: HoldMemory = {};
    for (const host of [...this.places.keys()]) {
      const ends = this.prune(host).map(place => place.ended ?? now + STOP_MS);
      if (ends.length > 0) {
        memory[host] = ends;
      }
    }
    return memory;
  }

  /**
   * Lay in what an earlier process of this instance held. A place this process still holds itself is not taken twice: in
   * a compact group it outlives the instance. An end later than a stop can leave (a clock set back since) is not taken.
   *
   * @param memory what {@link memory} returned there
   */
  public remember(memory: HoldMemory): void {
    const latest = this.now() + STOP_MS;
    for (const [host, ends] of Object.entries(memory)) {
      const held = this.places.get(host) ?? [];
      const own = held.map(place => place.ended);
      const added = ends.filter(end => {
        const at = own.indexOf(end);
        if (at >= 0) {
          own.splice(at, 1);
        }
        return at < 0 && end <= latest;
      });
      this.places.set(host, [...held, ...added.map(ended => ({ ended }))]);
      this.prune(host);
    }
  }

  /**
   * How long the host is still held — 0 when a call may go out.
   *
   * @param host the host
   * @returns the milliseconds left
   */
  public heldMs(host: string): number {
    const state = this.hosts.get(host);
    return state ? Math.max(0, state.until - this.now()) : 0;
  }

  /**
   * Send a call that has its place — unless the host said to wait while it waited for it.
   *
   * @param place the call's place
   * @param host the host
   * @param what what is asked
   * @param send sends the call
   * @returns the call's answer
   */
  private sendFrom<T>(place: Place, host: string, what: string, send: () => Promise<T>): Promise<T> {
    const held = this.refusal(host, what);
    if (held) {
      this.places.set(
        host,
        (this.places.get(host) ?? []).filter(p => p !== place),
      );
      this.pump();
      return Promise.reject(held);
    }
    const state = this.hosts.get(host);
    if (state && state.errors >= ERRORS_BEFORE_HOLD) {
      state.probing = true;
    }
    let sent: Promise<T>;
    try {
      sent = send();
    } catch (e) {
      // a sender that throws before its promise still ends its call — a place never ended would block the host
      sent = Promise.reject(e instanceof Error ? e : new Error(errText(e)));
    }
    return sent.then(
      answer => {
        this.ended(place);
        this.answered(host);
        return answer;
      },
      (e: unknown) => {
        this.ended(place);
        this.failed(host, e);
        throw e;
      },
    );
  }

  /**
   * A new place in the host's windows, held from now on.
   *
   * @param host the host
   * @returns the place
   */
  private take(host: string): Place {
    const place: Place = {};
    this.places.set(host, [...this.prune(host), place]);
    return place;
  }

  /**
   * A call ended: its place is held for one window more, and a waiting call may fit.
   *
   * @param place the call's place
   */
  private ended(place: Place): void {
    place.ended = this.now();
    this.pump();
  }

  /**
   * How long until one more call fits every window of the host — Infinity while only a call under way can free one.
   *
   * @param host the host
   * @returns the milliseconds
   */
  private waitMs(host: string): number {
    const now = this.now();
    const places = this.prune(host);
    let wait = 0;
    for (const limit of this.windows) {
      const span = limit.seconds * 1000;
      const frees = places
        .map(place => (place.ended === undefined ? Infinity : place.ended + span))
        .filter(at => at > now)
        .sort((a, b) => a - b);
      if (frees.length >= limit.max) {
        wait = Math.max(wait, frees[frees.length - limit.max] - now);
      }
    }
    return wait;
  }

  /**
   * The host's places still held in some window.
   *
   * @param host the host
   * @returns the places
   */
  private prune(host: string): Place[] {
    const now = this.now();
    const longest = Math.max(0, ...this.windows.map(limit => limit.seconds * 1000));
    const kept = (this.places.get(host) ?? []).filter(
      place => place.ended === undefined || place.ended + longest > now,
    );
    if (kept.length > 0) {
      this.places.set(host, kept);
    } else {
      this.places.delete(host);
    }
    return kept;
  }

  /**
   * Let every waiting call go that fits now — in arrival order per host — and wake for the next one.
   */
  private pump(): void {
    if (this.wake) {
      this.wake.clock.cancel(this.wake.handle);
      this.wake = undefined;
    }
    let next = Infinity;
    const blocked = new Set<string>();
    for (const waiter of [...this.waiting]) {
      if (blocked.has(waiter.host)) {
        continue;
      }
      const wait = this.waitMs(waiter.host);
      if (wait > 0) {
        blocked.add(waiter.host);
        next = Math.min(next, wait);
        continue;
      }
      this.waiting.splice(this.waiting.indexOf(waiter), 1);
      waiter.go(this.take(waiter.host));
    }
    if (!Number.isFinite(next)) {
      return;
    }
    const clock = this.clocks[this.clocks.length - 1];
    if (!clock) {
      // No running instance to wake it: a stopping adapter, or a caller without one — fail loudly, never hang.
      for (const waiter of this.waiting.splice(0)) {
        waiter.stop(new Error(`call to ${waiter.host} not sent — no running instance waits for its place`));
      }
      return;
    }
    const handle = clock.schedule(() => {
      this.wake = undefined;
      this.pump();
    }, next);
    this.wake = { clock, handle };
  }

  /**
   * The answer a held call gets instead of going out.
   *
   * @param host the host
   * @param what what is asked
   * @returns the error, or undefined when the call may go out
   */
  private refusal(host: string, what: string): HttpStatusError | undefined {
    const state = this.hosts.get(host);
    if (!state) {
      return undefined;
    }
    const left = this.heldMs(host);
    if (left > 0) {
      return new HttpStatusError(
        `${what} not sent — ${host} answered HTTP ${state.status}, held for ${Math.ceil(left / 1000)} s`,
        state.status,
      );
    }
    if (state.probing) {
      return new HttpStatusError(
        `${what} not sent — ${host} answered HTTP ${state.status}, one call is under way`,
        state.status,
      );
    }
    return undefined;
  }

  /**
   * A 2xx answer: the series of errors ends (a running 429 hold stays — it names its own end).
   *
   * @param host the host
   */
  private answered(host: string): void {
    const state = this.hosts.get(host);
    if (state) {
      state.probing = false;
      state.errors = 0;
    }
  }

  /**
   * A call that failed: a 429 holds the host for its `Retry-After`, a 5xx counts into the series; any other status
   * (an XML 400 for a node the model lacks) is the device's verdict and no error of the host, and a call nobody
   * answered is not the host's word at all.
   *
   * @param host the host
   * @param e what the call failed with
   */
  private failed(host: string, e: unknown): void {
    const state = this.hosts.get(host) ?? { until: 0, status: 0, errors: 0, probing: false };
    state.probing = false;
    if (e instanceof HttpStatusError && e.statusCode === 429) {
      state.status = 429;
      state.until = Math.max(state.until, this.now() + retryAfterMs(e.retryAfter, this.now()));
    } else if (e instanceof HttpStatusError && e.statusCode >= 500) {
      state.status = e.statusCode;
      state.errors++;
      if (state.errors >= ERRORS_BEFORE_HOLD) {
        const hold = Math.min(FIRST_HOLD_MS * 2 ** (state.errors - ERRORS_BEFORE_HOLD), MAX_HOLD_MS);
        state.until = Math.max(state.until, this.now() + hold);
      }
    }
    this.hosts.set(host, state);
  }
}

/**
 * The windows of one counterpart as `api-limits.json` declares them — read when a hold is made, so a window the
 * inventory's press lowers while the adapter loads the file is the one held (round 171, `test/press-hook.js`).
 *
 * @param name the counterpart's name in `api-limits.json`
 * @returns the windows
 */
export function windowsOf(name: string): readonly ApiLimit[] {
  const counterpart = API_COUNTERPARTS.find(c => c.name === name);
  if (!counterpart) {
    throw new Error(`api-limits.json declares no '${name}'`);
  }
  return counterpart.limits;
}

/**
 * The receivers' HTTP windows (see {@link windowsOf}).
 *
 * @returns the windows
 */
export function httpWindows(): readonly ApiLimit[] {
  return windowsOf(HTTP_COUNTERPART);
}

/**
 * The wait a `Retry-After` names — seconds or an HTTP date (RFC 9110 §10.2.3); without a readable one the default.
 *
 * @param header the header's value
 * @param now the current time
 * @returns the wait in milliseconds, within the longest one
 */
export function retryAfterMs(header: string | undefined, now: number): number {
  const text = typeof header === "string" ? header.trim() : "";
  const ms = /^\d+$/.test(text)
    ? Number(text) * 1000
    : Number.isNaN(Date.parse(text))
      ? DEFAULT_RETRY_AFTER_MS
      : Date.parse(text) - now;
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

/** The one hold of this process (see {@link HostHold}). */
export const HOST_HOLD = new HostHold();
