import {
  isExcluded,
  readExcluded,
  readIgnored,
  writeExcluded,
  writeIgnored,
  type DiscoveredStoreDeps,
  type ExcludedEntry,
} from "./discovered-store";
import { excludedStoreDeps, ignoredStoreDeps } from "./discovered-store-deps";
import { storedFound } from "./device-list";
import { errText } from "./err-text";
import type { DeviceRecord } from "./types";

/**
 * The ONE owner of the three device lists — the devices the search found (in their device objects, `native.found`,
 * since 3.5.0), and in the instance data directory `excluded.json` (what the user deleted) and `ignored.json` (2.x's
 * deletes) — for the adapter and the device manager alike (review 2026-10-05, A2/A28/A31).
 *
 * Six writers used to read, change and write the found list each on its own: a delete in the device manager that fell
 * between a search's read and its write came back with the search's write. Every change now runs as one step on one
 * promise chain: the three lists are read, the change is computed on what was read, the lists are written — and the next
 * step starts only after that. A list that could not be read is never written over: a broken `excluded.json` read
 * as empty, and the next delete wrote one entry over all the earlier ones (Y-13).
 */

/** The three lists. */
export type StoreName = "discovered" | "excluded" | "ignored";

/** The order the lists are written in: the exclusions first — a search running meanwhile must already read them. */
const WRITE_ORDER: readonly StoreName[] = ["excluded", "ignored", "discovered"];

/** Where each list lives, for the log lines. */
const FILE_OF: Readonly<Record<StoreName, string>> = {
  discovered: "the found devices' objects",
  excluded: "excluded.json",
  ignored: "ignored.json",
};

/** What a list that cannot be read costs until it can — said once in the warning. */
const CONSEQUENCE: Readonly<Record<StoreName, string>> = {
  discovered: "found devices run but are not remembered across a restart, and no device's objects are removed",
  excluded: "the search adds no new device (it could be one you deleted), and no device can be deleted",
  ignored: "the search adds no new device (it could be one you deleted), and no device can be deleted",
};

/**
 * The found devices, held in their device objects — the adapter supplies the object access (its one write chain per
 * device object).
 */
export interface FoundDevices {
  /** The found devices as their device objects carry them; rejects when the objects cannot be read. */
  read(): Promise<DeviceRecord[]>;
  /** Store one found device in its device object (`native.found`), creating the object when there is none. */
  put(record: DeviceRecord): Promise<void>;
  /** Take the found entry off a device object; the object and its tree stay (the start cleanup decides on them). */
  drop(id: string): Promise<void>;
}

/** The three lists as one read saw them. */
export interface StoreSnapshot {
  /** The devices the search found and remembers. */
  discovered: DeviceRecord[];
  /** The devices the user deleted. */
  excluded: ExcludedEntry[];
  /** The ids 2.x kept out of the search. */
  ignored: string[];
  /** The lists that exist but could not be read — empty here, and never written over. */
  unreadable: ReadonlySet<StoreName>;
}

/** New contents for some of the lists — a list left out stays as it is. */
export interface StoreChanges {
  /** The new found list. */
  discovered?: DeviceRecord[];
  /** The new `excluded.json`. */
  excluded?: ExcludedEntry[];
  /** The new `ignored.json`. */
  ignored?: string[];
}

/**
 * What became of one list's change: `written`; `unchanged` (the same as stored, nothing written); `refused` (it could
 * not be read, so it is not written over); `failed` (the write failed); `skipped` (an earlier list of the same
 * change was refused or failed — the parts of one change go together or not at all).
 */
export type ListWrite = "written" | "unchanged" | "refused" | "failed" | "skipped";

/** What became of each list a change named. */
export type StoreWrites = Partial<Record<StoreName, ListWrite>>;

/** The lines the owner writes. */
export interface StoreLog {
  /** Routine. */
  debug(message: string): void;
  /** A list that cannot be read — once per outage. */
  warn(message: string): void;
}

/**
 * The remembered devices the user did not delete — the one exclusion filter every path applies: the start, the idle
 * devices, the start cleanup, the device cards (review 2026-10-05, A31). A record that is in the store AND excluded is a
 * delete whose store write failed; it must not come back as an idle device, a card or a kept tree.
 *
 * @param now what the stores hold
 * @returns the remembered records that are not excluded
 */
export function rememberedDevices(now: StoreSnapshot): DeviceRecord[] {
  return now.discovered.filter(device => !isExcluded(now.ignored, now.excluded, device));
}

/** The owner of the three lists — see the module comment. */
export class DeviceStores {
  /** The step in flight; the next one starts behind it. */
  private chain: Promise<unknown> = Promise.resolve();
  /** The lists already warned about in this outage. */
  private readonly warned = new Set<StoreName>();

  /**
   * @param files the file access of the two exclusion lists
   * @param found the found devices' objects
   * @param log where the owner reports
   */
  public constructor(
    private readonly files: Readonly<Record<"excluded" | "ignored", DiscoveredStoreDeps>>,
    private readonly found: FoundDevices,
    private readonly log: StoreLog,
  ) {}

  /**
   * The three lists as they are now — behind every change in flight.
   *
   * @returns the snapshot
   */
  public read(): Promise<StoreSnapshot> {
    return this.queue(() => this.readAll());
  }

  /**
   * Change the lists in one step: read all three, compute the change on what was read, write what changed. The change
   * function runs once, synchronously, on the chain — it must not call the owner again (it would wait for itself).
   *
   * @param change the new contents of the lists that change, or undefined for none
   * @returns what became of each list the change named
   */
  public update(change: (now: StoreSnapshot) => StoreChanges | undefined): Promise<StoreWrites> {
    return this.queue(async () => {
      const now = await this.readAll();
      const next = change(now) ?? {};
      const writes: StoreWrites = {};
      let stopped = false;
      for (const name of WRITE_ORDER) {
        const content = next[name];
        if (content === undefined) {
          continue;
        }
        if (stopped) {
          writes[name] = "skipped";
          continue;
        }
        writes[name] = await this.writeOne(name, content, now);
        stopped = writes[name] === "refused" || writes[name] === "failed";
      }
      return writes;
    });
  }

  /**
   * Run one step behind the one in flight.
   *
   * @param run the step
   * @returns what the step returns
   */
  private queue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /**
   * Read the three lists, noting the ones that cannot be read.
   *
   * @returns the snapshot
   */
  private async readAll(): Promise<StoreSnapshot> {
    const unreadable = new Set<StoreName>();
    const note =
      (name: StoreName) =>
      (problem: string): void => {
        unreadable.add(name);
        this.reportUnreadable(name, problem);
      };
    let discovered: DeviceRecord[] = [];
    try {
      discovered = await this.found.read();
    } catch (e) {
      note("discovered")(errText(e));
    }
    const excluded = readExcluded(this.files.excluded, note("excluded"));
    const ignored = readIgnored(this.files.ignored, note("ignored"));
    for (const name of WRITE_ORDER) {
      if (!unreadable.has(name)) {
        this.warned.delete(name); // readable again — a new outage is warned about again
      }
    }
    return { discovered, excluded, ignored, unreadable };
  }

  /**
   * Write one list of a change.
   *
   * @param name the list
   * @param content its new content
   * @param now what the read of this step saw
   * @returns what became of it
   */
  private async writeOne(
    name: StoreName,
    content: DeviceRecord[] | ExcludedEntry[] | string[],
    now: StoreSnapshot,
  ): Promise<ListWrite> {
    if (JSON.stringify(content) === JSON.stringify(now[name])) {
      return "unchanged";
    }
    if (now.unreadable.has(name)) {
      this.log.debug(`${FILE_OF[name]}: not written — it could not be read, and what it holds is kept`);
      return "refused";
    }
    const written =
      name === "discovered"
        ? await this.writeFound(content as DeviceRecord[], now.discovered)
        : name === "excluded"
          ? writeExcluded(this.files.excluded, content as ExcludedEntry[])
          : writeIgnored(this.files.ignored, content as string[]);
    return written ? "written" : "failed";
  }

  /**
   * Write the found list into the device objects: a record that is new or changed goes into its object, one that left
   * loses its entry there. A failed write is logged and answers false, like a list file's.
   *
   * @param next the found list to store
   * @param before what the read of this step saw
   * @returns whether every object was written
   */
  private async writeFound(next: readonly DeviceRecord[], before: readonly DeviceRecord[]): Promise<boolean> {
    const stored = new Map(before.map(record => [record.id, JSON.stringify(storedFound(record))]));
    try {
      for (const record of next) {
        if (stored.get(record.id) !== JSON.stringify(storedFound(record))) {
          await this.found.put(record);
        }
      }
      for (const { id } of before) {
        if (!next.some(record => record.id === id)) {
          await this.found.drop(id);
        }
      }
      return true;
    } catch (e) {
      this.log.debug(`found devices: write failed (${errText(e)})`);
      return false;
    }
  }

  /**
   * Say that a list cannot be read: once per outage at warn, then at debug.
   *
   * @param name the list
   * @param problem why
   */
  private reportUnreadable(name: StoreName, problem: string): void {
    const line = `${FILE_OF[name]} cannot be read (${problem}) — it is kept as it is and not written to; ${CONSEQUENCE[name]} until it can be read again`;
    if (this.warned.has(name)) {
      this.log.debug(line);
      return;
    }
    this.warned.add(name);
    this.log.warn(line);
  }
}

/**
 * The store owner over an adapter's instance data directory and its device objects.
 *
 * @param adapter the adapter (data directory and log)
 * @param found the found devices' objects
 * @returns the owner — make ONE per adapter and hand it to everything that reads or writes the lists
 */
export function deviceStoresOf(adapter: ioBroker.Adapter, found: FoundDevices): DeviceStores {
  return new DeviceStores(
    { excluded: excludedStoreDeps(adapter), ignored: ignoredStoreDeps(adapter) },
    found,
    adapter.log,
  );
}
