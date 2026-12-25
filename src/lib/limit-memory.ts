import { readDataFile, writeDataFile } from "./data-file";
import { HOST_HOLD, type HoldMemory, type HostHold } from "./host-hold";
import { SSDP_SENDS } from "./network-search";
import { YNCA_CONNECTIONS } from "./ynca/ynca-client";

/** The file in the instance data folder (the same name as in govee-smart, whose `limit-memory.ts` is the model). */
export const LIMIT_MEMORY_FILE = "rate-limits.json";

/** Every hold of the process that keeps windows of `api-limits.json`, under its name in the file. */
const HOLDS: Readonly<Record<string, HostHold>> = {
  http: HOST_HOLD,
  ynca: YNCA_CONNECTIONS,
  search: SSDP_SENDS,
};

/**
 * Lay into the holds what the previous process of this instance sent within their windows — before the first call. No
 * file, or an unusable one, counts nothing.
 *
 * @param dir the instance data folder
 * @param holds the holds by their name in the file
 */
export function loadLimitMemory(dir: string, holds: Readonly<Record<string, HostHold>> = HOLDS): void {
  const { value } = readDataFile(dir, LIMIT_MEMORY_FILE);
  for (const [name, hold] of Object.entries(holds)) {
    hold.remember(holdMemoryOf((value as Record<string, unknown> | null | undefined)?.[name]));
  }
}

/**
 * Leave the holds' windows for the next process of this instance.
 *
 * @param dir the instance data folder
 * @param holds the holds by their name in the file
 */
export function saveLimitMemory(dir: string, holds: Readonly<Record<string, HostHold>> = HOLDS): void {
  const memory = Object.fromEntries(Object.entries(holds).map(([name, hold]) => [name, hold.memory()]));
  writeDataFile(dir, LIMIT_MEMORY_FILE, memory);
}

/**
 * One hold's memory as it comes back from the file — lists of times only, anything else is left out.
 *
 * @param raw what the file holds
 * @returns the memory
 */
function holdMemoryOf(raw: unknown): HoldMemory {
  const memory: HoldMemory = {};
  for (const [host, ends] of Object.entries(raw ?? {})) {
    if (Array.isArray(ends)) {
      memory[host] = ends.filter((end): end is number => typeof end === "number" && Number.isFinite(end));
    }
  }
  return memory;
}
