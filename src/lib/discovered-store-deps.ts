import * as utils from "@iobroker/adapter-core";
import { readDataFile, writeDataFile } from "./data-file";
import type { DiscoveredStoreDeps } from "./discovered-store";

/**
 * The file access of `discovered.json`, the found devices of a version before 3.5.0 — read once, when the device list
 * moves into the device objects (`takeOverDeviceLists`), and never written again.
 *
 * @param adapter the adapter instance (for the data dir and the log)
 * @returns the store's read/write/log dependencies
 */
export function discoveredStoreDeps(adapter: ioBroker.Adapter): DiscoveredStoreDeps {
  return fileStoreDeps(adapter, "discovered.json");
}

/**
 * The ignored-devices store's file-access deps — the device ids the user deleted from the
 * auto-discovered list, so a following network search does not put them back. Its own file
 * next to the discovered one, so neither format has to migrate.
 *
 * @param adapter the adapter instance (for the data dir and the log)
 * @returns the store's read/write/log dependencies
 */
export function ignoredStoreDeps(adapter: ioBroker.Adapter): DiscoveredStoreDeps {
  return fileStoreDeps(adapter, "ignored.json");
}

/**
 * One JSON file in the instance data directory as store deps (no `native` write, so no restart), through the fleet's one
 * access to such files (`data-file.ts`).
 *
 * Only a file that is not there yet reads as "nothing stored". Every other failure — EACCES after a backup was restored
 * as root, EIO, a directory in the file's place, a file cut off mid-write — is named as an error: an unreadable store is
 * not an empty one, and the start cleanup took an empty one for "no device remembered" and deleted every remembered
 * device's tree (review 2026-10-05, A2).
 *
 * @param adapter the adapter instance (for the data dir and the log)
 * @param fileName the file inside the instance data directory
 * @returns the store's read/write/log dependencies
 */
function fileStoreDeps(adapter: ioBroker.Adapter, fileName: string): DiscoveredStoreDeps {
  const dir = utils.getAbsoluteInstanceDataDir(adapter);
  return {
    read: () => readDataFile(dir, fileName),
    write: value => writeDataFile(dir, fileName, value),
    log: { debug: message => adapter.log.debug(message) },
  };
}

/**
 * The exclusion store's file-access deps — `excluded.json` next to `ignored.json`: the entries
 * carry address and identity, which the plain id list cannot (see `readExcluded`).
 *
 * @param adapter the adapter instance (for the data dir and the log)
 * @returns the store's read/write/log dependencies
 */
export function excludedStoreDeps(adapter: ioBroker.Adapter): DiscoveredStoreDeps {
  return fileStoreDeps(adapter, "excluded.json");
}
