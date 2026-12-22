import { ID_SCHEME } from "../device-id";

/**
 * What a device object needs on top of the fleet's move (`datapoint-move.ts`) when its tree goes to a new id: the master
 * carries every object, value, recording, room, function and alias; only the device object's own fields that NAME the old
 * id are this adapter's matter.
 *
 * - the placeholder name: a device the adapter could not name yet carries its id as its name, and a copy that kept the
 *   OLD id there would read as a name the user gave (`nextDeviceLabel`) and stay for good; its label likewise;
 * - the name of a device entered by hand, which is its id too (`takeOverDeviceLists`, the card's add) — the 0.5.4
 *   receiver's address stays, it marks the device that follows its receiver (`parseDevices`);
 * - the decision `native.nextId` ({@link nextIdOf}), which is fulfilled once the copy is whole, and the mark
 *   `native.idScheme`, which says so.
 */

/**
 * The id a device object goes to at the next start (`native.nextId`), decided at the device's first contact or by the
 * start itself. The copy under the new id carries the key too, until {@link settledDevice} takes it off.
 *
 * @param native the device object's `native`
 * @returns the namespace-relative id, or undefined when nothing is decided
 */
export function nextIdOf(native: unknown): string | undefined {
  const next = (native as { nextId?: unknown } | null | undefined)?.nextId;
  return typeof next === "string" && /^[A-Za-z0-9\-_]+$/.test(next) ? next : undefined;
}

/**
 * The device object under its new id once everything below it is written: the fields that named the old id name the new
 * one, the decision is taken off, the id is marked final.
 *
 * @param obj the device object as the move wrote it
 * @param from the old device id
 * @param to the new device id
 * @returns the object to write whole, or undefined when `obj` is not the copy of that device
 */
export function settledDevice(obj: ioBroker.Object, from: string, to: string): ioBroker.SettableObject | undefined {
  const copy = JSON.parse(JSON.stringify(obj)) as {
    common: Record<string, unknown>;
    native?: Record<string, unknown>;
  };
  const native = (copy.native ??= {});
  const entered = native.entered as { name?: unknown } | null | undefined;
  const namesOld = copy.common.name === from || native.label === from || entered?.name === from;
  // Without the decision (a move an earlier version began) only a fresh, unmarked copy that still names the old id counts.
  if (native.nextId !== to && !(namesOld && native.idScheme !== ID_SCHEME)) {
    return undefined;
  }
  if (copy.common.name === from) {
    copy.common.name = to;
  }
  if (native.label === from) {
    delete native.label;
    delete native.labelRank;
  }
  if (entered?.name === from) {
    entered.name = to;
  }
  delete native.nextId;
  native.idScheme = ID_SCHEME;
  return copy as unknown as ioBroker.SettableObject;
}
