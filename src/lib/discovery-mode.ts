import { SettingsError } from "./start-failure";

/** The modes of the network search, in the order the settings offer them; the first is the default. */
export const DISCOVERY_MODES = ["auto", "always", "never"] as const;

/** When the network is searched for receivers — see {@link DISCOVERY_MODES}. */
export type DiscoveryMode = (typeof DISCOVERY_MODES)[number];

/**
 * The search mode a setting names. An instance without the key, or with the key emptied (`null` is how a setting is
 * removed, the instance config is only ever extended), searches in the default mode. A value no setting offers is a
 * settings error: guessing would search the network of a user who may have switched that off.
 *
 * @param value `native.discovery`
 * @returns the mode
 */
export function discoveryModeOf(value: unknown): DiscoveryMode {
  if (value === undefined || value === null || value === "") {
    return DISCOVERY_MODES[0];
  }
  const mode = DISCOVERY_MODES.find(known => known === value);
  if (mode === undefined) {
    throw new SettingsError(
      `The network search is set to ${JSON.stringify(value)}, which is no search mode - choose one under "Search the network for devices" in the adapter settings`,
    );
  }
  return mode;
}
