import { BrowseEngine } from "./browse-engine";
import { browseObjectDefs, remoteObjectDefs } from "./objects";
import type { BrowseDriver } from "./types";
import type { ObjectDef } from "../catalog/types";
import type { ControllerLog } from "../controller";
import type { LogOnce } from "../log-once";
import { problemLog } from "../problem-log";

/** What creating a browsing surface needs from its controller. */
export interface BrowseSurfaceDeps {
  /** Create or update an object in the device tree. */
  upsertObject(id: string, def: ObjectDef): Promise<void>;
  /** Write a browse state with ack (already guarded against a closed connection). */
  emit(relativeId: string, value: boolean | number | string | null): void;
  /** Adapter log. */
  log: ControllerLog;
  /** What the adapter already said once (see `ControllerDepsBase`). */
  once?: LogOnce;
  /** Adapter-managed delay that ends when the connection closes. */
  delay(ms: number): Promise<void>;
}

/**
 * The controller log with the device in front of every line, as the controllers write theirs. The engine's lines —
 * and the drivers', which log through the engine — named no device, so on an installation with two receivers a
 * dropped key or a failed menu step could not be placed (review 2026-10-05, A56).
 *
 * @param deviceId the id-safe device id
 * @param log the controller log
 * @returns the log that names the device
 */
function deviceLog(deviceId: string, log: ControllerLog): ControllerLog {
  return {
    debug: message => log.debug(`${deviceId}: ${message}`),
    info: message => log.info(`${deviceId}: ${message}`),
    warn: message => log.warn(`${deviceId}: ${message}`),
  };
}

/**
 * Create the `player.browse.*` surface for one transport: its objects, the engine that
 * owns the states, and the wiring between them. All three transports need exactly this
 * sequence, so it lives here once instead of being copied into each controller.
 *
 * Returns undefined when the device offers nothing browsable — then no objects are created
 * at all, which is what keeps the folder off devices that cannot browse.
 *
 * @param driver the transport's list driver
 * @param deviceId the id-safe device id
 * @param deps the controller callbacks
 * @param unproven true when the transport claims the surface without having proved it
 * @returns the engine driving the surface, or undefined when there is nothing to browse
 */
export async function createBrowseSurface(
  driver: BrowseDriver & { attach(engine: BrowseEngine): void },
  deviceId: string,
  deps: BrowseSurfaceDeps,
  unproven = false,
): Promise<BrowseEngine | undefined> {
  const sources = driver.sources();
  if (Object.keys(sources).length === 0) {
    return undefined;
  }
  const built = [
    ...browseObjectDefs(sources, driver.playContainer !== undefined),
    ...remoteObjectDefs(driver.cursorValues, driver.menuValues),
  ];
  // A claim the transport could not prove is marked, so the coordinator prefers one that
  // could — see ObjectDef.unproven (#613 through the standby door).
  const defs = unproven ? built.map(def => ({ ...def, unproven: true })) : built;
  for (const def of defs) {
    await deps.upsertObject(`${deviceId}.${def.id}`, def);
  }
  const engine = new BrowseEngine(driver, {
    emit: (id, value) => deps.emit(id, value),
    log: deviceLog(deviceId, deps.log),
    problems: problemLog(deviceId, deps.log, deps.once),
    delay: deps.delay,
  });
  driver.attach(engine);
  engine.seed();
  return engine;
}
