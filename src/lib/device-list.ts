import { identityFrom, storedIdentity, type StoredIdentity } from "./device-identity";
import { ID_SCHEME, RESERVED_DEVICE_IDS } from "./device-id";
import type { DeviceServices } from "./discovery";
import { nextIdOf } from "./lifecycle/device-move";
import type { DeviceRow } from "./pure-helpers";
import type { DeviceRecord } from "./types";

/**
 * The device list lives in the device objects (3.5.0). What the adapter learns or makes lies outside the instance's
 * settings — devices as objects of their own, as homewizard does since 0.3.0 (krobi 2026-11-05 22:46, Werkbank round
 * 170): writing an instance's `native` restarts it, writing a device object restarts nothing.
 *
 * - A device the user entered carries `native.entered`: the address typed (a hostname too), and a name — the device
 *   id, or the address itself for the 0.5.4 adapter's single receiver, which marks the device that follows its receiver
 *   to a new address (`parseDevices`). Both keys are always written, so the merge of a write replaces the entry whole.
 * - A device the search found carries `native.found`: the address it answered at, its identity, model and services.
 *
 * An entered device wins over a found one of the same id (`unionDevices`); a device object that carries neither is no
 * device of the list.
 */

/** What a device the user entered carries in its device object. */
export interface EnteredDevice {
  /** The device id, or the address for the 0.5.4 receiver — always written, read as absent when it is no text. */
  name?: string;
  /** The address the user typed. */
  ip: string;
}

/** What a found device carries in its device object — the record the search established, without the id. */
export interface FoundDevice {
  /** The address it answered at. */
  ip: string;
  /** Its serial and MAC, both keys always written (see `storedIdentity`). */
  identity?: StoredIdentity;
  /** The model its description advertised. */
  model?: string;
  /** The control services its description advertised. */
  services?: DeviceServices;
}

/** The two lists the device objects hold. */
export interface DeviceLists {
  /** The entered devices as table rows, each with the id of its object. */
  entered: Array<DeviceRow & { id: string }>;
  /** The found devices. */
  found: DeviceRecord[];
}

/** An object as a listing hands it over. */
interface ListedObject {
  _id?: unknown;
  type?: unknown;
  native?: unknown;
}

/**
 * Read the device list off the device objects. A device in the middle of an id move (`native.nextId`, see
 * `migrateDeviceIds`) is listed once: under its new id when the copy there is whole (the mark `native.idScheme`), under
 * its old id otherwise — a process that ended between the copy and the delete must not run the receiver twice.
 *
 * @param objects the adapter's device objects (`getDevicesAsync`, or every object of the namespace)
 * @param namespace the adapter namespace (e.g. `yamaha.0`)
 * @returns the entered and the found devices
 */
export function deviceListsOf(objects: Iterable<ListedObject | null | undefined>, namespace: string): DeviceLists {
  const devices = new Map<string, Record<string, unknown>>();
  for (const obj of objects) {
    if (!obj || obj.type !== "device" || typeof obj._id !== "string" || !obj._id.startsWith(`${namespace}.`)) {
      continue;
    }
    const id = obj._id.slice(namespace.length + 1);
    if (id.includes(".") || RESERVED_DEVICE_IDS.has(id)) {
      continue;
    }
    devices.set(id, isRecord(obj.native) ? obj.native : {});
  }
  const skipped = new Set<string>();
  for (const [id, native] of devices) {
    const target = nextIdOf(native);
    if (target === undefined || target === id) {
      continue;
    }
    skipped.add(devices.get(target)?.idScheme === ID_SCHEME ? id : target);
  }
  const lists: DeviceLists = { entered: [], found: [] };
  for (const [id, native] of devices) {
    if (skipped.has(id)) {
      continue;
    }
    const entered = enteredOf(native.entered);
    if (entered) {
      lists.entered.push({ id, ...entered });
    }
    const found = foundOf(native.found);
    if (found) {
      lists.found.push({ id, ...found });
    }
  }
  return lists;
}

/**
 * A stored entered device, when it is one: an address, and a name only when it is text.
 *
 * @param raw the stored value (untrusted)
 * @returns the entered device, or undefined
 */
function enteredOf(raw: unknown): EnteredDevice | undefined {
  if (!isRecord(raw) || typeof raw.ip !== "string" || raw.ip === "") {
    return undefined;
  }
  return { ip: raw.ip, ...(typeof raw.name === "string" && raw.name !== "" ? { name: raw.name } : {}) };
}

/**
 * A stored found device as a record without its id, when it is one.
 *
 * @param raw the stored value (untrusted)
 * @returns the record fields, or undefined
 */
function foundOf(raw: unknown): Omit<DeviceRecord, "id"> | undefined {
  if (!isRecord(raw) || typeof raw.ip !== "string" || raw.ip === "") {
    return undefined;
  }
  const identity = isRecord(raw.identity) ? identityFrom(raw.identity) : undefined;
  const services = isRecord(raw.services) ? raw.services : undefined;
  return {
    ip: raw.ip,
    ...(identity ? { identity } : {}),
    ...(typeof raw.model === "string" && raw.model !== "" ? { model: raw.model } : {}),
    ...(services && typeof services.yxc === "boolean" && typeof services.xml === "boolean"
      ? { services: { yxc: services.yxc, xml: services.xml } }
      : {}),
  };
}

/**
 * A found record in the form its device object stores it.
 *
 * @param record the record the search established
 * @returns what `native.found` holds
 */
export function storedFound(record: DeviceRecord): FoundDevice {
  return {
    ip: record.ip,
    ...(record.identity ? { identity: storedIdentity(record.identity) } : {}),
    ...(record.model ? { model: record.model } : {}),
    ...(record.services ? { services: { ...record.services } } : {}),
  };
}

/**
 * Whether a value is a plain object.
 *
 * @param value the value
 * @returns whether it is one
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
