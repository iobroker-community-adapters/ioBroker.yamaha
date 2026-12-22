// Augment the ioBroker adapter config with this adapter's native settings.
// Keep this in sync with io-package.json "native".
declare global {
  namespace ioBroker {
    interface AdapterConfig {
      /** The MusicCast event port, declared for the admin's port-conflict check (fleet listen-port standard); the receiver always listens on 41100. */
      port: number;
      /**
       * The one network interface of this instance (fleet standard "one interface"): the address it listens, searches,
       * sends and connects on, and the address the admin's port-conflict check reads beside `port`; empty or 0.0.0.0 =
       * every address.
       */
      bind: string;
      /**
       * Whether the network search runs: `auto` while no device is typed in (the 0.5.4 receiver does
       * not count; the behaviour of every installation before 2.9.0), `always` next to the typed devices (mixed operation),
       * `never` not at all. The devices live in their device objects since 3.5.0 (`device-list.ts`). Three-valued so an upgrade needs no written value to keep behaving
       * exactly as it did.
       */
      discovery: "auto" | "always" | "never";
      /** Poll interval in seconds for XML/pre-2010 devices. */
      xmlPollInterval: number;
      /** Datapoint-group switches (default on); a false one skips that group's objects. */
      group_player: boolean;
      group_tuner: boolean;
      group_multiroom: boolean;
      group_hdmi: boolean;
      group_scene: boolean;
      group_sound: boolean;
      group_advanced: boolean;
      group_clock: boolean;
      /** Whether a datapoint the user records goes when the adapter no longer provides it (fleet deletion options). */
      deleteRecordedStates: boolean;
      /** Whether its recorded data goes with it; asked for only while the first option is on. */
      deleteRecordedHistory: boolean;
    }
  }
}

export {};
