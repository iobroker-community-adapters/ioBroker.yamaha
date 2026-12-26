import * as utils from "@iobroker/adapter-core";
import { join } from "node:path";
import type { ClientRequest } from "node:http";
import { attemptDevice } from "./lib/attempt-device";
import { isIPv4, resolveIPv4, searchInterfaces } from "./lib/network-interfaces";
import { chosenAddress } from "./lib/network-address";
import { decideSourceAddress, sourceAddress } from "./lib/source-address";
import { HOST_HOLD } from "./lib/host-hold";
import { loadLimitMemory, saveLimitMemory } from "./lib/limit-memory";
import { isGroupEnabled } from "./lib/catalog/groups";
import { explanation } from "./lib/catalog/explanation";
import { qualifiedName } from "./lib/catalog/qualified-name";
import type { ObjectDef } from "./lib/catalog/types";
import { VolumePresentation } from "./lib/volume-presentation";
import { DEVICE_TYPE_ICONS, iconForModel } from "./lib/device-type";
import {
  BOUND_FIELDS,
  type BoundFields,
  boundsOfCommon,
  childlessChannelIds,
  LABEL_RANK,
  type LabelRank,
  labelRankOf,
  formDiffers,
  deviceRows,
  type DeviceRow,
  isDottedQuad,
  legacyDeviceRow,
  couldBe,
  mergeDiscovered,
  neverWrittenStateIds,
  nextDeviceLabel,
  parseDevices,
  sanitizeId,
  unionDevices,
  renamedObjectIds,
  staleObjects,
  stripNamespace,
  writeOnlyStateIds,
} from "./lib/pure-helpers";
import type { LogOnce } from "./lib/log-once";
import { logOnceOn } from "./lib/problem-log";
import { ID_SCHEME, modelId, RESERVED_DEVICE_IDS, serialId } from "./lib/device-id";
import { TRANSPORT_LABELS } from "./lib/ready-line";
import { nextIdOf, settledDevice } from "./lib/lifecycle/device-move";
import { journalTarget, moveDatapoints, resumeMoves } from "./lib/datapoint-move";
import { failStart } from "./lib/start-failure";
import { StateMirror } from "./lib/lifecycle/write-mirror";
import { coveredBy, KnownObjects, mergedWith, type KnownObjectsAdapter } from "./lib/known-objects";
import { NetworkSearch } from "./lib/network-search";
import { errText } from "./lib/err-text";
import { readDataFile, writeDataFile } from "./lib/data-file";
import { migrateNativeKeys, type NativeKeyMigration } from "./lib/native-key-migration";
import { tName } from "./lib/i18n";
import { withValueLabels } from "./lib/catalog/state-labels";
import { discoverYamaha, probeDescription, type DiscoveredDevice } from "./lib/discovery";
import { discoveryModeOf } from "./lib/discovery-mode";
import { SsdpListener, type SsdpNotify } from "./lib/ssdp-listener";
import { isExcluded, readDiscovered } from "./lib/discovered-store";
import { discoveredStoreDeps } from "./lib/discovered-store-deps";
import { deviceListsOf, storedFound, type DeviceLists, type EnteredDevice } from "./lib/device-list";
import { type DeviceStores, deviceStoresOf, rememberedDevices } from "./lib/device-stores";
import {
  contradicts,
  identityFrom,
  mergeIdentity,
  sameDevice,
  storedIdentity,
  type DeviceIdentity,
} from "./lib/device-identity";
import { YxcPushReceiver } from "./lib/yxc/push-receiver";
import { registerUsedResource } from "./lib/used-resources";
import { PushLiveness } from "./lib/yxc/push-liveness";
import { YamahaDeviceManagement } from "./device-management";
import type { DeviceRecord } from "./lib/types";
import { PerDeviceCaches } from "./lib/lifecycle/per-device";
import { DeviceSupervisor, type ConnectionHandle } from "./lib/lifecycle/device-supervisor";
import { RECONNECT_BASE_MS, RECONNECT_MAX_MS, ReconnectStrategy } from "./lib/lifecycle/reconnect-strategy";
import type { YncaSubunitCache } from "./lib/ynca/subunit-cache";
import type { ProbeMemory } from "./lib/lifecycle/probe-memory";
import {
  DeviceProfileStore,
  identityOfDeviceObject,
  isPlainObject,
  loadCapabilityProfile,
  modelFrom,
} from "./lib/lifecycle/capability-profile";
import { emptyLearnedTree } from "./lib/lifecycle/learned-tree";
import {
  YamahaReportSource,
  type DiagnosticsDeviceState,
  type DiagnosticsHost,
} from "./lib/diagnostics/diagnostics-handler";
import { ReportJobs } from "./lib/diagnostics/report-jobs";
import { LogRing } from "./lib/diagnostics/log-ring";
import { TrafficRecorder } from "./lib/diagnostics/traffic-recorder";

/** Longest a delete waits for a device's running connection attempt (every transport times out sooner). */
const REMOVE_SETTLE_CAP_MS = 30000;

/** The adapter's own object tree as `getAdapterObjectsAsync` lists it. */
type AdapterObjects = Awaited<ReturnType<ioBroker.Adapter["getAdapterObjectsAsync"]>>;

/** The profile file in the instance data directory: every device's capability profile by device id. */
const PROFILE_FILE = "profiles.json";

/** The pictograms THIS version draws — anything else in `common.icon` is an older adapter's drawing. */
const CURRENT_PICTOGRAMS: ReadonlySet<string> = new Set(Object.values(DEVICE_TYPE_ICONS));

/**
 * The model a device's capability profile remembers, for a device that is off right now.
 * Any transport's identity will do — the model name is the same on all three.
 *
 * @param native the device object's native part (untrusted storage)
 * @param profile the device's entry of the profile file (see {@link profileText})
 * @returns the remembered model name, or undefined
 */
function rememberedModel(native: Record<string, unknown> | undefined, profile?: string): string | undefined {
  try {
    // The one resolver (A29); `native.model` outlives a discovery-schema bump (A22).
    return modelFrom(loadCapabilityProfile(native, profile).memory ?? {}, native?.model);
  } catch {
    return undefined;
  }
}

/**
 * A device's entry of the profile file as the profile text the loaders read.
 *
 * @param profiles the profile file's entries; undefined when it could not be read
 * @param deviceId the id-safe device id
 * @returns the profile text, or undefined when the file holds none for the device
 */
function profileText(profiles: Record<string, unknown> | undefined, deviceId: string): string | undefined {
  return JSON.stringify(profiles?.[deviceId]); // no entry stays undefined
}

/**
 * Instance settings an earlier release declared and this one no longer reads. js-controller adds a
 * missing key on an update but never removes one, so each stayed in every installation for good.
 * Where the code still takes a value over, that happens BEFORE the drop: `group_zones` folds into
 * `group_multiroom` (`foldGroupZones`), and the 2.8.0 `volumeAsPercent` switch is first written down at every existing
 * device object as its own answer (`handOverVolumePercent`) — while a known device has no object yet,
 * the key stays and is dropped on a later start. The device list goes its own way ({@link DEVICE_LIST_DROPS}). The
 * chosen interface moves from `networkInterface` onto `bind`, the one interface the admin's port-conflict check reads
 * (fleet standard "one interface", check listen-port-declaration R9); an empty one becomes "0.0.0.0", since the admin
 * skips an instance whose `bind` is empty.
 */
const NATIVE_KEY_MIGRATIONS: NativeKeyMigration[] = [
  { from: "networkInterface", to: "bind", coerce: v => (typeof v === "string" && v.trim()) || "0.0.0.0" },
  { drop: "elapsedInterval" }, // 0.1.x — the play-time poll
  { drop: "webserverEnabled" }, // 0.1.x — the built-in web server
  { drop: "webserverPort" }, // 0.1.x — its port
  { drop: "intervall" }, // 0.5.x — the XML poll interval, now `xmlPollInterval`
  { drop: "refreshOnRealtime" }, // 0.5.x — realtime refresh
  { drop: "useRealtime" }, // 0.5.x — realtime events
  { drop: "hasXmlDevice" }, // until 0.14.0
  { drop: "group_zones" }, // until 0.17.0 — the zones group joined the multiroom group
  { drop: "volumeAsPercent" }, // 2.8.0 — the percent switch is a device setting since 2.9.0
  // Manifest keys of earlier releases that js-controller keeps in the instance's `common` for good.
  { commonDrop: "license" }, // since 0.1.0 — `common.licenseInformation` replaced it
  { commonDrop: "localLink" }, // since 0.1.0 — the adapter has no web page of its own
  { commonDrop: "materialize" }, // since 0.3.21 — the admin page is jsonConfig
  { commonDrop: "messagebox" }, // since 0.1.0 — `supportedMessages` declares what the adapter receives
  { commonDrop: "nondeletable" }, // since 0.0.2 — an instance must be deletable
];

/**
 * The device list of the versions before 3.5.0 in the instance settings — dropped only once its devices stand in their
 * device objects (`takeOverDeviceLists`); until then every start moves them again.
 */
const DEVICE_LIST_DROPS: NativeKeyMigration[] = [
  { drop: "devices" }, // until 3.3.0 — the device table
  { drop: "ip" }, // 0.5.x — the single receiver's address
  { drop: "IP" }, // 0.5.x of older installations — the same address
];

/** The three transports in attempt order — also the per-transport `info.transports.*` state ids. */
const TRANSPORT_IDS = TRANSPORT_LABELS.map(({ id }) => id);

/**
 * How long the datapoint balance waits for quiet before it logs. Devices connect
 * asynchronously and in parallel, so the line has to outlast the slowest of them.
 */
const DATAPOINT_BALANCE_SETTLE_MS = 5000;

/**
 * Shortest gap between two network searches triggered by an offline auto-found device. A
 * receiver that moved to another address answers nowhere else, so the search is the only way
 * back to it — but a device that is simply switched off must not turn that into a scan loop.
 */
const REDISCOVER_MIN_INTERVAL_MS = 300000;

/**
 * The gap before the FIRST search after a device lost a transport. A receiver that moved answers
 * nowhere at its old address, so the first transport to notice is the signal — waiting for the
 * last one (MusicCast: three five-minute polls) and then the throttle above made an address
 * change take twenty minutes. A device that stays off falls back to the throttle above.
 */
const REDISCOVER_QUICK_INTERVAL_MS = 20000;

/**
 * How long one unknown address is left alone after its description was probed on a NOTIFY. A
 * device repeats its alive every few minutes for every service it has; one probe per address
 * per minute is plenty, and a non-Yamaha device on the network costs one fetch a minute at most.
 */
const NOTIFY_PROBE_THROTTLE_MS = 60000;
/**
 * …unless the description could not be read: a receiver announces itself early in its boot,
 * before its HTTP server answers, and repeats the announcement within seconds — the boot burst
 * must not be locked out for a minute on the first miss.
 */
const NOTIFY_RETRY_MS = 5000;

/**
 * How long a device object's later writes are collected before ONE extendObject carries them: the
 * probe memory persists on every change (dozens within a first connect's first second), and name,
 * icon, identity and the id mark each arrive on their own a moment apart — one write each was four
 * to seven writes of the device object per start in the inventory run (audit 2026-09-29, E2).
 */
const DEVICE_PATCH_WINDOW_MS = 4500;

/** A device object as the start read it — or the verdict that it could not be read (see `storedDevice`). */
interface StoredDevice {
  /** The object; undefined when the device has none yet. */
  object: ioBroker.Object | undefined;
  /** False when the object could not be read — then nothing the user set at it may be written over. */
  readable: boolean;
}

/** A device object's patch waiting for its coalescing window to end. */
interface PendingDevicePatch {
  /** The merged `common` fields (latest value per key wins). */
  common: Record<string, unknown>;
  /** The merged `native` fields (latest value per key wins). */
  native: Record<string, unknown>;
  /** The capability profile for the profile file (latest wins), and the profile keys to delete from the object once it is written. */
  profile?: { content: string; clearNative: readonly string[] };
  /** The window timer; undefined when the adapter refused one (shutdown) and the write ran at once. */
  timer?: ioBroker.Timeout;
}

/**
 * The adapter as the object store and the fleet's removal need it. Settings and log are read when they are asked for:
 * js-controller gives the adapter its log only after the constructor.
 *
 * @param adapter the adapter
 * @param startListing the listing the start already read — the tree is read ONCE, `snapshotExistingDatapoints` hands it in
 * @returns the calls of the store
 */
function objectStore(
  adapter: utils.AdapterInstance,
  startListing: () => AdapterObjects | undefined,
): KnownObjectsAdapter {
  return {
    namespace: adapter.namespace,
    get config() {
      return adapter.config;
    },
    get log() {
      return adapter.log;
    },
    extendObject: (id, obj) => adapter.extendObject(id, obj),
    setForeignObject: (id, obj) => adapter.setForeignObject(id, obj),
    delObjectAsync: (id, options) => adapter.delObjectAsync(id, options),
    getForeignObjectAsync: id => adapter.getForeignObjectAsync(id),
    getForeignStateAsync: id => adapter.getForeignStateAsync(id),
    sendToAsync: (instance, command, message, options) =>
      adapter.sendToAsync(instance, command, message as ioBroker.MessagePayload, options),
    setTimeout: (callback, ms) => adapter.setTimeout(callback, ms),
    clearTimeout: timer => adapter.clearTimeout(timer),
    getObjectListAsync: async params => {
      const listing = startListing();
      return listing
        ? { rows: Object.entries(listing).map(([id, value]) => ({ id, value })) }
        : adapter.getObjectListAsync(params);
    },
  };
}

/**
 * ioBroker.yamaha — controls Yamaha AV receivers and MusicCast devices.
 *
 * Each configured device is driven by a supervisor that keeps a multi-transport
 * handle online: every protocol the device answers — YNCA (amp control over a held
 * TCP connection, event-pushed), YXC (MusicCast, push + poll), XML/YNC (pre-2010,
 * polled over HTTP) — connects in parallel on one object tree, each datapoint owned
 * by the best-fitting transport. All YXC devices share one UDP push receiver, keyed
 * by source IP.
 */
class Yamaha extends utils.Adapter {
  /** The network searches running now — each one's finish, which `onUnload` calls (E4). */
  private readonly searchesInFlight = new Set<() => void>();
  /** The description fetches running now, destroyed by `onUnload` (E4). */
  private readonly fetchesInFlight = new Set<ClientRequest>();
  /** Every collection kept per device — deleting a device forgets them in one call (A28). */
  private readonly perDevice = new PerDeviceCaches();
  /** The percent switch of the volume datapoints — objects, both value directions, the switch itself (Y-05). */
  private readonly volume = new VolumePresentation(
    id => this.percentFor(id),
    this.perDevice,
    message => this.log.debug(message),
  );
  /**
   * Per device, whether its volume datapoints read 0…100 %. A device setting, not an instance
   * one: the adapter serves several receivers and 2.8.0's single checkbox hit all of them.
   */
  private readonly volumePercent = this.perDevice.map<boolean>();
  /**
   * The instance-wide percent switch of 2.8.0, read once per start. It decides what a device
   * that has not been asked yet inherits — see {@link ensureDeviceHeader}.
   */
  private legacyVolumePercent = false;

  /** deviceId → its supervisor, so a state change goes to ONE device, not to all of them. */
  private readonly supervisorById = this.perDevice.map<DeviceSupervisor>();
  private readonly deviceConnected = this.perDevice.map<boolean>();
  /** deviceId → the record it is currently running with, so an address change is visible. */
  private readonly deviceRecords = this.perDevice.map<DeviceRecord>();
  /** The addresses of all supervised devices — a multiroom group resolves its clients through it. */
  private readonly knownDeviceIps = new Set<string>();
  /**
   * deviceId → the IPv4 address a row's HOSTNAME resolves to. Every packet the adapter matches (an
   * SSDP answer, a NOTIFY, a MusicCast event) carries the numeric source address; compared with the
   * name, a `yamaha.fritz.box` row (typed, or carried over from 0.5.4) was started a second time or warned about as "elsewhere"
   * (audit 2026-09-24, A12).
   */
  private readonly resolvedHosts = this.perDevice.map<string>();
  /** Whether the network search runs in this instance — see {@link searchesTheNetwork}. */
  private discovering = false;
  /** The devices entered by hand (typed, or the 0.5.4 receiver), as their device objects carry them (`device-list.ts`). */
  private enteredRows: Array<DeviceRow & { id: string }> = [];
  /** The device manager changed the device list before this start had its push receiver — followed at its end. */
  private listChangedEarly = false;
  /**
   * The devices deleted in this session. A search that was already in flight when the card was
   * deleted read the stores BEFORE the exclusion was written — without this set it would
   * remember and start the device again a few seconds after the user removed it.
   */
  private readonly removed = new Set<string>();
  /**
   * The merge path (absorb what a search or a NOTIFY found, then start or move devices) runs one
   * at a time. Two overlapping runs — the quick re-search and a boot announcement — both found the
   * old supervisor stopped and started two for the same device; the first held the receiver's one
   * YNCA connection until the adapter stopped (audit 2026-09-24, A2).
   */
  private mergeChain: Promise<unknown> = Promise.resolve();
  /** The setup of a device in progress (header, profile) — a delete waits for it before it deletes. */
  private readonly starting = this.perDevice.map<Promise<void>>();
  /**
   * Per device, the object definitions last written — shared by every connection attempt, so a
   * device that comes back as a whole writes only what changed (audit 2026-09-24, A14). Dropped for
   * a device whenever objects of it are deleted, or a returning object would be skipped as unchanged.
   */
  private readonly writtenObjects = this.perDevice.map<Map<string, string>>();
  /**
   * deviceId → the address a MANUAL device was last seen answering at, away from its typed one.
   * The warning is said once per new address, not on every search.
   */
  private readonly warnedElsewhere = this.perDevice.map<string>();
  /**
   * What was already said once about a device — refused commands and its problems, over all its connections (#662); see
   * {@link saidOf}. A device deleted and added again starts anew.
   */
  private readonly saidOnce = this.perDevice.map<LogOnce>();
  /**
   * What was already said once about the search, whose failing interface or id collision repeats on every search (audit
   * 2026-09-24, A15) — no device's.
   */
  private readonly searchOnce = logOnceOn({
    debug: message => this.log.debug(message),
    info: message => this.log.info(message),
    warn: message => this.log.warn(message),
  });
  /** The devices whose connection attempt failed at least once in this session — "offline" proven, not assumed. */
  private readonly failedOnce = this.perDevice.set();
  /** The devices whose ready line this run has logged at info — a return after a drop logs it at debug. */
  private readonly readyShown = this.perDevice.set();
  /** deviceId → how many transports it had live at the last report, so a LOSS is visible. */
  private readonly liveTransportCount = this.perDevice.map<number>();
  /** deviceId → its diagnostics trail (in memory only). */
  private readonly recorders = this.perDevice.map<TrafficRecorder>();
  /** The offline devices a search already said it could not find — said once per outage. */
  private readonly reportedMissing = this.perDevice.set();
  /** Armed while an auto-found device is offline: the search that can bring it back. */
  private rediscoverTimer: ioBroker.Timeout | undefined;
  /** When the last background search ran, so the retry cannot become a scan loop. */
  private lastRediscovery = 0;
  private pushReceiver: YxcPushReceiver | undefined;
  /** The passive SSDP listener — only while the search is on; undefined when port 1900 could not be bound. */
  private ssdpListener: SsdpListener | undefined;
  /** address → when its description was last probed on a NOTIFY (the per-address throttle). */
  private readonly notifyProbed = new Map<string, number>();
  /**
   * Set the moment teardown begins: a connect attempt still in flight then resolves into
   * a closing adapter and must not arm keepalives/timers any more — the framework would
   * refuse them anyway, but with a warn line per attempt ("setInterval called, but
   * adapter is shutting down", seen live on the 1.7.0 upgrade restart).
   */
  private unloading = false;
  /**
   * True once the stop reported done: the databases close behind the unload callback, so what nothing waits for (a find
   * being set up) and still writes is lost (fleet suite D4) — the write paths below ({@link writeObject},
   * {@link replaceObject}, {@link deleteObject}, {@link writeStateNow}) let nothing through from here on.
   */
  private closed = false;
  /**
   * The running start. A stop reports done only after it: a start cut off in the middle of an id move or a takeover
   * goes on writing, and a write after the unload callback never reaches the database (fleet suite D4). Only
   * {@link onUnload} waits for it — a start that fails runs {@link shutdown} itself.
   */
  private startRun: Promise<void> = Promise.resolve();
  /** Settles {@link startRun} — called once the start ended, whichever way. */
  private startSettled = (): void => undefined;
  /** The deletes the user asked for that still run: {@link onUnload} waits for them too, a deleted device stays gone (Y-13). */
  private readonly deletesRunning = new Set<Promise<boolean>>();
  /** Gives the host hold back the timers this instance lent it (`HOST_HOLD.attach`) — called in onUnload. */
  private releaseHostHold: (() => void) | undefined;
  /**
   * Every datapoint that existed when this run started, filled ONCE before the cleanup and
   * before any device connects. Without it the balance below would report the whole tree as
   * new on every restart: `upsertObject` runs `extendObject` on every state it touches (the
   * role/unit retrofit), so "did the create path run?" is not the same question as "is this
   * datapoint new?".
   */
  private readonly knownDatapoints = this.perDevice.stateSet();
  /**
   * The `common.states` map every existing datapoint carried when this run started, then the
   * map last written by this run — what a clearing write has to be judged against (#619).
   * Filled from the same start-up read as {@link knownDatapoints}; no per-state database read.
   */
  private readonly storedStates = this.perDevice.stateMap<Record<string, string>>();
  /**
   * The numeric bounds every existing datapoint carried when this run started, then the ones
   * last written by this run — judged the same way {@link storedStates} is, from the one
   * start-up read, never a database read per state.
   *
   * A bound the new definition DROPS has to be cleared explicitly: `extendObject` merges, so an
   * old `min`/`max` outlives the definition that put it there forever. Measured on
   * `tuner.frequency`, whose FM-only envelope had to go once a DAB receiver reported 180064 kHz
   * into it — without a clearing write exactly the installations with the problem would keep it.
   */
  private readonly storedBounds = this.perDevice.stateMap<BoundFields>();
  /** Devices that reported connected at least once in this run. */
  private readonly readyDevices = this.perDevice.set();
  private createdDatapoints = 0;
  private removedDatapoints = 0;
  /** Debounce for the balance line, so one config change produces ONE line, not one per device. */
  private balanceTimer: ioBroker.Timeout | undefined;
  /** Set when the start-up snapshot failed — a balance without it would be wrong, so none is written. */
  private balanceDisabled = false;
  /**
   * Latched after the first failed database write, so an outage warns once and the
   * repeats stay at debug until a write goes through again (nut2 `failedUps` pattern).
   */
  private stateWritesFailing = false;
  /** Per device, its capability profile (probe memory, YNCA snapshot, learned tree) — see loadDeviceProfile. */
  private readonly profiles = this.perDevice.map<DeviceProfileStore>();
  /** Per device, whether its MusicCast events arrive — read by the diagnostics report. */
  private readonly pushLiveness = this.perDevice.map<PushLiveness>();
  /** Per device, the native patch inside its coalescing window (see persistDeviceNative). */
  private readonly pendingDevicePatches = this.perDevice.map<PendingDevicePatch>();
  /** The installation's system language (`system.config`), read at start — the MusicCast menus' language. */
  private systemLanguage: string | undefined;
  /** The adapter's last log lines at every level — what a diagnostics report shows of the past. */
  private readonly logRing = new LogRing();
  /** When this run started — the report says how long the instance has been up. */
  private readonly startedAt = Date.now();
  /** Answers the admin's diagnostics card (list the devices, read one and hand back its report). */
  private readonly diagnostics = new ReportJobs(new YamahaReportSource(this.diagnosticsHost()));
  /** Per device, the last write to its device object — the next one waits for it (see writeDeviceObject). */
  private readonly deviceObjectWrites = this.perDevice.map<Promise<unknown>>();
  /**
   * The profile file as read once per run — every device's capability profile by device id; null when the run stores
   * no profile, undefined until the first reader (see readProfiles).
   */
  private profileFile?: Record<string, unknown> | null;
  /** The devices whose id is final under the 3.0.0 rule (`native.idScheme`) — see checkIdDecision. */
  private readonly idDecided = this.perDevice.set();
  /** The devices whose id was already judged in this run — once per process is enough. */
  private readonly idChecked = this.perDevice.set();
  /** The steps of this run that give a device its id, one after the other — see inIdOrder. */
  private idDecisions: Promise<unknown> = Promise.resolve();
  /**
   * The adapter's own object tree, read once at start (fleet master `known-objects.ts`): every object write
   * goes through it and reaches the database only when it changes something.
   */
  private readonly known = new KnownObjects(objectStore(this, () => this.startListing));
  /**
   * The ids of every move this start could not complete — the old one, the target, a place in between. The next start puts
   * the device together again: until then no device is made, moved or deleted under one of them.
   */
  private readonly openMoves = this.perDevice.set();
  /** Of {@link openMoves}, the ids no device runs under: all but the old id of a device that still lives there. */
  private readonly restingIds = this.perDevice.set();
  /** The start-up listing while the object store loads from it (see {@link known}). */
  private startListing: AdapterObjects | undefined;
  /** Whether {@link known} holds the start-up read of the tree — then a device object is read from there, never again. */
  private knownLoaded = false;
  /**
   * The devices whose device object could not be read at their setup: their stored profile is not written over with an
   * empty one, and their tree is not settled from a read-in that only started because nothing was read (review
   * 2026-10-05, A9).
   */
  private readonly unreadDevices = this.perDevice.set();
  /** What the states database holds — see writeStateNow (audit 2026-09-29, E3). */
  private readonly stateMirror = new StateMirror();
  /** The datapoints whose value waits for their new form while a read-in is open (see {@link formDiffers}). */
  private readonly formWaiting = this.perDevice.stateSet();
  /** Of {@link formWaiting}, the ids whose held-back value was logged — once each. */
  private readonly formWaitingLogged = this.perDevice.stateSet();
  /** See {@link instanceReadOnlyStates}. */
  private manifestReadOnly: ReadonlySet<string> | undefined;
  /** See {@link stores}. */
  private storeOwner: DeviceStores | undefined;
  /** The SSDP M-SEARCH and the description fetch; what is in flight is registered here, for the unload to end. */
  private readonly network = new NetworkSearch({
    networkInterface: () => sourceAddress(),
    setTimeout: (callback, ms) => this.setTimeout(callback, ms),
    log: { info: message => this.log.info(message) },
    warnOnce: (key, message) => this.warnSearchOnce(key, message),
    stopping: () => this.unloading,
    searches: this.searchesInFlight,
    fetches: this.fetchesInFlight,
  });

  /**
   * The ONE owner of the three lists (the found devices in their device objects, the deleted and the 2.x-deleted ones in
   * the instance data directory) — for this adapter and its device manager alike; every read and change goes through its
   * one chain (review 2026-10-05, A2/A28/A31). Made at first use: the data directory and the log are the adapter's from
   * onReady on.
   *
   * @returns the store owner
   */
  public get stores(): DeviceStores {
    this.storeOwner ??= deviceStoresOf(this, {
      read: async () => (await this.readDeviceLists()).found,
      put: record => this.putFound(record),
      drop: id => this.dropFromList(id, "found"),
    });
    return this.storeOwner;
  }

  /**
   * @param options adapter options passed through by js-controller
   */
  public constructor(options: Partial<utils.AdapterOptions> = {}) {
    super({
      ...options,
      name: "yamaha",
    });

    this.on("ready", this.onReady.bind(this));
    this.on("stateChange", this.onStateChange.bind(this));
    this.on("unload", this.onUnload.bind(this));
  }

  /**
   * The admin's own messages (the device manager's `dm:*` go to dm-utils): `diagnostics` lists the
   * devices and builds one device's report for the download.
   *
   * @param obj the message
   */
  private async onMessage(obj: ioBroker.Message): Promise<void> {
    // dm-utils answers its own `dm:*` messages.
    if (typeof obj?.command !== "string" || obj.command.startsWith("dm:")) {
      return;
    }
    let answer: Record<string, unknown>;
    if (obj.command !== "diagnostics") {
      // An unknown message is answered too — the sender would otherwise wait for its timeout (fleet suite D10).
      this.log.debug(`unknown message ${obj.command}`);
      answer = { error: `unknown command ${obj.command}` };
    } else {
      try {
        answer = (await this.diagnostics.handle(obj.message)) as Record<string, unknown>;
      } catch (e) {
        this.log.warn(`diagnostics message failed: ${errText(e)}`);
        // Answered in every case: the Expert tab waits for this reply, and a report that failed must say so
        // instead of leaving the card spinning (review 2026-10-05, B2).
        answer = { error: errText(e) };
      }
    }
    if (obj.callback) {
      try {
        this.sendTo(obj.from, obj.command, answer, obj.callback);
      } catch (e) {
        this.log.debug(`diagnostics reply not delivered: ${errText(e)}`);
      }
    }
  }

  /**
   * What the diagnostics handler reads of this adapter — live, so a report shows the state of the moment.
   *
   * @returns the host surface
   */
  private diagnosticsHost(): DiagnosticsHost {
    const adapter = this;
    return {
      get namespace() {
        return adapter.namespace;
      },
      get version() {
        return adapter.version ?? "unknown";
      },
      get hostName() {
        return adapter.host ?? "";
      },
      get systemLanguage() {
        return adapter.systemLanguage;
      },
      get config() {
        return adapter.diagnosticsConfig();
      },
      startedAt: this.startedAt,
      logRing: this.logRing,
      pushPort: () => ({
        listening: this.pushReceiver?.isListening() ?? false,
        blocked: this.pushReceiver?.isBlocked() ?? false,
      }),
      devices: () => this.diagnosticsDevices(),
      getForeignObjectAsync: id => this.getForeignObjectAsync(id),
      getForeignStateAsync: id => this.getForeignStateAsync(id),
      getForeignStatesAsync: pattern => this.getForeignStatesAsync(pattern),
      getObjectViewAsync: (design, search, params) => this.getObjectViewAsync(design, search, params),
      getProfile: deviceId => Promise.resolve(profileText(this.readProfiles(), deviceId)),
      // Read when a report is made: the handler is built in the constructor, before js-controller gives the adapter its
      // log — a copy taken there was undefined, and every export failed at its first line (server test 2026-10-06).
      get log() {
        return adapter.log;
      },
    };
  }

  /**
   * The instance settings a report shows: the switches that change behaviour, never an address (the
   * devices entered by hand only by their number).
   *
   * @returns the settings
   */
  private diagnosticsConfig(): Record<string, unknown> {
    const config = this.config;
    return {
      discovery: config.discovery,
      bindSet: chosenAddress(config.bind) !== undefined,
      xmlPollInterval: config.xmlPollInterval,
      enteredDevices: this.enteredRows.length,
      groups: Object.fromEntries(Object.entries(config).filter(([key]) => key.startsWith("group_"))),
    };
  }

  /**
   * The devices this instance runs, as the diagnostics handler needs them.
   *
   * @returns one entry per running device
   */
  private diagnosticsDevices(): DiagnosticsDeviceState[] {
    return [...this.deviceRecords.values()].map(record => {
      const profile = this.profiles.get(record.id);
      return {
        id: record.id,
        ip: record.ip,
        source: record.source,
        model: profile?.model() ?? record.model,
        label: this.deviceLabels.get(record.id)?.name,
        identity: profile?.identity() ?? record.identity,
        connected: this.deviceConnected.get(record.id) === true,
        volumeAsPercent: this.volumePercent.get(record.id),
        pushEvents: this.pushLiveness.get(record.id)?.state,
        capture: () => this.supervisorById.get(record.id)?.capture() ?? Promise.resolve(undefined),
        trail: () => this.recorders.get(record.id)?.snapshot(),
      };
    });
  }

  /** Migrate settings and ids, clean up, subscribe to state changes, then start a supervisor for each device. */
  private async onReady(): Promise<void> {
    try {
      // First: js-controller delivers messages before onReady has finished, and the device manager listens for them
      // from its constructor on — it is built only once I18n stands (fleet check i18n-before-messages). The names
      // still come from the own tName (lib/i18n.ts); this only makes adapter-core's I18n usable for any caller.
      await utils.I18n.init(join(__dirname, "..", "admin"), this);
      // From here a stop waits for this start; one that came during the translations ends it now.
      this.startRun = new Promise<void>(resolve => (this.startSettled = resolve));
      if (this.unloading) {
        return;
      }
      // From here on the diagnostics report's log ring hears every line, debug included — as early as the fleet check
      // i18n-before-messages allows (I18n.init stays the first statement; plan „Diagnosebericht“, Y6).
      this.logRing.hook(this.log);
      // A call that waits for its place in a receiver's HTTP windows wakes on this instance's timers (round 171).
      this.releaseHostHold = HOST_HOLD.attach({
        schedule: (cb, ms) => (this.unloading ? undefined : this.setTimeout(cb, ms)),
        cancel: handle => this.clearTimeout(handle as ioBroker.Timeout | undefined),
      });
      // What the process before this one sent counts into the windows, before the first call (limit-memory.ts).
      loadLimitMemory(utils.getAbsoluteInstanceDataDir(this));
      // The device cards — dm-utils registers itself for the admin's messages in its constructor, nothing reads it here.
      new YamahaDeviceManagement(this);
      // The admin's diagnostics card gets its answers.
      this.on("message", obj => void this.onMessage(obj));
      this.log.info('starting — a "ready" message will follow for each device');
      // A search mode no setting offers ends the start before anything is written, moved or searched.
      discoveryModeOf(this.config.discovery);
      // The address picked in the settings is the only one this start listens, sends and connects on (round 87); one this
      // host does not carry falls back to every address, said once. On the first start after the move from
      // `networkInterface` the choice still sits under the old key — that start ends at the settings write below, before
      // anything opens a socket.
      const { missing } = decideSourceAddress(this.config.bind);
      if (missing !== undefined) {
        this.log.warn(`network address ${missing} is not on this host — using every address`);
      }
      // The bulk read before the first write: the start marker below is compared in memory, never read
      // back one by one (round 77 resource check); the seed after the migrations refreshes it.
      await this.seedStateMirror();
      await this.writeStateNow("info.connection", false);
      // Every change to the instance object restarts the instance (js-controller 7.2.2, objects `change`
      // handler: stopInstance, start again after stopTimeout + 2.5 s) — whatever runs after such a write
      // in the same start is cut off. So everything this start has to change in its own settings goes
      // into ONE write, and that write ends the start (audit 2026-09-29, A23/A36): the folded zones toggle (in memory
      // here), the device list once it stands in the device objects, and the settings earlier releases declared.
      const zonesOn = this.foldGroupZones();
      // The installation's language, for the MusicCast menus (C48) — read once; a failed read keeps English.
      try {
        const systemConfig = await this.getForeignObjectAsync("system.config");
        const language = (systemConfig?.common as { language?: unknown } | undefined)?.language;
        this.systemLanguage = typeof language === "string" ? language : undefined;
      } catch {
        this.systemLanguage = undefined;
      }
      // Before anything reads a device id: the device list moves out of the settings into the device objects (once,
      // since 3.5.0), then the ids move — every device object carries its place in the list along —, and the cleanup
      // below never sees an old one.
      const listMoved = await this.takeOverDeviceLists();
      // Stopped while this start still runs (compact mode: the host process lives on): every section below that
      // opens something — sockets, subscriptions, devices, timers — is skipped, or it would stay bound in the host
      // with nothing left to close it (review 2026-10-05, A12). Checked after every wait.
      if (this.unloading) {
        return;
      }
      const { listing: unmoved } = await this.migrateDeviceIds();
      if (this.unloading) {
        return;
      }
      const entered = await this.readEnteredDevices();
      if (await this.migrateInstanceSettings(listMoved, zonesOn)) {
        return; // the host restarts the instance with the migrated settings
      }
      // The running set is the UNION of the devices entered by hand and the found ones, and whether
      // the network search runs at all is its own setting. Until 2.9.0 the device table WAS the switch
      // — filled meant manual, empty meant auto — so the two could never be combined, and
      // turning a single discovered device into a manual one dropped every other one from the
      // run (their trees went with them). XML/pre-2010 devices never answer SSDP, so they are
      // always added by hand; that is exactly the case the mixed mode exists for.
      const configured = entered ?? [];
      // The 2.8.0 instance-wide percent switch: read from the instance OBJECT, not from
      // `this.config`. The key is out of the config schema now, so `this.config` is no longer a
      // source to build on — the object still carries what the user chose.
      const instance = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
      this.legacyVolumePercent =
        (instance?.native as { volumeAsPercent?: unknown } | undefined)?.volumeAsPercent === true;
      // One read of the stores for the whole start: the found devices the user did not delete, and whether they could
      // be read at all (review 2026-10-05, A2/A31).
      const remembered = await this.loadRemembered();
      if (this.unloading) {
        return;
      }
      this.discovering = this.searchesTheNetwork(configured);
      const start = this.discovering
        ? await this.autoDiscover(configured.length, remembered.records)
        : { devices: [], searched: false };
      const devices = unionDevices(configured, start.devices);
      if (this.unloading) {
        // Stopped during the initial network search: it resolves on its own clock, and
        // everything below — push socket, subscriptions, device sockets and timers —
        // would come up on an instance that is already gone, with nothing left to close it.
        return;
      }
      // The start-up search (blocking first setup, or the background one below) is the first
      // search of this run — an offline device must not fire another one right behind it.
      this.lastRediscovery = Date.now();
      for (const device of devices) {
        this.knownDeviceIps.add(device.ip);
      }
      // Found devices while the search is off. They do not run
      // this time, but the user never deleted them — so their trees stay and they are stamped
      // offline instead. Until 2.9.1 the first hand-entered receiver silently took every found
      // one's object tree with it, recordings and VIS bindings included.
      const runningIds = new Set(devices.map(device => device.id));
      const idle = this.discovering ? [] : remembered.records.filter(device => !runningIds.has(device.id));
      // Every found device keeps its tree, whether it runs this time or not — and when the device list cannot be read,
      // or did not move into the device objects whole, no remembered tree is judged at all: an unreadable list is no
      // proof that a device is gone, and a found device whose address a typed one took over is not gone either (it is
      // found, not in the running set). A device the user deleted is not remembered, even when a failed write left its
      // entry behind (review 2026-10-05, A31).
      const keep =
        listMoved && entered !== undefined && remembered.readable
          ? new Set(remembered.records.map(device => device.id))
          : undefined;
      // Before the cleanup and before any device connects — see knownDatapoints. The listing
      // is read once and handed on: the cleanup runs on the very same tree.
      const listing = await this.snapshotExistingDatapoints(unmoved);
      await this.seedStateMirror();
      await this.cleanupStaleObjects(runningIds, keep, listing);
      await this.ensureInstanceInfoObjects();
      await this.markIdleDevicesOffline(idle);
      if (this.unloading) {
        return;
      }
      await this.subscribeToStates();
      if (this.unloading) {
        return;
      }
      // Created and handed to the field in one step: from here on onUnload closes it.
      const pushReceiver = new YxcPushReceiver({
        log: this.log,
        schedule: (cb, ms) => this.setTimeout(cb, ms),
        cancel: handle => this.clearTimeout(handle),
        // js-controller 8 lists the UDP push port per host and warns when another instance uses it too.
        onListening: (port, bind) => void registerUsedResource(this, "udpPort", bind ? { port, bind } : { port }),
      });
      this.pushReceiver = pushReceiver;
      pushReceiver.start();
      if (configured.length > 0) {
        // Routine, so debug: what the adapter is ABOUT to try is not an event — a device that
        // answers says so with its own "ready" line, one that is off says nothing (krobi
        // 2026-09-22: a "setting up" line for a receiver without power asserts what is not).
        this.log.debug(`connecting ${configured.length} configured device(s)`);
      }
      for (const device of devices) {
        // Per device, so one failure does not cost the rest of the run: startDevice writes
        // header objects and the disconnected stamp, and a states/objects hiccup on device
        // two used to abort onReady — devices three and four never came up, the overview was
        // never written and the background search never ran (audit 2026-09-06).
        try {
          await this.startDevice(device, pushReceiver);
        } catch (e) {
          this.log.error(`${device.id}: could not be set up (${errText(e)}) — the other devices continue`);
        }
      }
      // After the entered devices, like the search: an announcement is read against the RUNNING set —
      // heard before, a moved device was taken for a stranger (audit 2026-09-24, A8).
      if (this.discovering && !this.unloading) {
        await this.startSsdpListener();
      }
      if (this.unloading) {
        return;
      }
      this.writeDeviceOverview();
      // Auto mode with remembered devices: they started WITHOUT waiting for the network
      // search — it runs behind them, adds newcomers and moves a device that changed address.
      // Not right behind the first-setup search: that one just looked (review 2026-10-05, A57).
      if (this.discovering && devices.length > 0 && !start.searched) {
        void this.discoverAdditionalDevices(pushReceiver);
      }
      this.scheduleIdleSearch();
      // The device manager changed the list while this start was still on its way (see listChangedEarly).
      if (this.listChangedEarly) {
        this.listChangedEarly = false;
        void this.deviceListChanged();
      }
    } catch (e) {
      await failStart(this, e, { stopping: this.unloading, cleanup: () => this.shutdown() });
    } finally {
      this.startSettled();
    }
  }

  /**
   * Bring one device under supervision: header objects, disconnected stamp, the
   * per-device caches, and the supervisor that keeps it connected. Factored out of
   * onReady so the background discovery can start a late-found device the same way.
   *
   * @param device the device record
   * @param pushReceiver the shared YXC push receiver
   */
  private async startDevice(device: DeviceRecord, pushReceiver: YxcPushReceiver): Promise<void> {
    // Deleted (or the adapter stopping) before the start loop reached it: its header would be written again and the
    // record counted — a delete undone by its own start (Y-13, review 2026-10-05, A29).
    if (this.unloading || this.removed.has(device.id)) {
      return;
    }
    // One supervisor per device: a second start for a running id would put two of them on the
    // same tree and the same YNCA socket (audit 2026-09-24, A2).
    if (this.supervisorById.has(device.id) || this.starting.has(device.id)) {
      this.log.debug(`${device.id}: already running — not started a second time`);
      return;
    }
    const setup = this.setUpDevice(device, pushReceiver);
    this.starting.set(device.id, setup);
    try {
      await setup;
    } finally {
      this.starting.delete(device.id);
    }
  }

  /**
   * The body of {@link startDevice}.
   *
   * @param device the device record
   * @param pushReceiver the shared YXC push receiver
   */
  private async setUpDevice(device: DeviceRecord, pushReceiver: YxcPushReceiver): Promise<void> {
    // Both callers check `unloading` after their network search resolves (onReady and
    // discoverAdditionalDevices) — a device handed over after onUnload never gets here.
    this.deviceConnected.set(device.id, false);
    // What the search learned about the device is LEARNED onto the record, so the device object gets it
    // (persistDeviceNative needs the record) — copied in with the rest, the learning found nothing new and
    // never stored it: a deleted found device was then excluded by its address only, and the next device
    // DHCP gave that address stayed out for good (review 2026-10-05, A11). The header read below merges
    // what the object already carried from earlier runs.
    const { identity: found, ...record } = device;
    this.deviceRecords.set(device.id, record);
    this.learnIdentity(device.id, found);
    this.knownDeviceIps.add(device.ip);
    if (!isIPv4(device.ip)) {
      const resolved = await resolveIPv4(device.ip);
      if (resolved) {
        this.resolvedHosts.set(device.id, resolved);
        this.knownDeviceIps.add(resolved);
      } else {
        this.log.debug(`${device.id}: ${device.ip} does not resolve to an IPv4 address right now`);
      }
    }
    // ONE read of the device object for the header and the profile (it was read twice per start, review 2026-10-05, E).
    const stored = await this.storedDevice(device.id);
    await this.ensureDeviceHeader(device.id, device.ip, stored);
    // Stamp it disconnected BEFORE the first attempt: ioBroker keeps a state's last value
    // forever, so a crash or a power cut would otherwise leave the device green until it
    // reports again — and a device that never answers would stay green for good.
    await this.writeStateNow(`${device.id}.info.connection`, false);
    // The three protocol flags follow the same rule: left at their last value, a crash
    // would show "YNCA connected" on the card next to a red connection dot — for good, if
    // the device never answers again.
    this.setTransports(device.id, []);
    // Held here, not in the controllers: those are rebuilt on every connection attempt;
    // persisted in the profile file (one capability profile per device), so a restart starts from the
    // remembered answers.
    const profile = await this.loadDeviceProfile(device.id, stored);
    if (this.unloading || this.removed.has(device.id)) {
      return; // deleted, or the adapter stopped, while the header was written
    }
    const subunitCache = profile.subunitCache;
    const probeMemory = profile.probeMemory;
    // Whether this device's MusicCast events arrive — a verdict of the device, not of one connection
    // (audit 2026-09-24, C1).
    const pushLiveness = new PushLiveness();
    this.pushLiveness.set(device.id, pushLiveness);
    // The device's diagnostics trail — in memory only, kept across reconnects (a new handle each time) and restarts of
    // its supervisor, gone with the device and with the adapter (plan „Diagnosebericht“, D1).
    const recorder = this.recorders.get(device.id) ?? new TrafficRecorder();
    this.recorders.set(device.id, recorder);
    // Narrowing (attempt-device.ts: only the transports the description advertises) applies
    // INSIDE a streak of failed attempts. The first attempt after a success — the start, and the
    // first reconnect after a drop — always tries all three: a firmware update that brings
    // MusicCast reboots the receiver, drops the connection, and is seen right there. Without
    // this a narrowed set could never widen again, silently.
    let failedInARow = 0;
    const supervisor = new DeviceSupervisor({
      deviceId: device.id,
      attempt: async signal => {
        const handle = await this.attemptDevice(
          { ...device, services: failedInARow > 0 ? device.services : undefined },
          pushReceiver,
          this.knownDeviceIps,
          subunitCache,
          probeMemory,
          pushLiveness,
          signal,
        ).catch((e: unknown) => {
          recorder.connection("attemptFailed", { error: errText(e), failedInARow: failedInARow + 1 });
          throw e;
        });
        failedInARow = handle ? 0 : failedInARow + 1;
        if (!handle) {
          recorder.connection("noConnection", { failedInARow });
        }
        return handle;
      },
      schedule: (cb, ms) => this.setTimeout(cb, ms),
      cancel: handle => this.clearTimeout(handle as ioBroker.Timeout | undefined),
      onConnectionChange: connected => this.reportConnection(device.id, connected),
      backoff: new ReconnectStrategy(RECONNECT_BASE_MS, RECONNECT_MAX_MS),
      log: this.log,
      recorder,
    });
    this.supervisorById.set(device.id, supervisor);
    supervisor.start();
  }

  /**
   * The background half of auto-discovery: search the network, bring devices online that are
   * not supervised yet, and move a device that answers at a NEW address. The remembered devices
   * did not wait for this — the search window (seconds) used to gate every restart although the
   * devices were already known.
   *
   * The address half matters because the object id — and with it the whole tree, its history and
   * every visualisation binding — is fixed to the device, not to where it sits. A receiver that
   * moved by DHCP is the same device at a new address, so its supervisor is rebuilt there instead
   * of retrying an address nobody answers at any more.
   *
   * @param pushReceiver the shared YXC push receiver
   */
  private async discoverAdditionalDevices(pushReceiver: YxcPushReceiver): Promise<void> {
    try {
      const found = await this.searchNetwork();
      if (this.unloading) {
        return; // the search outlived the adapter — nothing may start now
      }
      const touched = await this.serializedMerge(async () => {
        const merged = await this.absorbFinds(found);
        return this.unloading ? new Set<string>() : this.reconcileDiscovered(merged, pushReceiver);
      });
      // "Off, not moved": an offline device the whole network did not answer for keeps its
      // objects and its address — the supervisor retries there. A debug line, once per outage:
      // being off is a state the datapoints show, not an event for the log.
      for (const [deviceId, connected] of this.deviceConnected) {
        const record = this.deviceRecords.get(deviceId);
        if (connected || !record || record.source === "manual" || touched.has(deviceId)) {
          continue;
        }
        if (!this.reportedMissing.has(deviceId)) {
          this.reportedMissing.add(deviceId);
          // debug, not info: an offline device is a state (`info.connection`), not an event.
          this.log.debug(`${deviceId}: not found on the network — keeping its objects and retrying at ${record.ip}`);
        }
      }
      this.searchOnce.recovered("search.background", "the background discovery works");
    } catch (e) {
      this.searchOnce.report("search.background", `background discovery failed: ${errText(e)}`);
    }
    this.scheduleIdleSearch();
  }

  /**
   * Bring the running set in line with what a search (or a NOTIFY probe) established: start a
   * device that is not supervised yet, move one that answers at a NEW address — and for the 0.5.4
   * receiver, write the new address into its device object.
   *
   * @param merged the records the search established (`absorbFinds`)
   * @param pushReceiver the shared YXC push receiver
   * @returns the ids this round started or moved
   */
  private async reconcileDiscovered(
    merged: readonly DeviceRecord[],
    pushReceiver: YxcPushReceiver,
  ): Promise<Set<string>> {
    const touched = new Set<string>();
    for (const device of merged) {
      if (this.removed.has(device.id)) {
        continue; // deleted while this search was running — see `removed`
      }
      const running = this.deviceRecords.get(device.id);
      try {
        if (!running) {
          this.log.info(`discovery found ${device.id} — setting up`);
          await this.startDevice(device, pushReceiver);
          touched.add(device.id);
        } else if (running.ip !== device.ip) {
          this.log.info(`${device.id}: address changed from ${running.ip} to ${device.ip} — reconnecting it there`);
          this.knownDeviceIps.delete(running.ip);
          // Wait for the old address's attempt in flight, as the delete does: a second
          // supervisor started next to a still-connecting one would have both writing info.*
          // and coordinating the tree for the same id.
          const old = this.supervisorById.get(device.id);
          this.stopDevice(device.id);
          await this.awaitSettled(old);
          // The wait is long enough for a delete or the unload to arrive (audit 2026-09-24, A2/A9).
          if (this.removed.has(device.id) || this.unloading) {
            continue;
          }
          await this.startDevice(device, pushReceiver);
          touched.add(device.id);
          if (device.source === "migrated") {
            await this.updateEnteredAddress(device.id, device.ip);
          }
        }
      } catch (e) {
        // Same rule as the start-up loop: one device must not end the round for the others.
        this.log.error(`${device.id}: could not be set up (${errText(e)}) — the other devices continue`);
      }
    }
    if (touched.size > 0) {
      this.writeDeviceOverview();
    }
    return touched;
  }

  /**
   * Write the 0.5.4 receiver's new address into its device object. The entry's NAME stays (it is the
   * old address, and it marks the device that follows its receiver — see `parseDevices`); only `ip` moves.
   *
   * @param deviceId the device's id
   * @param ip the address the search proved
   */
  private async updateEnteredAddress(deviceId: string, ip: string): Promise<void> {
    const row = this.enteredRows.find(entry => entry.id === deviceId);
    // A delete in the meantime took the object — this write would make a bare one.
    if (!row || this.removed.has(deviceId) || this.unloading) {
      return;
    }
    row.ip = ip;
    await this.writeDeviceObject(deviceId, { native: { entered: { name: row.name ?? deviceId, ip } } });
  }

  /**
   * Start the passive listener on the interfaces the active search leaves from. A bind failure
   * (port 1900 held by a service without `reuseAddr`) is said once; the adapter then finds an
   * address change through its periodic search only, as it did before.
   */
  private async startSsdpListener(): Promise<void> {
    const listener = new SsdpListener({
      interfaces: searchInterfaces(sourceAddress()),
      log: this.log,
      onAlive: (notify, address) => this.onSsdpAlive(notify, address),
    });
    try {
      await listener.start();
      if (this.unloading) {
        // The unload ran while the socket was binding and found no listener to close (review 2026-10-05, A12).
        listener.close();
        return;
      }
      this.ssdpListener = listener;
    } catch (e) {
      listener.close();
      this.log.warn(
        `SSDP listener unavailable (${errText(e)}) — address changes are found by the periodic search only`,
      );
    }
  }

  /**
   * A device announced itself. Three cases, cheapest first: the address is a running device's
   * (its periodic alive — nothing to do), the address was probed within the minute (leave it),
   * else fetch its description and absorb it exactly as a search result — a known device at a
   * new address is moved, a newcomer is started, a stranger is dropped.
   *
   * @param notify what the device said
   * @param address where it said it from
   */
  private onSsdpAlive(notify: SsdpNotify, address: string): void {
    if (this.unloading || !notify.location || this.knownDeviceIps.has(address)) {
      return;
    }
    const now = Date.now();
    const last = this.notifyProbed.get(address);
    if (last !== undefined && now - last < NOTIFY_PROBE_THROTTLE_MS) {
      return;
    }
    this.notifyProbed.set(address, now);
    this.absorbNotify(notify.location, address).catch((e: unknown) =>
      this.log.debug(`SSDP alive from ${address}: not absorbed (${errText(e)})`),
    );
  }

  /**
   * Fetch the announcing device's description and run it through the one merge path.
   *
   * @param location the description URL it announced
   * @param address its address
   */
  private async absorbNotify(location: string, address: string): Promise<void> {
    const found = await probeDescription(
      {
        fetch: url => this.network.fetch(url),
        log: this.log,
      },
      location,
      address,
    );
    if (found === undefined) {
      // Ask again after seconds, not after the full throttle — see NOTIFY_RETRY_MS. Only for a
      // description that could not be READ: a device that is no Yamaha stays on the full throttle
      // (audit 2026-09-24, A7).
      this.notifyProbed.set(address, Date.now() - NOTIFY_PROBE_THROTTLE_MS + NOTIFY_RETRY_MS);
      return;
    }
    if (found === null) {
      return;
    }
    const receiver = this.pushReceiver;
    if (!receiver || this.unloading) {
      return;
    }
    this.log.debug(`SSDP alive from ${address}: ${found.name || found.model || "a Yamaha device"} announced itself`);
    await this.serializedMerge(async () => {
      const merged = await this.absorbFinds([found]);
      if (!this.unloading) {
        await this.reconcileDiscovered(merged, receiver);
      }
    });
  }

  /**
   * Run one merge (absorb + reconcile) behind the one in flight — see `mergeChain`.
   *
   * @param run the merge
   * @returns what the merge returns
   */
  private serializedMerge<T>(run: () => Promise<T>): Promise<T> {
    const next = this.mergeChain.then(run, run);
    this.mergeChain = next.catch(() => undefined);
    return next;
  }

  /**
   * Whether this instance searches the network at all.
   *
   * Three operating modes out of two independent things — this setting and the devices entered by hand:
   * `auto` searches while none is entered (what every installation did before 2.9.0, so an
   * update changes nothing by itself), `always` searches next to the entered ones (mixed mode),
   * `never` runs the entered ones alone. The setting is three-valued on purpose: a checkbox would need
   * a default in `io-package.json`, and either value would be wrong for half the existing
   * installations — `auto` is right for all of them without writing anything.
   *
   * "None" means: no device the user TYPED. The 0.5.4 receiver (`{ name: ip, ip }`, carried over on the
   * upgrade) is not the user's decision to run the entered devices alone — and it follows the
   * device to a new address only through the search, so the search must stay on for it.
   *
   * @param configured the devices entered by hand
   * @returns whether the network search runs
   */
  private searchesTheNetwork(configured: readonly DeviceRecord[]): boolean {
    const mode = discoveryModeOf(this.config.discovery);
    return mode === "always" || (mode === "auto" && configured.every(device => device.source === "migrated"));
  }

  /**
   * The found devices the user did not delete, read once per start, and whether their device objects could be read at
   * all. A record the user deleted that a failed write left in the store is pruned here, whatever the
   * search mode: only the automatic search used to filter it, and with the search off it came back as an idle device
   * that kept its tree (review 2026-10-05, A31). A remembered device that does not run this time (search off) keeps its
   * objects — switching the search off is a configuration change, not a delete; only the card's delete button removes a
   * device.
   *
   * @returns the remembered records, and whether the found devices could be read
   */
  private async loadRemembered(): Promise<{ records: DeviceRecord[]; readable: boolean }> {
    let remembered: { records: DeviceRecord[]; readable: boolean } = { records: [], readable: false };
    await this.stores.update(now => {
      const records = rememberedDevices(now);
      remembered = { records, readable: !now.unreadable.has("discovered") };
      // Nothing pruned is nothing written: the store writes an unchanged list not at all (device-stores.ts writeOne).
      return { discovered: records };
    });
    return remembered;
  }

  /**
   * Stamp the idle devices disconnected and say once why they are idle. ioBroker keeps a
   * state's last value forever, so a kept tree would otherwise still claim "connected,
   * YNCA ✓" while nothing is talking to the device — the same lie the disconnected stamp in
   * {@link startDevice} prevents for a device that does run.
   *
   * Every write is guarded on the object being there: nothing starts these devices, so
   * nothing creates their header either, and a blind write would leave bare orphan states
   * behind for a device whose tree is already gone.
   *
   * @param idle the remembered devices that do not run this time
   */
  private async markIdleDevicesOffline(idle: readonly DeviceRecord[]): Promise<void> {
    if (idle.length === 0) {
      return;
    }
    for (const device of idle) {
      const ids = [
        `${device.id}.info.connection`,
        ...TRANSPORT_IDS.map(protocol => `${device.id}.info.transports.${protocol}`),
      ];
      for (const id of ids) {
        if (await this.getObjectAsync(id)) {
          await this.writeStateNow(id, false);
        }
      }
    }
    const names = idle.map(device => device.id).join(", ");
    // Two levels for two situations. "Never" is what the user asked for, so it is a fact, not
    // a problem. With "Automatic" the SETTING stopped the search the moment the first device
    // was typed in — the user did not choose that, and without this line nothing tells them
    // why half their receivers went quiet.
    if (discoveryModeOf(this.config.discovery) === "never") {
      this.log.info(
        `${idle.length} remembered device(s) stay idle — the network search is off (${names}); their objects are kept, use the delete button on a card to remove one`,
      );
    } else {
      this.log.warn(
        `${idle.length} remembered device(s) are not running: the device list is filled and the network search is set to Automatic (${names}) — their objects are kept; set the search to Always to run them next to the devices you entered`,
      );
    }
  }

  /**
   * Arm a background search because an auto-found device is offline — the only way back to a
   * receiver that moved to another address, since it answers at the remembered one no more.
   * Throttled: a device that is merely switched off must not turn this into a scan loop, and
   * one timer covers however many devices are down.
   *
   * Two gaps: the first search after a device lost a transport comes quickly (a move is the one
   * cause a search heals); every further one while it stays gone waits the long throttle. An
   * armed timer is never shortened — the search it carries covers every device that is down.
   *
   * @param deviceId the device that just went offline (or lost a transport)
   * @param quick whether this is the first sign of an outage
   */
  private scheduleRediscovery(deviceId: string, quick = false): void {
    // Per device, not per instance: a manual device sits at an address the user typed, so there
    // is nothing to search for — it is simply off. A discovered device may have moved, and so
    // may a migrated row (nobody typed its address).
    if (this.deviceRecords.get(deviceId)?.source === "manual") {
      return;
    }
    if (!this.discovering || this.unloading || this.rediscoverTimer !== undefined) {
      return;
    }
    const receiver = this.pushReceiver;
    if (!receiver) {
      return;
    }
    const due = Math.max(
      0,
      (quick ? REDISCOVER_QUICK_INTERVAL_MS : REDISCOVER_MIN_INTERVAL_MS) - (Date.now() - this.lastRediscovery),
    );
    this.armSearch(receiver, due);
  }

  /**
   * Arm THE background search timer — the one timer the rediscovery and the idle search share (its body stood twice,
   * review 2026-10-05, E).
   *
   * @param receiver the shared YXC push receiver
   * @param ms when to search
   */
  private armSearch(receiver: YxcPushReceiver, ms: number): void {
    this.rediscoverTimer = this.setTimeout(() => {
      this.rediscoverTimer = undefined;
      this.lastRediscovery = Date.now();
      if (!this.unloading) {
        void this.discoverAdditionalDevices(receiver);
      }
    }, ms);
  }

  /**
   * The shared written-definitions map of one device (see `writtenObjects`).
   *
   * @param deviceId the id-safe device id
   * @returns the map
   */
  private writtenObjectsOf(deviceId: string): Map<string, string> {
    let map = this.writtenObjects.get(deviceId);
    if (!map) {
      map = new Map<string, string>();
      this.writtenObjects.set(deviceId, map);
    }
    return map;
  }

  /**
   * Forget what was written for the device an object id belongs to — called on every delete, so a
   * deleted object is written again when a transport builds it once more.
   *
   * @param id the object id, with or without the namespace
   */
  private forgetWritten(id: string): void {
    const relative = stripNamespace(id, this.namespace);
    const dot = relative.indexOf(".");
    this.writtenObjects.get(dot < 0 ? relative : relative.slice(0, dot))?.clear();
  }

  /**
   * Stop supervising one device and release its supervisor. The object tree is untouched —
   * a readdress puts the same device straight back on it.
   *
   * @param deviceId the id-safe device id
   */
  private stopDevice(deviceId: string): void {
    const supervisor = this.supervisorById.get(deviceId);
    if (!supervisor) {
      return;
    }
    supervisor.close();
    this.supervisorById.delete(deviceId);
  }

  /**
   * Take an identity a transport, the search or the stored object reported for a running device:
   * merge it into the record (the search matches on it), persist it at the device object
   * (`native.identity`, what the delete action reads), and — for a discovered device — write it
   * into its found entry so the next start's search knows it before any transport answers.
   *
   * @param deviceId the id-safe device id
   * @param identity what was learned, if anything
   */
  private learnIdentity(deviceId: string, identity: DeviceIdentity | undefined): void {
    const record = this.deviceRecords.get(deviceId);
    if (!record || !identity) {
      return;
    }
    const merged = mergeIdentity(record.identity, identity);
    if (!merged || JSON.stringify(merged) === JSON.stringify(record.identity)) {
      return;
    }
    record.identity = merged;
    // Stored REPLACING: merged key by key, a replaced identity kept the old device's MAC (review 2026-10-05, A30).
    this.persistDeviceNative(deviceId, { identity: storedIdentity(merged) });
    if (record.source === "discovered") {
      this.rememberIdentity(deviceId, merged).catch((e: unknown) =>
        this.log.debug(`${deviceId}: could not store the identity (${errText(e)})`),
      );
    }
  }

  /**
   * Carry a learned identity into the found device's entry.
   *
   * @param deviceId the id-safe device id
   * @param identity the identity to store
   */
  private async rememberIdentity(deviceId: string, identity: DeviceIdentity): Promise<void> {
    await this.stores.update(now =>
      now.discovered.some(device => device.id === deviceId)
        ? { discovered: now.discovered.map(device => (device.id === deviceId ? { ...device, identity } : device)) }
        : undefined,
    );
  }

  /**
   * Remove one device for good: stop talking to it and delete its object tree.
   *
   * Driven by the device manager's delete action. Deleting a discovered device used to only
   * empty the remembered list — the supervisor kept the connection, the tree stayed, and the card
   * came back on the next start. Now the delete is what it says; the device manager records it in
   * the exclusion list (`excluded.json`: id, address, identity) so a later search does not put it back.
   *
   * @param deviceId the id-safe device id
   * @returns whether its object tree is gone
   */
  public async removeDevice(deviceId: string): Promise<boolean> {
    const run = this.deleteTreeOf(deviceId);
    this.deletesRunning.add(run);
    try {
      return await run;
    } finally {
      this.deletesRunning.delete(run);
    }
  }

  /**
   * The delete itself (see {@link removeDevice}).
   *
   * @param deviceId the id-safe device id
   * @returns whether its object tree is gone
   */
  private async deleteTreeOf(deviceId: string): Promise<boolean> {
    if (this.openMoves.has(deviceId)) {
      this.log.warn(`${deviceId}: its move to a new id is not complete — restart the instance, then delete it`);
      return false;
    }
    this.removed.add(deviceId);
    // A setup still writing the header would recreate what the delete below removes.
    await this.starting.get(deviceId)?.catch(() => undefined);
    const supervisor = this.supervisorById.get(deviceId);
    this.stopDevice(deviceId);
    // `stopDevice` marks the supervisor closed, but an attempt already past its await keeps
    // building the object tree — deleted underneath it, everything it writes afterwards
    // survives as an orphan. Wait for it; the cap is a safety net, every transport attempt ends
    // by its own timeout well within it.
    await this.awaitSettled(supervisor);
    const record = this.deviceRecords.get(deviceId);
    if (record) {
      this.knownDeviceIps.delete(record.ip);
    }
    const resolved = this.resolvedHosts.get(deviceId);
    if (resolved) {
      this.knownDeviceIps.delete(resolved);
      this.resolvedHosts.delete(deviceId);
    }
    // Everything this device left behind goes with it, in one call over the register. A cache that
    // survives makes the adapter believe it already did the work: re-adding the SAME id found the icon
    // cache intact and the card kept the default silhouette until the next start. A device patch still
    // inside its coalescing window goes too — its timer then flushes nothing, where it would otherwise
    // recreate the deleted device object as a bare orphan.
    this.perDevice.forget(deviceId);
    // Counted like the datapoint balance — state objects only, not the channels and the device
    // node around them — so the one line below says what the delete took (krobi 2026-09-22).
    const before = await this.countDatapoints(deviceId);
    let gone = true;
    try {
      await this.deleteObject(deviceId, true);
      // The user's deletion options may keep the device object above a recording: a device typed by hand is off the list
      // all the same, or the next start would run it again (Y-13). A found one is held back by its exclusion.
      if (this.known.get(deviceId)) {
        await this.dropFromList(deviceId, "entered");
      }
      // A datapoint the user's deletion options keep stays — the removal names it in its own line.
      const removed = Math.max(0, before - (await this.countDatapoints(deviceId)));
      this.log.info(`${deviceId}: device deleted — removed ${removed} datapoint(s)`);
    } catch (e) {
      gone = false;
      this.log.warn(`could not remove the object tree of "${deviceId}" (${errText(e)})`);
    }
    this.writeState("info.connection", [...this.deviceConnected.values()].some(Boolean));
    this.writeDeviceOverview();
    // The last device gone: nothing else would arm a search any more (audit 2026-09-24, A11).
    this.scheduleIdleSearch();
    return gone;
  }

  /**
   * How many datapoints a device has in the object tree right now — for a log line, so a failed read counts none.
   *
   * @param deviceId the id-safe device id
   * @returns the number of its state objects
   */
  private async countDatapoints(deviceId: string): Promise<number> {
    try {
      const prefix = `${this.namespace}.${deviceId}.`;
      const listing = await this.getAdapterObjectsAsync();
      return Object.entries(listing).filter(([id, obj]) => id.startsWith(prefix) && obj?.type === "state").length;
    } catch (e) {
      this.log.debug(`${deviceId}: could not count its datapoints (${errText(e)})`);
      return 0;
    }
  }

  /**
   * The device manager admitted deleted devices again: forget the session's deletes for them
   * (`removed` would otherwise keep them out until the restart) and search now — with `always`
   * and every device online no search would run by itself before the next restart.
   *
   * @param lifted the ids the user ticked
   */
  public rediscoverNow(lifted: readonly string[]): void {
    for (const id of lifted) {
      this.removed.delete(id);
    }
    const receiver = this.pushReceiver;
    if (!this.discovering && !this.unloading && lifted.length > 0) {
      // The user admitted a device and nothing will look for it — say so instead of nothing
      // (audit 2026-09-24, A18).
      this.log.info(
        `${lifted.join(", ")}: admitted again — the network search is off; add it by hand or set the search to Always`,
      );
      return;
    }
    if (!this.discovering || !receiver || this.unloading) {
      return;
    }
    // A search the user asked for is an event, not a poll: say what it looks for, and — when
    // that device is not there — that the admission holds and what brings it back.
    this.log.info(`searching the network for ${lifted.join(", ")}`);
    const before = new Set(this.deviceRecords.keys());
    void this.discoverAdditionalDevices(receiver).then(() => {
      // A device deleted under 2.x comes back under its 3.0.0 id, not the one it was deleted by —
      // a device that appeared in this search is the answer, whatever its id.
      const appeared = [...this.deviceRecords.keys()].some(id => !before.has(id));
      for (const id of lifted) {
        if (!this.deviceRecords.has(id) && !appeared) {
          this.log.info(
            `${id}: not on the network right now — admitted again; it is added when it announces itself or the next search sees it`,
          );
        }
      }
    });
  }

  /**
   * While NO device runs, keep searching on the long throttle. Nothing else would: the
   * rediscovery is armed by a device that went offline, and with none running only the NOTIFY
   * listener is left — a device switched on after the start, or admitted again while it was
   * off, would wait for the next restart if its announcement was missed.
   */
  private scheduleIdleSearch(): void {
    if (this.deviceRecords.size > 0 || !this.discovering || this.unloading || this.rediscoverTimer !== undefined) {
      return;
    }
    const receiver = this.pushReceiver;
    if (!receiver) {
      return;
    }
    this.armSearch(receiver, REDISCOVER_MIN_INTERVAL_MS);
  }

  /**
   * Wait for a supervisor's running connection attempt, capped so an unforeseen hang can
   * never block a delete for good.
   *
   * @param supervisor the device's supervisor, if it still had one
   */
  private async awaitSettled(supervisor: DeviceSupervisor | undefined): Promise<void> {
    if (!supervisor) {
      return;
    }
    let cap: ioBroker.Timeout | undefined;
    const capped = new Promise<void>(resolve => {
      cap = this.setTimeout(resolve, REMOVE_SETTLE_CAP_MS);
    });
    try {
      await Promise.race([supervisor.settled(), capped]);
    } catch {
      // The attempt's own failure is reported where it happened; the delete goes on.
    } finally {
      this.clearTimeout(cap);
    }
  }

  /**
   * Subscribe to the adapter's own states — OBSERVED, like every other database call.
   *
   * `subscribeStates` without a callback returns a promise, and its wildcard branch reads the
   * matching objects first: any failure there ends in `maybeCallbackWithError`, which rejects
   * for everything except the plain "database closed" case (js-controller-common-db source).
   * Left unawaited that is an unhandled rejection — and js-controller turns those into an
   * adapter stop, the same trap the nine bare state writes carried.
   *
   * A failure is loud but not fatal: without the subscription the tree still fills from the
   * devices, only user writes stop being applied. Saying so beats a silent half-working
   * instance, and beats losing the whole start over it.
   */
  private async subscribeToStates(): Promise<void> {
    try {
      await this.subscribeStatesAsync("*");
    } catch (e) {
      this.log.error(
        `could not subscribe to state changes (${errText(e)}) — the tree still updates, ` +
          `but writes to datapoints will not reach the device until the instance is restarted`,
      );
    }
  }

  /**
   * Aggregate one device's connection state into the adapter's `info.connection`
   * (true while at least one device is connected).
   *
   * @param deviceId the device reporting
   * @param connected whether that device is currently connected
   */
  private reportConnection(deviceId: string, connected: boolean): void {
    if (connected && !this.readyDevices.has(deviceId)) {
      this.readyDevices.add(deviceId);
      // Arm the balance line even when the connect created nothing new: one line once the tree settled.
      this.scheduleDatapointBalance();
    }
    if (connected) {
      this.failedOnce.delete(deviceId);
      this.reportedMissing.delete(deviceId);
      // On EVERY connect, not only the first: a reconnect over another transport can bring
      // the first serial this device ever reported.
      this.learnIdentity(deviceId, this.profiles.get(deviceId)?.identity());
      void this.checkIdDecision(deviceId);
    } else {
      this.failedOnce.add(deviceId);
    }
    // The first connect (or its failure) ends the hold on the device object's patch.
    this.armDevicePatch(deviceId);
    // A change of state only: a device that is off reports "not connected" after every attempt.
    if (this.deviceConnected.get(deviceId) !== connected) {
      this.recorders.get(deviceId)?.connection(connected ? "connected" : "disconnected");
    }
    this.deviceConnected.set(deviceId, connected);
    this.writeState(`${deviceId}.info.connection`, connected);
    // A drop clears the per-transport flags; a (re)connect sets them again via onTransports.
    if (!connected) {
      this.setTransports(deviceId, []);
      // A discovered device may simply have moved — only a search can find it again.
      this.scheduleRediscovery(deviceId);
    }
    const anyConnected = [...this.deviceConnected.values()].some(Boolean);
    this.writeState("info.connection", anyConnected);
    this.writeDeviceOverview();
  }

  /**
   * The three overview datapoints: how many devices this instance runs, how many are
   * connected right now, and whether that is all of them. Derived from the SAME map that
   * feeds the per-device markers and written in the same round — computed separately they
   * would drift away from what the single devices say.
   *
   * `devicesAllOnline` needs at least one device: zero of zero is not "everything is fine".
   */
  private writeDeviceOverview(): void {
    const total = this.deviceConnected.size;
    const online = [...this.deviceConnected.values()].filter(Boolean).length;
    this.writeState("info.devicesTotal", total);
    this.writeState("info.devicesOnline", online);
    this.writeState("info.devicesAllOnline", total > 0 && online === total);
  }

  /**
   * Reflect the live transport set into a device's `info.transports.*` flags so the
   * device-manager card shows which protocols (YNCA/YXC/XML) are connected right now.
   *
   * @param deviceId the id-safe device id
   * @param names the transports live now (empty on a drop)
   */
  private setTransports(deviceId: string, names: string[]): void {
    const live = new Set(names);
    for (const proto of TRANSPORT_IDS) {
      this.writeState(`${deviceId}.info.transports.${proto}`, live.has(proto));
    }
    // A transport LOST is the first sign the device may have moved — the quick search, now,
    // instead of after the last transport gave up and the long throttle ran out.
    const before = this.liveTransportCount.get(deviceId) ?? 0;
    this.liveTransportCount.set(deviceId, live.size);
    if (live.size < before) {
      this.scheduleRediscovery(deviceId, true);
    }
  }

  /**
   * Write a state with ack — and OBSERVE the promise. js-controller turns an unhandled
   * promise rejection into an adapter stop (`_exceptionHandler` → exit code
   * UNCAUGHT_EXCEPTION, read in the controller source), and `setState` rejects whenever
   * the states database is not reachable for a moment (`ERROR_DB_CLOSED`, or a pending
   * command cancelled by a reconnecting Redis). Nine fire-and-forget writes used to run
   * bare: one hiccup while a device pushed a value would have restarted the whole
   * instance. The failure lands in the log instead — once per outage at warn, then at
   * debug until a write succeeds again; during teardown it is expected and stays silent.
   *
   * Written only on a change: a read-only state is compared against the in-memory mirror (skipped
   * when unchanged); a writable or not yet mirrored state goes through `setStateChangedAsync`, where
   * js-controller compares against the database and writes only when the value or the ack flag differs. That is what keeps a failed reconnect
   * attempt (eight identical markers every minute), a 60-s XML poll, the ~200-value YNCA
   * refresh after a reconnect and the 30-s model keepalive out of the history — and it still
   * confirms a user's write, because that one sits at ack:false and the echo's ack:true IS the
   * difference (audit 2026-09-15). Every datapoint here mirrors a device state; none is a
   * periodic measurement whose fresh timestamp would be the information.
   *
   * @param id the state id (namespace-relative)
   * @param value the value to write
   */
  private writeState(id: string, value: ioBroker.StateValue): void {
    void this.writeStateNow(id, value);
  }

  /**
   * {@link writeState}, awaitable — for the stamps that must stand before the next step (the start's
   * disconnected marker, the unload writes). A read-only state is compared in memory first (see
   * {@link StateMirror}): an unchanged value is not written. A writable state, or one the mirror does
   * not hold, lets the database compare (`setStateChangedAsync`). Never rejects.
   *
   * @param id the state id (namespace-relative)
   * @param value the value to write
   * @returns the write, settled either way
   */
  private writeStateNow(id: string, value: ioBroker.StateValue): Promise<void> {
    if (this.closed) {
      return Promise.resolve();
    }
    // A read-only state only the adapter writes: compared in memory. A writable one keeps the database
    // compare — it is what corrects a lost user command (fleet pattern: displays are written only on a change).
    const readOnly = this.isReadOnlyState(id) || this.instanceReadOnlyStates().has(id);
    const verdict = readOnly ? this.stateMirror.judge(id, value, true) : "unknown";
    if (verdict === "unchanged") {
      return Promise.resolve();
    }
    this.stateMirror.holds(id, value, true);
    // A read-only state the mirror cannot judge (the bulk read has not gone in — a stop during the first moments of a
    // start — or it failed) is written, never read back one by one: the fleet rule of round 62/77, measured by the
    // Werkbank lab 2026-10-07 13:13 (three offline markers read singly by an unload before the bulk read).
    const write =
      verdict === "changed" || readOnly
        ? this.setState(id, { val: value, ack: true })
        : this.setStateChangedAsync(id, { val: value, ack: true });
    return write.then(
      () => {
        this.stateWritesFailing = false;
      },
      (e: unknown) => {
        this.stateMirror.deleted(id);
        this.noteWriteFailure(`state ${id}`, e);
      },
    );
  }

  /**
   * The manifest's own read-only states (`instanceObjects`, `common.write: false` — `info.connection` and the
   * device counts): read-only before the object listing is mirrored, which the start reads only after the
   * migrations.
   *
   * @returns the namespace-relative ids
   */
  private instanceReadOnlyStates(): ReadonlySet<string> {
    if (!this.manifestReadOnly) {
      const declared = (this.ioPack as unknown as { instanceObjects?: unknown } | undefined)?.instanceObjects;
      this.manifestReadOnly = new Set(
        (Array.isArray(declared) ? (declared as ioBroker.Object[]) : [])
          .filter(o => o?.type === "state" && (o.common as { write?: unknown } | undefined)?.write === false)
          .map(o => o._id),
      );
    }
    return this.manifestReadOnly;
  }

  /**
   * Fill the state mirror with ONE bulk read of the own namespace, so a start compares against what the
   * database holds instead of writing blind or reading per state (CLAUDE_PATTERNS, round 62).
   */
  private async seedStateMirror(): Promise<void> {
    try {
      this.stateMirror.seed(await this.getStatesAsync("*"), this.namespace);
    } catch (e) {
      this.log.debug(`could not read the states to compare against (${errText(e)})`);
    }
  }

  /**
   * Write an object — only when it would change: the mirror of the objects database says whether the
   * stored object already carries every field of the patch (audit 2026-09-29, E2).
   *
   * @param id the object id (namespace-relative)
   * @param patch what to merge
   */
  private async writeObject(id: string, patch: ioBroker.PartialObject): Promise<void> {
    if (!this.closed) {
      await this.known.extend(id, patch);
    }
  }

  /**
   * Write an object whole — the only way a key leaves it (a merge keeps what the patch omits).
   *
   * @param id the object id (namespace-relative)
   * @param obj the object
   */
  private async replaceObject(id: string, obj: ioBroker.SettableObject): Promise<void> {
    if (!this.closed) {
      await this.known.replace(`${this.namespace}.${id}`, obj);
    }
  }

  /**
   * Delete an object (and with `below` everything under it), and forget it in both mirrors — a
   * mirror that still held it would take its next creation for an unchanged write.
   *
   * @param id the object id (namespace-relative)
   * @param below true for a recursive delete
   */
  private async deleteObject(id: string, below = false): Promise<void> {
    if (this.closed) {
      return;
    }
    this.stateMirror.deleted(id, below);
    await this.known.remove(id, { recursive: below });
    if (!id.includes(".")) {
      // A device object: what the adapter learned about the device goes with it.
      this.handOnProfile(id);
    }
  }

  /**
   * Persist a device object's `native` part — observed like {@link writeState}.
   *
   * @param deviceId the device object id
   * @param native the native fields to merge into the object
   */
  private persistDeviceNative(deviceId: string, native: Record<string, unknown>): void {
    this.patchDevice(deviceId, { native });
  }

  /**
   * Persist a device's capability profile — the two per-device caches (YNCA subunit probe, probe memory) and the learned
   * tree — into the profile file, coalesced with the device object's patch (see {@link patchDevice}).
   *
   * @param deviceId the device object id
   * @param content the profile
   * @param clearNative the profile keys an earlier version left at the device object — deleted once the file is written
   */
  private persistDeviceProfile(deviceId: string, content: string, clearNative: readonly string[]): void {
    this.patchDevice(deviceId, { profile: { content, clearNative } });
  }

  /**
   * Merge into an existing device object — coalesced per device: patches are held until the device's
   * first connect of this process has ended, then everything within {@link DEVICE_PATCH_WINDOW_MS}
   * goes out as ONE write (latest value per key wins). Writes that must stand at once (the header, the
   * id journal, the percent switch, the card dialogs) go through {@link writeDeviceObject} directly.
   *
   * @param deviceId the device object id
   * @param patch the `common` and `native` fields to merge, and the profile for the profile file
   * @param patch.common the `common` fields
   * @param patch.native the `native` fields
   * @param patch.profile the capability profile (see {@link persistDeviceProfile})
   */
  private patchDevice(
    deviceId: string,
    patch: {
      common?: Record<string, unknown>;
      native?: Record<string, unknown>;
      profile?: PendingDevicePatch["profile"];
    },
  ): void {
    // A device that was removed has no object to patch any more — a late write from its last
    // attempt would recreate the device object as a bare orphan.
    if (!this.deviceRecords.has(deviceId)) {
      return;
    }
    const pending = this.pendingDevicePatches.get(deviceId);
    if (pending) {
      Object.assign(pending.common, patch.common);
      Object.assign(pending.native, patch.native);
      if (patch.profile) {
        // The newest profile wins; the keys to delete add up — a later persist names none.
        const clearNative = [...new Set([...(pending.profile?.clearNative ?? []), ...patch.profile.clearNative])];
        pending.profile = { content: patch.profile.content, clearNative };
      }
      return;
    }
    const entry: PendingDevicePatch = {
      common: { ...patch.common },
      native: { ...patch.native },
      ...(patch.profile ? { profile: patch.profile } : {}),
    };
    this.pendingDevicePatches.set(deviceId, entry);
    // Until the device's first connect of this process has ended (either way), nothing is written: a
    // first connect learns over tens of seconds — a YNCA sweep at the specification's pace — and each
    // partial write was one more write of the device object (inventory run, audit 2026-09-29, E2).
    if (this.readyDevices.has(deviceId) || this.failedOnce.has(deviceId)) {
      this.armDevicePatch(deviceId);
    }
  }

  /**
   * Start a pending device patch's coalescing window (once).
   *
   * @param deviceId the device object id
   */
  private armDevicePatch(deviceId: string): void {
    const entry = this.pendingDevicePatches.get(deviceId);
    if (!entry || entry.timer) {
      return;
    }
    // this.setTimeout refuses during shutdown (returns undefined) — then write at once.
    entry.timer = this.setTimeout(() => this.flushDevicePatch(deviceId), DEVICE_PATCH_WINDOW_MS);
    if (!entry.timer) {
      void this.flushDevicePatch(deviceId);
    }
  }

  /**
   * Merge into a device object — one write after the other per device. `extendObject` reads the
   * object, merges and writes it back; two of them at the same moment each write what they read,
   * and the later one takes the earlier one's fields away. Measured in the inventory run: the id
   * mark (`native.idScheme`) and the display name written in the same instant — the mark was gone
   * on three of eight devices, a different three on each run. Every writer of a running device's object
   * `common`/`native` goes through here — the device manager's dialogs too (audit 2026-09-29, A37); the
   * start-time id move writes directly, before any device runs.
   *
   * @param deviceId the device id
   * @param patch what to merge
   * @returns the write
   */
  public writeDeviceObject(deviceId: string, patch: ioBroker.PartialObject): Promise<void> {
    return this.chainDeviceWrite(deviceId, () => this.writeObject(deviceId, patch));
  }

  /**
   * Write a device object WHOLE, on its write chain — the one way a key leaves an object: `extendObject` merges, so a
   * stored key outlives every patch without it (fleet check object-rewrite: read it, drop the key from the copy, write
   * the copy with `setForeignObject`). The room and function assignments and the values stay.
   *
   * @param deviceId the device id
   * @param rewrite the object to write, made from the stored one
   * @returns the write
   */
  private rewriteDeviceObject(
    deviceId: string,
    rewrite: (stored: ioBroker.Object) => ioBroker.SettableObject,
  ): Promise<void> {
    return this.chainDeviceWrite(deviceId, async () => {
      const stored = this.known.get(deviceId) as ioBroker.Object | undefined;
      if (stored) {
        await this.replaceObject(deviceId, rewrite(stored));
      }
    });
  }

  /**
   * Run one write of a device object behind the one in flight (see {@link writeDeviceObject}).
   *
   * @param deviceId the device id
   * @param write the write
   * @returns the write
   */
  private chainDeviceWrite(deviceId: string, write: () => Promise<void>): Promise<void> {
    const previous = this.deviceObjectWrites.get(deviceId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(write);
    this.deviceObjectWrites.set(
      deviceId,
      next.catch(() => undefined),
    );
    return next;
  }

  /**
   * Write a device's pending patch now (the coalescing window ended, or the adapter is unloading): its profile into
   * the profile file first, then the device object — on the device's write chain. The profile keys an earlier version
   * left at the object go only once the file holds the profile.
   *
   * @param deviceId the id-safe device id
   * @returns the write, for the unload path to wait on
   */
  private flushDevicePatch(deviceId: string): Promise<void> {
    const pending = this.pendingDevicePatches.get(deviceId);
    if (!pending) {
      return Promise.resolve();
    }
    this.pendingDevicePatches.delete(deviceId);
    this.clearTimeout(pending.timer);
    const { common, profile } = pending;
    const native = { ...pending.native };
    let profileFailed = false;
    return this.chainDeviceWrite(deviceId, async () => {
      // A device removed meanwhile gets no profile — the entry would outlive it.
      if (profile && this.deviceRecords.has(deviceId)) {
        try {
          if (this.storeProfile(deviceId, profile.content)) {
            // `null` deletes a native key on extendObject — the same way a stale description is removed.
            for (const key of profile.clearNative) {
              native[key] = null;
            }
          }
        } catch (e) {
          profileFailed = true;
          this.noteWriteFailure("the profile file", e);
        }
      }
      const patch: ioBroker.PartialObject = {
        ...(Object.keys(common).length > 0 ? { common } : {}),
        ...(Object.keys(native).length > 0 ? { native } : {}),
      };
      if (Object.keys(patch).length > 0) {
        await this.writeObject(deviceId, patch);
      }
    }).then(
      () => {
        // Only a flush that went through whole ends an outage — a failed profile file keeps the repeats at debug.
        if (!profileFailed) {
          this.stateWritesFailing = false;
        }
      },
      (e: unknown) => this.noteWriteFailure(`device object ${deviceId}`, e),
    );
  }

  /**
   * Read the profile file — once per run; every later reader gets the same entries. Only a file that is not there reads
   * as "no profile yet". One that cannot be read, holds no JSON or no profile map is never written over in this run —
   * what it holds is kept, and the devices learn in memory only (the rule of the device lists, review 2026-10-05, A2/A9).
   *
   * @returns every device's profile by device id, or undefined when the run stores no profile
   */
  private readProfiles(): Record<string, unknown> | undefined {
    if (this.profileFile === undefined) {
      const { value, error } = readDataFile(utils.getAbsoluteInstanceDataDir(this), PROFILE_FILE);
      if (error === undefined && (value === undefined || isPlainObject(value))) {
        this.profileFile = value ?? {};
      } else {
        this.log.debug(
          `${PROFILE_FILE}: not written — the file could not be read (${error ?? "it holds no profile map"}), and what it holds is kept`,
        );
        this.profileFile = null;
      }
    }
    return this.profileFile ?? undefined;
  }

  /**
   * Write the profile file whole.
   *
   * @param profiles the entries as {@link readProfiles} handed them out
   */
  private writeProfiles(profiles: Record<string, unknown>): void {
    writeDataFile(utils.getAbsoluteInstanceDataDir(this), PROFILE_FILE, profiles);
  }

  /**
   * Put a device's profile into the profile file.
   *
   * @param deviceId the id-safe device id
   * @param content the profile as `serializeCapabilityProfile` wrote it
   * @returns true when the file holds the profile; false when the run stores no profile (see {@link readProfiles})
   */
  private storeProfile(deviceId: string, content: string): boolean {
    const profiles = this.readProfiles();
    if (!profiles) {
      return false;
    }
    profiles[deviceId] = JSON.parse(content) as unknown;
    this.writeProfiles(profiles);
    return true;
  }

  /**
   * Hand a device's profile on in the profile file: to the id it moves to, or — without one — to nobody, the device is
   * gone. A failed write is observed like every other; the entries in memory are already right, so the next write
   * of the file carries the change.
   *
   * @param from the device id the profile belongs to
   * @param to the device id it moves to; undefined drops it
   */
  private handOnProfile(from: string, to?: string): void {
    const profiles = this.readProfiles();
    if (!profiles || profiles[from] === undefined) {
      return;
    }
    if (to === undefined) {
      delete profiles[from];
    } else {
      profiles[to] = profiles[from];
    }
    try {
      this.writeProfiles(profiles);
    } catch (e) {
      this.noteWriteFailure("the profile file", e);
    }
  }

  /**
   * Log a failed database write: warn on the first failure of an outage, debug for the
   * repeats, silence while unloading (the database is going down with us).
   *
   * @param what which write failed, for the log line
   * @param e the rejection reason
   */
  private noteWriteFailure(what: string, e: unknown): void {
    if (this.unloading) {
      return;
    }
    const message = `could not write ${what} (${errText(e)})`;
    if (this.stateWritesFailing) {
      this.log.debug(message);
      return;
    }
    this.stateWritesFailing = true;
    this.log.warn(`${message} — repeats stay at debug until a write succeeds`);
  }

  /**
   * Start-up cleanup of what the USER removed: a device dropped from the table (and the previous adapter's
   * whole tree), and the datapoints of a group the user switched off. Runs before the devices connect; a
   * configured or remembered device's subtree is kept whether or not it has connected yet. What an adapter
   * update renamed or a receiver no longer has is removed by the completion of its read-in
   * ({@link settleDeviceTree}), never here.
   *
   * @param deviceIds the ids of the currently configured devices
   * @param remembered the ids of every found device the user did not delete; undefined when the device list could not be
   *   read, or did not move into the device objects whole — then no device tree is deleted at all
   * @param listing the object tree as the datapoint snapshot just read it; read here when absent
   */
  private async cleanupStaleObjects(
    deviceIds: Set<string>,
    remembered: ReadonlySet<string> | undefined,
    listing?: AdapterObjects,
  ): Promise<void> {
    const allObjects = listing ?? (await this.getAdapterObjectsAsync());
    // What an open move left belongs to a device the next start puts together — no leftover.
    const existing = Object.keys(allObjects).filter(
      full => !this.openMoves.has(stripNamespace(full, this.namespace).split(".")[0]),
    );
    // Only the DELETION widens to the remembered ids. The pass below stays on the running set on
    // purpose: an idle device is not being written to at all this run, so a switched-off group has
    // no business reaching into its tree.
    const stale = remembered ? staleObjects(existing, deviceIds, this.namespace, remembered) : [];
    // Objects whose datapoint group the user switched off — remove them so turning a group from
    // on to off cleans up its whole subtree (a toggle change restarts the instance, so this runs).
    const config = this.config;
    const disabled = existing.filter(full => {
      for (const deviceId of deviceIds) {
        const base = `${this.namespace}.${deviceId}.`;
        if (full.startsWith(base) && !isGroupEnabled(full.slice(base.length), config)) {
          return true;
        }
      }
      return false;
    });
    for (const fullId of [...stale, ...disabled]) {
      this.forgetWritten(fullId);
      try {
        await this.deleteObject(stripNamespace(fullId, this.namespace));
      } catch {
        // already removed together with its parent
      }
    }
    // The reasons stay available for diagnosis; the user sees ONE balance line instead of
    // three counts they have to add up themselves.
    if (stale.length > 0) {
      this.log.debug(`removed ${stale.length} object(s) from a previous configuration`);
    }
    if (disabled.length > 0) {
      this.log.debug(`removed ${disabled.length} object(s) from switched-off datapoint groups`);
    }
    // Channels and device nodes go with them, but only datapoints are counted — that is what
    // the user switched on or off, and what they look for in the object tree.
    this.noteDatapointsRemoved([...stale, ...disabled].filter(fullId => allObjects[fullId]?.type === "state"));
  }

  /**
   * The completion of a device's read-in — after an installation, an adapter update or a firmware update,
   * with the receiver switched on and every transport it has answering: the one moment its tree may shrink
   * (krobi 2026-10-02: "at most when the adapter is updated"). Removes, under this device only:
   * - the datapoints this version renamed (`renamedObjectIds`),
   * - the datapoints no transport built that never carried a value — an earlier version's over-declarations,
   *   a function a firmware update took away. A datapoint that carries a value stays: some are built only when
   *   the device first reports them (an XML source's playback fields, a MusicCast list slot);
   * - the keys (write-only, never a value) no transport built;
   * - then the folders left without a datapoint.
   * The device's header (`info.*`) is the adapter's own, never a transport's.
   *
   * @param deviceId the id-safe device id
   * @param built the canonical ids the transports built at the completion
   */
  private async settleDeviceTree(deviceId: string, built: ReadonlySet<string>): Promise<void> {
    try {
      const base = `${this.namespace}.${deviceId}.`;
      const objects = await this.getAdapterObjectsAsync();
      const states = await this.getStatesAsync(`${deviceId}.*`);
      const renamed = renamedObjectIds(Object.keys(objects), new Set([deviceId]), this.namespace);
      const unbuilt = [
        ...neverWrittenStateIds(objects, states, new Set([deviceId]), this.namespace),
        ...writeOnlyStateIds(objects, new Set([deviceId]), this.namespace),
      ].filter(fullId => {
        const id = fullId.slice(base.length);
        return !built.has(id) && !id.startsWith("info.");
      });
      const gone = [...new Set([...renamed, ...unbuilt])].sort((a, b) => b.length - a.length);
      for (const fullId of gone) {
        this.forgetWritten(fullId);
        try {
          await this.deleteObject(stripNamespace(fullId, this.namespace));
        } catch {
          // already removed together with its parent
        }
      }
      const remaining = Object.fromEntries(Object.entries(objects).filter(([fullId]) => !gone.includes(fullId)));
      const empty = childlessChannelIds(remaining, new Set([deviceId]), this.namespace);
      for (const fullId of empty) {
        this.forgetWritten(fullId);
        try {
          await this.deleteObject(stripNamespace(fullId, this.namespace));
        } catch {
          // already removed together with its parent
        }
      }
      if (gone.length + empty.length > 0) {
        this.log.debug(
          `${deviceId}: read-in complete — removed ${gone.length} datapoint(s) and ${empty.length} empty folder(s) the device no longer has`,
        );
      }
      this.noteDatapointsRemoved(gone.filter(fullId => objects[fullId]?.type === "state"));
    } catch (e) {
      this.log.debug(`${deviceId}: clearing what the device no longer has failed (${errText(e)}) — kept`);
    }
  }

  /**
   * Empty an object's stored `common.states` when it holds a key the new map lacks, so the
   * following merge-write results in exactly the new map (memory
   * `reference_iobroker_objekt_aendern_ohne_loeschen`: never delete an object to change it,
   * write `null` for the key instead). Judged against the start-up snapshot, then against what
   * this run last wrote — never a database read per state.
   *
   * @param id the object id (namespace-relative)
   * @param next the map about to be written
   */
  private async clearStaleStates(id: string, next: Record<string, string>): Promise<void> {
    const stored = this.storedStates.get(id);
    // No list any more: the key goes with the object rewrite of clearStaleBounds, never as `null`.
    if (stored && Object.keys(next).length > 0 && Object.keys(stored).some(key => !(key in next))) {
      await this.writeObject(id, { common: { states: null } });
    }
    this.storedStates.set(id, next);
  }

  /**
   * Clear a bound the new definition no longer declares, so the following merge-write leaves
   * exactly the new bounds behind — the same rule {@link clearStaleStates} applies to a
   * shrinking dropdown (`reference_iobroker_objekt_aendern_ohne_loeschen`: write `null` for the
   * key, never delete the object). Judged against the start-up snapshot and then against what
   * this run wrote, so it costs no read per state.
   *
   * @param id the object id (namespace-relative)
   * @param next the common part about to be written
   */
  private async clearStaleBounds(id: string, next: ObjectDef["common"]): Promise<void> {
    const stored = this.storedBounds.get(id);
    const gone: string[] = BOUND_FIELDS.filter(field => stored?.[field] !== undefined && next[field] === undefined);
    const storedCommon = (this.known.get(id) as { common?: Record<string, unknown> } | undefined)?.common;
    // Back on the device's own scale, the percent switch's unit goes with the bounds (review 2026-10-05, A24) — and a
    // unit or a list the new definition no longer carries goes as a key, not as `null`: an updated tree is the tree a
    // fresh installation builds (upgrade suite 2026-10-06: `sleep` kept "min", `adaptiveDrc` kept `states: null`).
    if (
      this.volume.dropsUnit(id, next, storedCommon?.unit) ||
      (storedCommon?.unit !== undefined && next.unit === undefined)
    ) {
      gone.push("unit");
    }
    if (storedCommon !== undefined && "states" in storedCommon && next.states === undefined) {
      gone.push("states");
    }
    if (gone.length === 0) {
      this.storedBounds.set(id, { min: next.min, max: next.max, step: next.step });
      return;
    }
    // ⚠️ NOT the `null` write `clearStaleStates` uses. A dropdown has a neutral value — an empty
    // map — and `null` reaches it. A bound has none: the merge writes `common.max = null`, and
    // js-controller's range check then compares against it numerically, where `null` counts as 0
    // and every reading is "greater than max" (`reference_attribut_entfernen_ohne_setobject`, and
    // the merge semantics measured in `reference_iobroker_objekt_aendern_ohne_loeschen`). The key
    // has to GO — and a key leaves an object by ONE write of a copy without it, never by deleting
    // the object and creating it again: `delObject` drops the state's VALUE and removes the id
    // from every enum, so the user's room and function assignments go with it and nothing the
    // re-create writes brings them back (fleet rule, krobi 2026-09-12; `setObject` is the
    // checker's S5054, `setForeignObject` is not).
    const object = this.known.get(id) as ioBroker.StateObject | undefined;
    if (object?.type !== "state") {
      return;
    }
    // The STORED object rides along whole — `common.custom` (the user's logging), `native` and the
    // acl survive the rewrite because nothing but the dropped bounds is left out.
    const common = { ...object.common } as ioBroker.StateCommon & Record<string, unknown>;
    for (const field of gone) {
      delete common[field];
    }
    try {
      await this.replaceObject(id, { ...object, common });
    } catch (e) {
      // Nothing is lost — the object still stands as it was — but the stale bound stays, so it
      // belongs in the log rather than passing silently.
      this.log.debug(`${id}: could not drop the stale bound(s) ${gone.join(", ")} (${errText(e)})`);
      return;
    }
    // Only a written object may advance the snapshot: remembering bounds that never reached the
    // database would keep every later run from retrying the removal.
    this.storedBounds.set(id, { min: next.min, max: next.max, step: next.step });
  }

  /**
   * Remember every datapoint that already exists, ONCE per adapter run.
   *
   * @see knownDatapoints for why the create path alone cannot answer "is this new?"
   * @param read the listing the id migration read, when it moved nothing — one read of the tree
   * @returns the object listing it read, for the cleanup that follows — undefined when the read failed
   */
  private async snapshotExistingDatapoints(read?: AdapterObjects): Promise<AdapterObjects | undefined> {
    try {
      const listing = read ?? (await this.getAdapterObjectsAsync());
      this.startListing = listing;
      try {
        await this.known.load();
        this.knownLoaded = true;
      } finally {
        this.startListing = undefined;
      }
      for (const [fullId, object] of Object.entries(listing)) {
        if (object?.type === "state") {
          const id = stripNamespace(fullId, this.namespace);
          this.knownDatapoints.add(id);
          const common = object.common as
            { states?: unknown; min?: unknown; max?: unknown; step?: unknown } | undefined;
          const states = common?.states;
          if (states !== null && typeof states === "object") {
            this.storedStates.set(id, states as Record<string, string>);
          }
          this.storedBounds.set(id, boundsOfCommon(common));
        }
      }
      return listing;
    } catch (e) {
      // Without the snapshot the balance would call every datapoint new; better to stay
      // silent about it than to log a wrong number.
      this.log.debug(`could not read the existing datapoints (${errText(e)}); balance line disabled`);
      this.balanceDisabled = true;
      return undefined;
    }
  }

  /**
   * Count a datapoint the device tree just created — new ones only.
   *
   * @param id the state id relative to the namespace
   */
  private noteDatapointCreated(id: string): void {
    if (this.knownDatapoints.has(id)) {
      return;
    }
    this.knownDatapoints.add(id);
    this.createdDatapoints++;
    this.scheduleDatapointBalance();
  }

  /**
   * Count removed datapoints, and let them count again should they ever come back.
   *
   * @param fullIds the removed ids, namespace included
   */
  private noteDatapointsRemoved(fullIds: readonly string[]): void {
    for (const fullId of fullIds) {
      this.knownDatapoints.delete(stripNamespace(fullId, this.namespace));
      this.removedDatapoints++;
    }
    if (fullIds.length > 0) {
      this.scheduleDatapointBalance();
    }
  }

  /**
   * Log the balance once the tree has settled. A device connects asynchronously and several
   * devices connect at once, so the line waits for quiet instead of firing per device — the
   * user made ONE change and reads ONE result.
   */
  private scheduleDatapointBalance(): void {
    if (this.balanceDisabled) {
      return;
    }
    this.clearTimeout(this.balanceTimer);
    this.balanceTimer = this.setTimeout(() => {
      this.balanceTimer = undefined;
      const created = this.createdDatapoints;
      const removed = this.removedDatapoints;
      this.createdDatapoints = 0;
      this.removedDatapoints = 0;
      // Silent when nothing changed: a plain restart must not write a line. The line names both counts, a zero too —
      // the fleet form every adapter writes (fleet suite D12).
      if (created + removed > 0) {
        this.log.info(`Object tree updated: created ${created} datapoint(s), removed ${removed} datapoint(s)`);
      }
    }, DATAPOINT_BALANCE_SETTLE_MS);
  }

  /**
   * Refresh the adapter's OWN `info.*` objects.
   *
   * js-controller creates them from `io-package.json` `instanceObjects` when the instance is
   * added, and leaves an existing object's `common` alone on every later upgrade — so an
   * instance that predates a change keeps whatever the old version wrote. Measured after the
   * name translation went live: five of them still carried a plain-string name while the whole
   * rest of the tree was translated. Writing them here every start closes that half; extendObject
   * merges, so a recording setting or anything else a user attached survives. Only the name and
   * the description: the manifest owns the rest of the shape, and js-controller applies it.
   */
  private async ensureInstanceInfoObjects(): Promise<void> {
    // Spelled out with LITERAL ids on purpose. A loop over a table reads more compactly, but
    // then neither a reader nor the consistency gate can see which manifest objects are
    // actually refreshed — and "the call exists" is not the same question as "the call runs
    // for THIS object". This is the one place where that distinction cost a release (2.1.1).
    // Each refresh only when the stored object does not carry it yet (fleet pattern: objects are written
    // only where they differ; audit 2026-09-29, E2) — js-controller already wrote every manifest object once
    // before onReady.
    const refresh = async (id: string, patch: ioBroker.PartialObject, write: () => Promise<unknown>): Promise<void> => {
      if (!coveredBy(patch, this.known.get(id))) {
        await write();
      }
    };
    const info = { common: { name: tName("information") } };
    await refresh("info", info, () => this.extendObject("info", info));
    const connection = {
      common: { name: tName("deviceOrServiceConnected"), desc: tName("descDeviceOrServiceConnected") },
    };
    await refresh("info.connection", connection, () => this.extendObject("info.connection", connection));
    const total = { common: { name: tName("devicesTotal"), desc: explanation("info.devicesTotal") } };
    await refresh("info.devicesTotal", total, () => this.extendObject("info.devicesTotal", total));
    const online = { common: { name: tName("devicesOnline"), desc: explanation("info.devicesOnline") } };
    await refresh("info.devicesOnline", online, () => this.extendObject("info.devicesOnline", online));
    const all = { common: { name: tName("allDevicesOnline"), desc: explanation("info.devicesAllOnline") } };
    await refresh("info.devicesAllOnline", all, () => this.extendObject("info.devicesAllOnline", all));
  }

  /**
   * The device object as it stands — from the start-up read of the tree (`known`): every write of a device object goes
   * through it, so it holds the object as the database does. Before, the header and the profile each read it again, and
   * one failed read at start passed for a device WITHOUT an object: the user's name became the id, the percent answer
   * flipped, and the first persist replaced the stored profile with an empty one — learned tree, ownership, settled
   * version and firmware gone, a new read-in without an adapter update (Y-01/Y-02, review 2026-10-05, A9). Only when
   * the start-up read failed is the database asked, and a failure there says so instead of answering "none".
   *
   * @param deviceId the id-safe device id
   * @returns the object (undefined when the device has none yet), and whether it could be read
   */
  private async storedDevice(deviceId: string): Promise<StoredDevice> {
    if (this.knownLoaded) {
      return { object: this.known.get(deviceId) as ioBroker.Object | undefined, readable: true };
    }
    try {
      return { object: (await this.getObjectAsync(deviceId)) ?? undefined, readable: true };
    } catch (e) {
      this.log.warn(
        `${deviceId}: its device object could not be read (${errText(e)}) — its name, its settings and what it was taught are left as they are this run`,
      );
      return { object: undefined, readable: false };
    }
  }

  /**
   * Create AND refresh a device's header objects (the device node, its info channel and a
   * per-device connection indicator) so its state is visible even while offline.
   *
   * Written with `extendObject` on every start, not created once: an object that already exists
   * is otherwise never touched again, so an instance upgraded from an older version keeps
   * whatever that version wrote — measured live after the name translation, where these were the
   * only device datapoints left with a plain-string name (`info.model`/`info.firmware` came out
   * right only because a catalog entry upserts them on top). extendObject merges, so a recording
   * setting a user attached survives.
   *
   * Nothing at the device object says how the device got into the list (Y-27): the `native.source` 3.2.0 wrote on every
   * start was read nowhere, and is taken off once (review 2026-10-05, C4).
   *
   * @param deviceId the id-safe device id
   * @param ip the device's current address (from config or discovery)
   * @param stored the device object as {@link storedDevice} read it — when it could not be read, the device object is
   *   not written at all: neither the user's name nor the percent answer may be guessed over
   */
  private async ensureDeviceHeader(deviceId: string, ip: string, stored: StoredDevice): Promise<void> {
    // In memory the device starts with the inherited percent switch; written down only below, from a read object.
    this.volumePercent.set(deviceId, this.legacyVolumePercent);
    if (stored.readable) {
      const header = this.deviceHeader(deviceId, stored.object, profileText(this.readProfiles(), deviceId));
      if (stored.object?.native && "source" in stored.object.native) {
        // A key leaves an object only by a write of the whole object without it (`extendObject` merges) — once, with
        // the header (fleet check object-rewrite).
        await this.rewriteDeviceObject(deviceId, object => {
          const merged = mergedWith(object, header) as ioBroker.DeviceObject;
          const { source: _source, ...native } = merged.native as Record<string, unknown>;
          return { ...merged, native };
        });
      } else {
        await this.writeDeviceObject(deviceId, header);
      }
    } else {
      this.unreadDevices.add(deviceId);
    }
    await this.writeObject(`${deviceId}.info`, {
      type: "channel",
      common: { name: tName("info") },
      native: {},
    });
    await this.writeObject(`${deviceId}.info.connection`, {
      type: "state",
      common: {
        name: tName("connected"),
        // Its own explanation key: the name key `connected` is shared with the Bluetooth
        // source's "Connected", which means something else entirely.
        desc: tName("descDeviceConnected"),
        type: "boolean",
        role: "indicator.reachable",
        read: true,
        write: false,
        def: false,
      },
      native: {},
    });
    // Model name shown on the device-manager card. Filled by whichever transport reports it
    // (YNCA MODELNAME, YXC/XML model); created here so the card's model line binds even for an
    // offline device or a transport that does not report a model. A stored one only gets its name: its form changes
    // when the read-in completes (Y-01), and the header runs on every start, the receiver in standby too.
    await this.writeObject(
      `${deviceId}.info.model`,
      this.known.get(`${deviceId}.info.model`)
        ? { common: { name: tName("model"), desc: explanation("info.model") } }
        : {
            type: "state",
            common: {
              name: tName("model"),
              desc: explanation("info.model"),
              type: "string",
              role: "info.model",
              read: true,
              write: false,
              def: "",
            },
            native: {},
          },
    );
    // The device's address — for a discovered device it lived only in the adapter's
    // internals, so no diagnosis (log capture, browser access to the device's own pages)
    // could name it without a network search. Refreshed every start: DHCP may move it.
    await this.writeObject(`${deviceId}.info.ip`, {
      type: "state",
      common: {
        name: tName("ipAddress"),
        desc: explanation("info.ip"),
        type: "string",
        role: "info.ip",
        read: true,
        write: false,
        def: "",
      },
      native: {},
    });
    await this.writeStateNow(`${deviceId}.info.ip`, ip);
    // Per-transport connection flags, fed by the live set from connectTransports and read live
    // by the device-manager card indicators. Created here so an offline device's card still
    // renders all three (false) instead of nothing.
    await this.writeObject(`${deviceId}.info.transports`, {
      type: "channel",
      common: { name: tName("transports"), desc: tName("descTransports") },
      native: {},
    });
    for (const proto of TRANSPORT_IDS) {
      await this.writeObject(`${deviceId}.info.transports.${proto}`, {
        type: "state",
        common: {
          name: tName("transportConnected", proto.toUpperCase()),
          desc: explanation(`info.transports.${proto}`),
          type: "boolean",
          role: "indicator.reachable",
          read: true,
          write: false,
          def: false,
        },
        native: {},
      });
    }
  }

  /**
   * The device object's header patch, built from what the stored object carries — and what the adapter takes into memory
   * from it (icon, id mark, identity, percent answer, the display name it established).
   *
   * @param deviceId the id-safe device id
   * @param existing the stored device object, undefined for a device that has none yet
   * @param profile the device's entry of the profile file (the model of a device that is off)
   * @returns the patch to merge into the device object
   */
  private deviceHeader(
    deviceId: string,
    existing: ioBroker.Object | undefined,
    profile: string | undefined,
  ): ioBroker.PartialObject {
    // statusStates.onlineId lets the admin paint a green/red reachability symbol on the
    // device object itself (as govee does), fed by the per-device connection state.
    // A device that has not reported its model yet would sit in the tree without any
    // symbol — an upgraded instance shows that on every start before the first report,
    // and a device that never answers shows it for good. Seed the pictogram of the model the
    // capability profile remembers (the default silhouette without one) when there is none —
    // and ALSO when the stored one is an older adapter's drawing: the 2.9.x icons had a fixed
    // colour and a <rect> body, invisible in the dark themes, and a device that is off during
    // the update would keep that drawing until it reports its model (2.10.0, seen live). A
    // current pictogram is left alone: overwriting would flip a soundbar back to the receiver
    // default for the seconds until its model arrives.
    let icon: string | undefined;
    const storedIcon = existing?.common?.icon;
    if (typeof storedIcon === "string" && CURRENT_PICTOGRAMS.has(storedIcon)) {
      // Remembered, so a later model report of the same class writes nothing.
      this.deviceIcons.set(deviceId, storedIcon);
    } else {
      icon = iconForModel(rememberedModel(existing?.native, profile));
      this.deviceIcons.set(deviceId, icon);
    }
    const native = existing?.native as
      | { volumeAsPercent?: unknown; label?: unknown; labelRank?: unknown; identity?: unknown; idScheme?: unknown }
      | undefined;
    if (native?.idScheme === ID_SCHEME) {
      this.idDecided.add(deviceId);
    }
    const storedIdentity = identityFrom(
      typeof native?.identity === "object" && native.identity !== null ? native.identity : {},
    );
    if (storedIdentity) {
      this.learnIdentity(deviceId, storedIdentity);
    }
    // Percent is a DEVICE setting since 2.9.0. A device that carries no answer yet inherits the
    // instance-wide switch 2.8.0 had, so an upgrade keeps every receiver exactly as it was, and
    // the answer is written down here so it never has to be inherited again.
    const percent = typeof native?.volumeAsPercent === "boolean" ? native.volumeAsPercent : this.legacyVolumePercent;
    this.volumePercent.set(deviceId, percent);
    // The display name the adapter established for this device, remembered AT the device object.
    // Deliberately not `preserve: { common: ["name"] }`: the adapter owns names (fleet rule, krobi
    // 2026-09-02) and sparing the field would only hide who wrote it. What it must not do is fall
    // back to the bare id on every start, so the name it wrote LAST is carried in `native.label`
    // and written again — by the adapter's own record, not by leaving the field out. Both writers
    // of a display name keep that record: the label updater below and the card's edit dialog, and
    // the rank says which of them may overrule the other.
    let label: string | undefined;
    let labelRank: LabelRank = LABEL_RANK.model;
    /** A name set on purpose that the adapter cannot have written — it stays untouched. */
    let foreignName = false;
    const shown = existing?.common?.name;
    if (typeof native?.label === "string" && native.label.length > 0) {
      label = native.label;
      labelRank = labelRankOf(native.labelRank);
    } else if (typeof shown === "string" && shown.length > 0 && shown !== deviceId) {
      // ADOPTION, once per device: an instance upgraded from 2.10.0 or earlier carries a display
      // name with NO record behind it — writing `label ?? deviceId` without this would put the
      // bare id back on the first start after the update, and a receiver that is switched off
      // would keep the id until it next reports. The rank is `user` because the tree cannot tell
      // the two sources apart any more: the stored name may be a MusicCast zone name the adapter
      // wrote, or one the owner typed into the card's dialog — and silently replacing the second
      // is the worse mistake. Every name established from here on carries its true rank.
      label = shown;
      labelRank = LABEL_RANK.user;
    } else if (shown !== undefined && typeof shown !== "string") {
      // A name that is not a plain string was set on purpose (a translation object typed into
      // the admin). The adapter only ever writes plain strings, so this is none of its own and
      // it has nothing better to put there — it writes no name at all. Same rule the label
      // updater has always followed.
      foreignName = true;
    }
    if (label !== undefined) {
      // Seeding the in-memory record is what makes the decision survive a restart: without it
      // the adapter's OWN label reads as a stranger's on the next start (neither the id nor
      // anything it remembers writing), and a device that renames itself is never followed again.
      this.deviceLabels.set(deviceId, { name: label, rank: labelRank });
    }
    return {
      type: "device",
      common: {
        ...(foreignName ? {} : { name: label ?? deviceId }),
        ...(icon ? { icon } : {}),
        statusStates: { onlineId: `${this.namespace}.${deviceId}.info.connection` },
      },
      // The record rides along with the name, so the adoption above happens once per device, ever.
      native: { volumeAsPercent: percent, ...(label !== undefined ? { label, labelRank } : {}) },
    };
  }

  /** The icon last written per device, so repeated model reports do not re-write the object. */
  private readonly deviceIcons = this.perDevice.map<string>();

  /**
   * The model last reported per device in THIS run. The YNCA keepalive reports the model every
   * 30 s; the icon and name updaters behind it read the device object each time, so they run on
   * the first report of a run and on a model change only. Per run, not from the database: a new
   * adapter version with new pictograms must reach every existing device once.
   */
  private readonly lastModel = this.perDevice.map<string>();

  /** The label this adapter wrote per device, with the rank of the source behind it. */
  private readonly deviceLabels = this.perDevice.map<{ name: string; rank: LabelRank }>();

  /**
   * Give the device node a name a user recognises, once the device reports one.
   *
   * An instance upgraded from the previous adapter carries the receiver's ip as its
   * device name — that adapter knew nothing but an ip, so the migration had nothing
   * else to call it. The object id is decided once (model and serial, see `device-id.ts`) and
   * stored; the displayed name follows what the device reports.
   *
   * A name the user typed is never touched, and the model never replaces a name the
   * device reported for itself — see {@link nextDeviceLabel}.
   *
   * @param deviceId the id-safe device id
   * @param candidate the reported name (a MusicCast zone name, or the model)
   * @param rank how trustworthy the candidate is
   */
  private async updateDeviceLabel(deviceId: string, candidate: string, rank: LabelRank): Promise<void> {
    const own = this.deviceLabels.get(deviceId);
    try {
      const current = (await this.getObjectAsync(deviceId))?.common?.name;
      // A translation object is a name somebody gave the device on purpose — the adapter only
      // ever writes plain strings, so it cannot be one of its own placeholders.
      if (current !== undefined && typeof current !== "string") {
        return;
      }
      const label = nextDeviceLabel(current, deviceId, candidate, rank, own?.name, own?.rank);
      if (label === undefined) {
        return;
      }
      // The marker rides in the SAME write as the name: a name in the tree without the record
      // behind it would read as a stranger's on the next start, and `ensureDeviceHeader` would
      // put the bare id back (that is the defect the record exists to close).
      this.patchDevice(deviceId, { common: { name: label }, native: { label, labelRank: rank } });
      this.deviceLabels.set(deviceId, { name: label, rank });
      this.log.debug(`${deviceId}: device name set to "${label}"`);
    } catch (e) {
      this.log.debug(`${deviceId}: setting the device name failed (${errText(e)})`);
    }
  }

  /**
   * Paint the device-class silhouette on the device node once the model is known —
   * detected from the reported model name, written only when it actually changes.
   *
   * @param deviceId the id-safe device id
   * @param model the reported model name
   */
  private updateDeviceIcon(deviceId: string, model: string): void {
    const icon = iconForModel(model);
    if (this.deviceIcons.get(deviceId) === icon) {
      return;
    }
    this.deviceIcons.set(deviceId, icon);
    this.patchDevice(deviceId, { common: { icon } });
  }

  /**
   * The device list as the device objects carry it (`device-list.ts`) — one read of the device objects.
   *
   * @returns the entered and the found devices
   */
  private async readDeviceLists(): Promise<DeviceLists> {
    return this.listsOf(await this.getDevicesAsync());
  }

  /**
   * The device list of objects already read — without the ids an open move leaves alone ({@link restingIds}).
   *
   * @param objects the device objects, or every object of the namespace
   * @returns the entered and the found devices
   */
  private listsOf(objects: Iterable<ioBroker.Object>): DeviceLists {
    const { entered, found } = deviceListsOf(objects, this.namespace);
    const runs = ({ id }: { id: string }): boolean => !this.restingIds.has(id);
    return { entered: entered.filter(runs), found: found.filter(runs) };
  }

  /**
   * Read the devices entered by hand off their device objects into {@link enteredRows}.
   *
   * @returns them as device records — undefined when the device objects could not be read
   */
  private async readEnteredDevices(): Promise<DeviceRecord[] | undefined> {
    try {
      this.enteredRows = deviceRows((await this.readDeviceLists()).entered);
    } catch (e) {
      this.log.warn(`the device list cannot be read (${errText(e)}) — no device object is removed this run`);
      return undefined;
    }
    return this.enteredDevices();
  }

  /**
   * The devices entered by hand as device records.
   *
   * @returns the records
   */
  private enteredDevices(): DeviceRecord[] {
    return parseDevices(this.enteredRows);
  }

  /**
   * The one move of 3.5.0: the device list leaves the instance settings for the device objects (krobi 2026-11-05 22:46,
   * Werkbank round 170) — writing an instance's settings restarts it, writing a device object restarts nothing. The rows
   * of the device table, and the 0.5.4 adapter's single receiver (`config.ip`, older installations `config.IP`), go into
   * `native.entered` of their objects — the table wins over what an object already carries, and a device the user
   * deleted on its card stays deleted; the devices
   * `discovered.json` remembers go into `native.found`, except the ones the user deleted. The file stays where it is and
   * is never written again, so a return to 3.3.0 still finds it.
   *
   * The settings lose the list only when every object was written and `discovered.json` and both exclusion lists could
   * be read (the one settings write of this start, {@link migrateInstanceSettings}); until then every start moves it
   * again, and no device tree is deleted.
   *
   * @returns whether the device list stands in the device objects whole (true too when there was nothing to move)
   */
  private async takeOverDeviceLists(): Promise<boolean> {
    const instance = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
    const native = (instance?.native ?? {}) as Record<string, unknown>;
    const held = DEVICE_LIST_DROPS.some(
      migration => "drop" in migration && native[migration.drop] !== undefined && native[migration.drop] !== null,
    );
    if (!held) {
      return true; // a new installation, or a start after the move
    }
    let complete = true;
    const legacy = legacyDeviceRow(native);
    if (legacy) {
      this.log.info(`carried the previous single-device config (${legacy.ip}) over into the device list`);
    }
    const rows = deviceRows(legacy ? [legacy] : native.devices, (dropped, takenId) =>
      this.log.warn(`device "${dropped}" skipped — its object id "${takenId}" is already used by another device`),
    );
    // A settings page opened before the move saves the list of its moment back. A device the user deleted on its card
    // since then stays deleted: its tree is gone and an exclusion names it. A row whose device still has its tree moves
    // in whatever the lists say — 3.3.0 ran a typed row past an exclusion that could not be lifted. Such a row also wins
    // over an address changed on the card since, as it did in 3.3.0, where the card wrote the same table: after the
    // server pre-test the objects still carry the candidate's `entered`, and the restored table is the truth.
    const now = await this.stores.read();
    const exclusionsKnown = !now.unreadable.has("excluded") && !now.unreadable.has("ignored");
    for (const row of rows) {
      // A typed row carries its id as its name; the 0.5.4 receiver keeps its address — it marks the device that follows
      // its receiver (`parseDevices`).
      const name = row.name !== undefined && isDottedQuad(row.name) ? row.name : row.id;
      try {
        const exists = Boolean(await this.getObjectAsync(row.id));
        if (!exists && exclusionsKnown && isExcluded(now.ignored, now.excluded, { id: row.id, ip: row.ip })) {
          this.log.debug(`${row.id}: deleted on its card — not taken over from the settings`);
          continue;
        }
        await this.putEntered(row.id, { name, ip: row.ip }, exists);
      } catch (e) {
        complete = false;
        this.log.warn(
          `${row.id}: could not move into its device object (${errText(e)}) — tried again on the next start`,
        );
      }
    }
    let fileRead = true;
    const remembered = readDiscovered(discoveredStoreDeps(this), problem => {
      fileRead = false;
      this.log.warn(
        `discovered.json cannot be read (${problem}) — the devices it remembers move into their objects once it can be read`,
      );
    });
    let exclusionsRead = true;
    const writes = await this.stores.update(now => {
      // While an exclusion list cannot be read, a remembered device may be one the user deleted (review 2026-10-05, A28).
      exclusionsRead = !now.unreadable.has("excluded") && !now.unreadable.has("ignored");
      if (!exclusionsRead) {
        return undefined;
      }
      const byId = new Map(now.discovered.map(record => [record.id, record]));
      for (const record of remembered) {
        if (
          /^[A-Za-z0-9\-_]+$/.test(record.id) &&
          !RESERVED_DEVICE_IDS.has(record.id) &&
          !isExcluded(now.ignored, now.excluded, record)
        ) {
          byId.set(record.id, record);
        }
      }
      return { discovered: [...byId.values()] };
    });
    const found = writes.discovered;
    return (
      complete && fileRead && exclusionsRead && (found === undefined || found === "written" || found === "unchanged")
    );
  }

  /**
   * Store a device entered by hand in its device object — `entered` with both keys, so the merge replaces it whole; the
   * object is made when there is none.
   *
   * @param deviceId the device's id
   * @param entered what the device object carries
   * @param exists whether the device object is there already
   */
  private async putEntered(deviceId: string, entered: Required<EnteredDevice>, exists: boolean): Promise<void> {
    await this.writeDeviceObject(deviceId, {
      ...(exists ? {} : { type: "device", common: { name: deviceId } }),
      native: { entered },
    });
  }

  /**
   * Store a found device in its device object (`native.found`, whole: a write of the whole object, as a key that the new
   * record no longer carries leaves an object only that way). A device the search just found gets its object; an
   * existing one keeps its name — the user's or the device's.
   *
   * @param record the record the search established
   * @returns the write
   */
  private putFound(record: DeviceRecord): Promise<void> {
    return this.chainDeviceWrite(record.id, async () => {
      const found = storedFound(record);
      const stored = (await this.getObjectAsync(record.id)) as ioBroker.DeviceObject | null | undefined;
      if (!stored) {
        await this.writeObject(record.id, {
          type: "device",
          common: { name: record.id },
          native: { found },
        });
        return;
      }
      await this.replaceObject(record.id, { ...stored, native: { ...stored.native, found } });
    });
  }

  /**
   * Take a device object's place in the list off — the object and its tree stay; the start cleanup decides on them.
   *
   * @param deviceId the device's id
   * @param entry which entry goes
   * @returns the write
   */
  private dropFromList(deviceId: string, entry: "found" | "entered"): Promise<void> {
    return this.chainDeviceWrite(deviceId, async () => {
      const stored = (await this.getObjectAsync(deviceId)) as ioBroker.DeviceObject | null | undefined;
      const native = stored?.native as Record<string, unknown> | undefined;
      if (!stored || !native || native[entry] === undefined) {
        return;
      }
      const { [entry]: _entry, ...rest } = native;
      await this.replaceObject(deviceId, { ...stored, native: rest });
    });
  }

  /**
   * The device manager changed the device list — a device added, moved to another address or deleted. Since 3.5.0 the
   * list lives in the device objects, and writing one restarts nothing: the running set follows here. Run behind the
   * merge in flight, like every search. Never rejects: the device manager calls it behind its answer.
   *
   * @param admitted the ids entered by hand again — an earlier delete of them in this session is over
   * @returns when the running set follows the list
   */
  public deviceListChanged(admitted: readonly string[] = []): Promise<void> {
    return this.serializedMerge(async () => {
      try {
        for (const id of admitted) {
          this.removed.delete(id);
        }
        await this.followDeviceList();
      } catch (e) {
        this.log.error(`following the device list failed (${errText(e)}) — it is followed at the next start`);
      }
    });
  }

  /**
   * The body of {@link deviceListChanged}: a device entered by hand starts, or moves to its new address; whether the
   * network search runs is decided anew ({@link searchesTheNetwork}). Turned on, the listener starts, the remembered
   * devices that sat idle start and a search runs; turned off, the found devices stop and are stamped offline — their
   * objects stay, as at a start with the search off.
   */
  private async followDeviceList(): Promise<void> {
    const receiver = this.pushReceiver;
    if (this.unloading) {
      return;
    }
    if (!receiver) {
      this.listChangedEarly = true; // the start is still on its way — it follows the list at its end
      return;
    }
    const entered = await this.readEnteredDevices();
    if (entered === undefined) {
      return;
    }
    const searched = this.discovering;
    this.discovering = this.searchesTheNetwork(entered);
    for (const device of entered) {
      // A delete in flight: its device object, and with it the entry, is about to go (`removeDevice`).
      if (this.removed.has(device.id)) {
        continue;
      }
      const running = this.deviceRecords.get(device.id);
      try {
        if (!running) {
          await this.startDevice(device, receiver);
        } else if (running.ip !== device.ip) {
          this.log.info(`${device.id}: address changed from ${running.ip} to ${device.ip} — reconnecting it there`);
          await this.idleDevice(device.id);
          if (!this.unloading) {
            await this.startDevice(device, receiver);
          }
        } else {
          running.source = device.source; // a found device entered at its own address
        }
      } catch (e) {
        this.log.error(`${device.id}: could not be set up (${errText(e)}) — the other devices continue`);
      }
    }
    if (searched && !this.discovering) {
      this.ssdpListener?.close();
      this.ssdpListener = undefined;
      this.clearTimeout(this.rediscoverTimer);
      this.rediscoverTimer = undefined;
      const enteredIds = new Set(entered.map(device => device.id));
      const idle = [...this.deviceRecords.values()].filter(record => !enteredIds.has(record.id));
      for (const record of idle) {
        await this.idleDevice(record.id);
      }
      await this.markIdleDevicesOffline(idle);
      this.writeState("info.connection", [...this.deviceConnected.values()].some(Boolean));
    } else if (!searched && this.discovering) {
      await this.startSsdpListener();
      const remembered = rememberedDevices(await this.stores.read());
      for (const device of unionDevices(entered, remembered)) {
        if (!this.deviceRecords.has(device.id) && !this.removed.has(device.id) && !this.unloading) {
          await this.startDevice(device, receiver);
        }
      }
      if (!this.unloading) {
        void this.discoverAdditionalDevices(receiver);
      }
    }
    this.writeDeviceOverview();
    this.scheduleIdleSearch();
  }

  /**
   * Stop one device and take it out of the running set — its objects stay (a move, or the search turned off). Waits for
   * the attempt in flight, as the delete does: a second supervisor started next to a still-connecting one would have both
   * writing `info.*` for the same id.
   *
   * @param deviceId the id-safe device id
   */
  private async idleDevice(deviceId: string): Promise<void> {
    const supervisor = this.supervisorById.get(deviceId);
    this.stopDevice(deviceId);
    await this.awaitSettled(supervisor);
    const record = this.deviceRecords.get(deviceId);
    if (record) {
      this.knownDeviceIps.delete(record.ip);
    }
    this.deviceRecords.delete(deviceId);
    this.deviceConnected.delete(deviceId);
  }

  /**
   * Fold the removed `group_zones` toggle into `group_multiroom` — in memory; zone 2/3/4 belong to the
   * multiroom group now. An existing install that had zones on but multiroom off would otherwise lose
   * its zone datapoints. The instance object gets it in the one settings write of this start.
   *
   * @returns whether the old toggle was on
   */
  private foldGroupZones(): boolean {
    // `group_zones` is a key of the releases up to 0.17.0 and in no type of this one.
    const config = this.config as unknown as Record<string, unknown>;
    const on = config.group_zones === true;
    if (on) {
      config.group_multiroom = true;
    }
    delete config.group_zones;
    return on;
  }

  /**
   * The ONE write of this start's settings changes ({@link NATIVE_KEY_MIGRATIONS} plus what this start
   * found): the device list once it stands in the device objects ({@link DEVICE_LIST_DROPS}), the zones toggle folded
   * into the multiroom group, and every key an earlier release declared. js-controller restarts the instance
   * on it — so the start ends here when it wrote, and the next start finds everything in place.
   *
   * The 2.8.0 percent switch is handed to every known device that has no answer of its own BEFORE the key goes; while
   * the device list does not stand in the device objects whole, or they cannot be read, the key stays and is dropped
   * the next time.
   *
   * @param listMoved whether the device list stands in the device objects whole ({@link takeOverDeviceLists})
   * @param zonesOn whether the removed zones toggle was on
   * @returns true when the instance object was written — the caller ends the start
   */
  private async migrateInstanceSettings(listMoved: boolean, zonesOn: boolean): Promise<boolean> {
    const instance = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
    const native = (instance?.native ?? {}) as Record<string, unknown>;
    let migrations: NativeKeyMigration[] = [...NATIVE_KEY_MIGRATIONS, ...(listMoved ? DEVICE_LIST_DROPS : [])];
    if (zonesOn) {
      migrations.push({ key: "group_multiroom", coerce: () => true });
    }
    if (native.volumeAsPercent === true && !(listMoved && (await this.handOverVolumePercent()))) {
      migrations = migrations.filter(m => !("drop" in m && m.drop === "volumeAsPercent"));
    }
    return migrateNativeKeys(this, migrations, errText);
  }

  /**
   * Write the 2.8.0 instance-wide percent switch down at every known device that has no answer of
   * its own — entered or found, running or idle. Every known device has its object: the list lives there.
   *
   * @returns true when every known device carries its own answer now (the instance key may go)
   */
  private async handOverVolumePercent(): Promise<boolean> {
    let objects: ioBroker.Object[];
    try {
      objects = await this.getDevicesAsync();
    } catch {
      return false; // an empty list is no proof that every device took the switch down
    }
    const lists = this.listsOf(objects);
    // A device the user deleted takes nothing down — its tree goes with the start cleanup (review 2026-10-05, A31).
    const found = rememberedDevices({ ...(await this.stores.read()), discovered: lists.found });
    const known = new Set([...lists.entered, ...found].map(device => device.id));
    for (const obj of objects) {
      const id = obj._id.slice(this.namespace.length + 1);
      if (
        known.has(id) &&
        typeof (obj.native as { volumeAsPercent?: unknown } | undefined)?.volumeAsPercent !== "boolean"
      ) {
        await this.writeDeviceObject(id, { native: { volumeAsPercent: true } });
      }
    }
    return true;
  }

  /**
   * The one-time move of 3.0.0: every device an earlier version created under a name-derived id
   * (`B_ro` for "Büro", `Yamaha_RX-V685` for a factory name — and a second device of the same
   * name was skipped) moves to its model and the last four characters of its serial
   * (`wx-030-2b3c`, see `serialId`) as soon as both are known. Runs on every start, before anything
   * reads an id; a device whose id is final carries `native.idScheme` and costs one comparison.
   *
   * Three kinds of device: one whose model and serial the stored tree knows moves right here; one
   * whose model or serial the tree does not know yet (switched off since the update, or never asked
   * before 2.13.0 kept the model) is decided at its first contact ({@link checkIdDecision} writes
   * `native.nextId`) and moves at the next start; one whose decision says a move is due is moved here.
   *
   * The move itself is the fleet's (`moveDatapoints`): journal, copy, values, then the delete with rooms, functions and
   * aliases carried. A move an earlier start left unfinished comes first ({@link resumeOpenMoves}), before the tree is
   * read. The device object carries the device's place in the list (`native.entered`/`native.found`) along, and while
   * the old one stands the device list reads the device under its old id only (`deviceListsOf`).
   *
   * @returns the object listing it read when nothing moved (the datapoint snapshot reuses it); rejects when the open
   *   moves cannot be read — the start fails then, nothing may run beside them
   */
  private async migrateDeviceIds(): Promise<{ listing?: AdapterObjects }> {
    await this.resumeOpenMoves();
    try {
      const listing = await this.getAdapterObjectsAsync();
      const lists = this.listsOf(Object.values(listing));
      // A device the user deleted is not moved — its tree goes with the start cleanup (review 2026-10-05, A31).
      const discovered = rememberedDevices({ ...(await this.stores.read()), discovered: lists.found });
      const profiles = this.readProfiles();
      const known = new Set([
        ...parseDevices(lists.entered).map(device => device.id),
        ...discovered.map(device => device.id),
      ]);
      const devices = new Map<string, ioBroker.Object>();
      const prefix = `${this.namespace}.`;
      for (const [fullId, obj] of Object.entries(listing)) {
        const id = fullId.slice(prefix.length);
        if (obj?.type === "device" && !id.includes(".") && !RESERVED_DEVICE_IDS.has(id)) {
          devices.set(id, obj);
        }
      }
      const taken = new Set([...devices.keys(), ...known, ...this.openMoves]);
      const moves: Array<{ from: string; to: string }> = [];
      const candidates: Array<{ id: string; model?: string; identity?: DeviceIdentity }> = [];
      for (const [id, obj] of [...devices].sort(([a], [b]) => a.localeCompare(b))) {
        if (this.openMoves.has(id)) {
          continue;
        }
        const native = (obj.native ?? {}) as Record<string, unknown>;
        // Decided at its first contact (decideId, one decision at a time — no two devices hold the same one).
        const next = nextIdOf(native);
        if (next && next !== id) {
          taken.add(next);
          moves.push({ from: id, to: next });
          continue;
        }
        // Only a device this instance runs: a tree the cleanup is about to delete is not moved first.
        if (native.idScheme === ID_SCHEME || !known.has(id)) {
          continue;
        }
        const record = discovered.find(device => device.id === id);
        candidates.push({
          id,
          model: rememberedModel(native, profileText(profiles, id)) ?? record?.model,
          identity: identityOfDeviceObject(native, record?.identity, profileText(profiles, id)),
        });
      }
      // By serial, so two devices of one model whose serials end alike get the same ids on every
      // installation and every start — the listing order of the object database is no order.
      candidates.sort((a, b) => (a.identity?.serial ?? a.id).localeCompare(b.identity?.serial ?? b.id));
      for (const { id, model, identity } of candidates) {
        const target = serialId(model, identity, new Set([...taken].filter(other => other !== id)));
        if (!target) {
          continue; // decided at its first contact — checkIdDecision
        }
        if (target === id) {
          await this.extendObject(id, { native: { idScheme: ID_SCHEME } });
          // The listing this start goes on with (the object store loads from it) holds the object as written.
          const obj = devices.get(id);
          if (obj) {
            obj.native = { ...obj.native, idScheme: ID_SCHEME };
          }
          continue;
        }
        if (taken.has(target)) {
          this.log.warn(`${id}: its device id would be ${target}, which another device holds — it keeps ${id}`);
          continue;
        }
        taken.add(target);
        moves.push({ from: id, to: target });
      }
      for (const { from, to } of moves) {
        if (this.unloading) {
          break; // the next start moves it — a move begun behind the stop writes into closed databases
        }
        try {
          if (nextIdOf(devices.get(from)?.native) !== to) {
            await this.extendObject(from, { native: { nextId: to } });
          }
          const { blocked } = await moveDatapoints(this, `${prefix}${from}`, `${prefix}${to}`, errText, {
            remove: ids => this.finishMove(ids),
          });
          if (blocked) {
            // The device lives on under its old id (the move's warning names what holds the target); with the decision
            // gone its next contact decides anew.
            await this.extendObject(from, { native: { nextId: null } });
          }
        } catch (e) {
          // The journal stays: the next start goes on, and this run keeps the device where it was.
          this.log.warn(`${from}: could not move to ${to} (${errText(e)}) — tried again on the next start`);
          this.leaveOpen([from, to], true);
        }
      }
      if (moves.length === 0) {
        // Nothing moved: the tree is still what was read — the datapoint snapshot takes this listing.
        return { listing };
      }
    } catch (e) {
      this.log.error(`moving the device ids failed (${errText(e)}) — the devices run under their current ids`);
    }
    return {};
  }

  /**
   * Complete the moves an earlier start left unfinished, and remember the ones that stay open ({@link openMoves}).
   */
  private async resumeOpenMoves(): Promise<void> {
    await this.dropForeignJournals();
    const resumed = await resumeMoves(this, errText, { remove: ids => this.finishMove(ids) });
    for (const [from, move] of resumed) {
      if (move.open) {
        this.leaveOpen(
          move.ids.map(id => stripNamespace(id, this.namespace)),
          move.atOldId,
        );
      } else {
        // Stopped between the delete and the settling: the device object still names its old id.
        await this.settleMoved(stripNamespace(from, this.namespace));
      }
    }
  }

  /**
   * Take the journal off a device whose target is ANOTHER device: 3.0.0 to 3.4.0 could write one for an id a second
   * receiver of the model held, and the fleet's move, which completes every journal of those versions, would make the two
   * one. Two devices are two places in the list at different addresses, or two identities that contradict; the same
   * serial or MAC is one device wherever it stands. The device keeps its id, its next contact decides anew.
   */
  private async dropForeignJournals(): Promise<void> {
    const objects = new Map(
      Object.entries(await this.getForeignObjectsAsync(`${this.namespace}.*`, "device")).map(
        ([fullId, obj]) => [stripNamespace(fullId, this.namespace), obj] as const,
      ),
    );
    const { entered, found } = deviceListsOf(objects.values(), this.namespace);
    const profiles = this.readProfiles();
    const addressesOf = (id: string): string[] =>
      [...entered, ...found].filter(device => device.id === id).map(({ ip }) => ip);
    const identityOf = (id: string): DeviceIdentity | undefined =>
      identityOfDeviceObject(
        objects.get(id)?.native as Record<string, unknown> | undefined,
        found.find(device => device.id === id)?.identity,
        profileText(profiles, id),
      );
    for (const [id, obj] of objects) {
      const journal = (obj.native as { movingTo?: unknown } | undefined)?.movingTo;
      const target =
        typeof journal === "string" ? stripNamespace(journalTarget(this.namespace, journal), this.namespace) : "";
      const there = objects.get(target);
      const begun = (there?.native as { movedCarry?: { from?: unknown } } | undefined)?.movedCarry?.from;
      if (target === id || !there || begun === obj._id) {
        continue; // nobody there, or the copy the move itself began
      }
      const [mine, theirs] = [identityOf(id), identityOf(target)];
      const [here, yonder] = [addressesOf(id), addressesOf(target)];
      const apart = here.length > 0 && yonder.length > 0 && !here.some(ip => yonder.includes(ip));
      if (contradicts(mine, theirs) || (apart && !sameDevice(mine, theirs))) {
        await this.extendObject(id, { native: { movingTo: null } });
        this.log.debug(`${id}: ${target} is another device — the move an earlier version began there is dropped`);
      }
    }
  }

  /**
   * Remember a move that stays open in this run.
   *
   * @param ids every id the device can stand under, its old one first
   * @param atOldId whether the device still lives under its old id and goes on there
   */
  private leaveOpen(ids: readonly string[], atOldId: boolean): void {
    for (const id of ids) {
      this.openMoves.add(id);
    }
    for (const id of atOldId ? ids.slice(1) : ids) {
      this.restingIds.add(id);
    }
  }

  /**
   * The delete of a device's move, called by the fleet's move once every object and value stands under the new id: the
   * old ids go, the deepest first and the device object with its journal last, then the new device object is settled. A
   * delete that fails leaves the device at its old id, and its profile with it.
   *
   * @param ids the old full ids, the device object last
   */
  private async finishMove(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      this.stateMirror.deleted(stripNamespace(id, this.namespace), false);
      await this.known.deleteMoved(id);
    }
    await this.settleMoved(stripNamespace(ids[ids.length - 1], this.namespace));
  }

  /**
   * Settle the device object a move wrote ({@link settledDevice}) and hand the device's profile on to its new id.
   *
   * @param from the old device id
   */
  private async settleMoved(from: string): Promise<void> {
    for (const obj of await this.getDevicesAsync()) {
      const to = stripNamespace(obj._id, this.namespace);
      const settled = to === from ? undefined : settledDevice(obj, from, to);
      if (settled) {
        await this.setForeignObject(obj._id, settled);
        this.handOnProfile(from, to);
        break;
      }
    }
    // What the adapter learned about the device under its old id goes with it.
    this.handOnProfile(from);
  }

  /**
   * Decide a device's id at its first contact — for a device the start could not decide (it never
   * told its identity before, or it was switched off during the update). Once per run and device.
   *
   * With model and serial known the id is `serialId` (`wx-030-2b3c`); a device that tells its model
   * but no serial after a whole connect — a YNCA receiver whose XML server does not answer — is
   * known by its model alone (`modelId`, `rx-v473`). When that differs from the current id the
   * decision (`native.nextId`) is written at the device object, and the move runs at the next start of the instance,
   * before any device connects (`migrateDeviceIds`). The adapter never restarts itself for it: a
   * move that fails at the start would otherwise restart the instance on every connect.
   *
   * @param deviceId the device that just connected
   */
  private checkIdDecision(deviceId: string): Promise<void> {
    // One decision at a time: two devices of one model without a serial connect in parallel, and two
    // decisions that both read before either wrote gave both the same journal target — the second
    // move then found the copy "complete", copied nothing and deleted its own tree (audit 2026-09-29, A24).
    return this.inIdOrder(() => this.decideId(deviceId));
  }

  /**
   * Run one step that gives a device its id — a decision, a search's finds, an add by hand — behind the one in flight:
   * each reads the ids in use and writes its own before the next one reads. Such a step may wait for the stores and for
   * a device object's write, never for a merge ({@link serializedMerge}): a merge waits for it.
   *
   * @param run the step
   * @returns what the step returns
   */
  private inIdOrder<T>(run: () => Promise<T>): Promise<T> {
    const next = this.idDecisions.then(run, run);
    this.idDecisions = next.catch(() => undefined);
    return next;
  }

  /**
   * The ids a NEW device may not get: those of the entered, the found and the running devices, and every id a device's
   * decision claims for its move at the next start (`native.nextId`). Not every device object: the one of a deleted
   * device stays while a recording below it is kept, and the same device admitted again gets its old id back.
   *
   * @returns the ids; rejects when the device objects cannot be read
   */
  private async idsTakenForNewDevice(): Promise<Set<string>> {
    const objects = await this.getDevicesAsync();
    const lists = this.listsOf(objects);
    const found = rememberedDevices({ ...(await this.stores.read()), discovered: lists.found });
    const claimed = objects.map(obj => nextIdOf(obj.native)).filter(id => id !== undefined);
    return new Set([
      ...[...lists.entered, ...found].map(({ id }) => id),
      ...this.deviceRecords.keys(),
      ...claimed,
      ...this.openMoves,
    ]);
  }

  /**
   * Give a new device its id: the step gets the ids it may not take, and writes the device before it ends (see
   * {@link inIdOrder}).
   *
   * @param assign decides the id and writes the device
   * @returns what the step returns
   */
  public assignDeviceId<T>(assign: (taken: ReadonlySet<string>) => Promise<T>): Promise<T> {
    return this.inIdOrder(async () => assign(await this.idsTakenForNewDevice()));
  }

  /**
   * The body of {@link checkIdDecision}, run one at a time.
   *
   * @param deviceId the device that just connected
   */
  private async decideId(deviceId: string): Promise<void> {
    if (
      this.idDecided.has(deviceId) ||
      this.idChecked.has(deviceId) ||
      this.openMoves.has(deviceId) ||
      this.unloading
    ) {
      return;
    }
    try {
      const record = this.deviceRecords.get(deviceId);
      const model = this.rememberedModelOf(deviceId) ?? record?.model;
      if (!record || !model) {
        return; // nothing to decide on yet — the next connect asks again
      }
      this.idChecked.add(deviceId);
      const identity = mergeIdentity(record.identity, this.profiles.get(deviceId)?.identity());
      // Every device id in use — the running ones, every device object (an idle one included), and every
      // id another device's decision already claims for its move at the next start.
      const objects = await this.getForeignObjectsAsync(`${this.namespace}.*`, "device");
      const claimed = Object.values(objects)
        .map(obj => nextIdOf(obj?.native))
        .filter(target => target !== undefined);
      const others = new Set(
        [
          ...this.deviceRecords.keys(),
          ...Object.keys(objects).map(id => stripNamespace(id, this.namespace)),
          ...claimed,
          ...this.openMoves,
        ].filter(id => id !== deviceId),
      );
      const target = serialId(model, identity, others) ?? modelId(model, others);
      if (target === undefined || target === deviceId) {
        this.idDecided.add(deviceId);
        this.patchDevice(deviceId, { native: { idScheme: ID_SCHEME } });
        return;
      }
      if (this.deviceRecords.has(target) || claimed.includes(target) || (await this.getObjectAsync(target))) {
        this.saidOf(deviceId).report(
          `${deviceId}.id`,
          `${deviceId}: its device id would be ${target}, which another device holds — it keeps ${deviceId}`,
        );
        return;
      }
      // At once, not coalesced: the next decision counts the ones it reads as claimed ids.
      await this.writeDeviceObject(deviceId, { native: { nextId: target } });
      this.log.info(`${deviceId}: the device told who it is — its objects move to ${target} at the next start`);
    } catch (e) {
      this.log.debug(`${deviceId}: deciding its device id failed (${errText(e)}) — tried again on the next start`);
    }
  }

  /**
   * Bring one device online across ALL its transports: every protocol that answers
   * — YNCA (amp control over a held TCP connection), YXC (MusicCast), XML/YNC
   * (pre-2010) — connects in parallel on one object tree. Returns a connection handle
   * the supervisor keeps, or null when no transport answers this attempt. Each
   * datapoint is owned by exactly one transport (owner-policy), so the mappers never
   * collide on a shared id.
   *
   * @param device the configured device record
   * @param pushReceiver the shared YXC push receiver
   * @param knownDeviceIps IPs of all configured devices, for resolving a multiroom client
   * @param yncaSubunitCache per-device cache of the YNCA AVAIL probe (skips the probe on reconnects)
   * @param probeMemory per-device memory for constant device answers (skips re-asking on reconnects)
   * @param pushLiveness whether the device's MusicCast events arrive (held per device)
   * @param signal aborted when the device's supervisor is closed while this attempt runs
   * @returns a connection handle, or null when no transport connected
   */
  private attemptDevice(
    device: DeviceRecord,
    pushReceiver: YxcPushReceiver,
    knownDeviceIps: Set<string>,
    yncaSubunitCache: YncaSubunitCache,
    probeMemory: ProbeMemory,
    pushLiveness: PushLiveness,
    signal?: AbortSignal,
  ): Promise<ConnectionHandle | null> {
    // Whether this attempt may still write. A delete or a move closes the supervisor (which aborts
    // the signal) while its attempt can still be sweeping; what it wrote afterwards survived as an
    // orphan tree, and an attempt finishing during unload raised the protocol flags again (audit
    // 2026-09-24, A3).
    const alive = (): boolean => !signal?.aborted && !this.unloading;
    return attemptDevice(
      device,
      {
        yncaSubunitCache,
        probeMemory,
        systemLanguage: this.systemLanguage,
        // Group gate for the YNCA sweep: a disabled group's functions are never even fetched.
        isEntryEnabled: id => isGroupEnabled(id, this.config),
        log: this.log,
        once: this.saidOf(device.id),
        upsertObject: async (id, def, settle) => {
          if (!alive()) {
            return;
          }
          // Gate on the datapoint group: a switched-off group's objects are not created. The id is
          // "<deviceId>.<relativeId>"; groupOf reads the relative part.
          if (!isGroupEnabled(id.slice(id.indexOf(".") + 1), this.config)) {
            return;
          }
          if (def.type === "state") {
            const stateId = id.slice(id.indexOf(".") + 1);
            const desc = def.common.desc ?? explanation(stateId);
            def = {
              ...def,
              common: { ...def.common, name: qualifiedName(stateId, def.common.name), ...(desc ? { desc } : {}) },
            };
          }
          // A device whose object could not be read runs a read-in only because nothing was read — it never shrinks
          // what is stored (review 2026-10-05, A9).
          if (settle && !this.unreadDevices.has(device.id)) {
            // The completion of a read-in (installation, adapter or firmware update, receiver on): the
            // one moment a definition may lose something. A SHRINKING dropdown needs a clearing write
            // first — extendObject merges `common.states` key by key, so the old entries would survive
            // (#619) — and a datapoint without a list any more has its stored list cleared.
            if (def.type === "state") {
              await this.clearStaleStates(id, def.common.states ?? {});
            }
            await this.writePresented(id, def);
          } else {
            // Running: a read-in receiver keeps its tree (krobi 2026-10-02) — only what was learned is added.
            await this.writeLearned(id, def);
          }
          this.noteForm(device.id, id, def, settle === true);
          if (def.type === "state") {
            this.noteDatapointCreated(id);
          }
        },
        setStateAck: (id, value) => {
          if (!alive()) {
            return;
          }
          // Same group gate as upsertObject, so a switched-off group seeds no orphan value either.
          if (!isGroupEnabled(id.slice(id.indexOf(".") + 1), this.config)) {
            return;
          }
          const shown = this.volumeAsShown(id, value);
          if (this.formWaiting.has(id)) {
            // An open read-in keeps the stored form (Y-01); a value in the new one waits for the switched-on read.
            if (!this.formWaitingLogged.has(id)) {
              this.formWaitingLogged.add(id);
              this.log.debug(
                `${id}: value kept back — the datapoint keeps its stored form until the read-in completes`,
              );
            }
            return;
          }
          this.writeState(id, shown);
          // A model report also decides the device-class icon on the device node, and the display
          // name of a device that still shows its id placeholder or the adapter's own earlier label.
          if (id.endsWith(".info.model") && typeof value === "string" && value.length > 0) {
            const reporting = id.slice(0, id.indexOf("."));
            if (this.lastModel.get(reporting) !== value) {
              this.lastModel.set(reporting, value);
              if (this.profiles.get(reporting)?.noteModel(value) !== false) {
                this.persistDeviceNative(reporting, { model: value });
              }
              this.updateDeviceIcon(reporting, value);
              void this.updateDeviceLabel(reporting, value, LABEL_RANK.model);
              // YNCA reports the model in its sweep, AFTER the connect report — the id is decided
              // now. Only for a connected device: by then every transport of the attempt has told
              // its serial, so a model arriving early can never pass for "no serial".
              if (this.deviceConnected.get(reporting) === true) {
                void this.checkIdDecision(reporting);
              }
            }
          }
        },
        onDeviceName: name => {
          if (alive()) {
            void this.updateDeviceLabel(device.id, name, LABEL_RANK.deviceName);
          }
        },
        timers: {
          schedule: (handler, ms) => (this.unloading ? undefined : this.setTimeout(handler, ms)),
          cancel: handle => this.clearTimeout(handle),
        },
        registerPush: (ip, onPush, deviceId) =>
          pushReceiver.register(ip, onPush, deviceId, packet => this.recorders.get(device.id)?.event(packet)),
        recorder: this.recorders.get(device.id),
        confirmPress: id => {
          if (alive()) {
            void this.writeStateNow(`${device.id}.${id}`, false);
          }
        },
        pushActive: () => pushReceiver.isListening(),
        pushLiveness,
        firstReady: () => {
          const first = !this.readyShown.has(device.id);
          this.readyShown.add(device.id);
          return first;
        },
        scheduleKeepalive: (handler, ms) => {
          if (this.unloading) {
            return () => {};
          }
          const timer = this.setInterval(handler, ms);
          return () => {
            if (timer) {
              this.clearInterval(timer);
            }
          };
        },
        xmlPollIntervalMs: this.xmlPollIntervalMs(),
        writtenObjects: this.writtenObjectsOf(device.id),
        tree: {
          get: () => this.profiles.get(device.id)?.tree ?? emptyLearnedTree(),
          set: tree => this.profiles.get(device.id)?.setTree(tree),
        },
        adapterVersion: this.version,
        // From the one start-up read and what this run wrote since — never a database read.
        existing: id => {
          const object = this.known.get(`${device.id}.${id}`) as
            { type?: unknown; common?: Partial<ObjectDef["common"]> } | undefined;
          return typeof object?.type === "string" && object.common
            ? { type: object.type, common: object.common }
            : undefined;
        },
        settleTree: async built => {
          if (alive() && !this.unreadDevices.has(device.id)) {
            await this.settleDeviceTree(device.id, built);
          }
        },
        onTransports: names => {
          if (alive()) {
            this.setTransports(device.id, names);
          }
        },
        knownDeviceIps,
      },
      signal,
    );
  }

  /**
   * Route a state change to the supervisor of the device its id names (first segment); that
   * supervisor forwards it to its handle, which ignores its own acked echoes.
   *
   * @param id the full state id
   * @param state the new state (null when deleted)
   */
  private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
    const relative = stripNamespace(id, this.namespace);
    if (!state) {
      this.stateMirror.deleted(relative);
      return;
    }
    // Every change of the namespace — the adapter's own writes and a user's — keeps the mirror the
    // next write is judged against (writeStateNow).
    this.stateMirror.holds(relative, state.val, state.ack);
    // The adapter subscribes to its whole namespace, so every one of its own acked writes
    // comes back here too — during a sweep that is hundreds of events. Route by the id's
    // first segment instead of offering each one to every device in turn.
    const deviceId = relative.slice(0, relative.indexOf("."));
    const value = state.ack ? state.val : this.volumeAsDeviceScale(relative, state.val);
    if (value === null && state.val !== null) {
      this.log.debug(`${relative}: percent write "${String(state.val)}" is not a number — dropped`);
      return;
    }
    this.supervisorById.get(deviceId)?.handleStateChange(relative, state.ack, value);
  }

  /**
   * Short teardown; `callback()` comes AFTER the final writes — reporting "done" first loses them, the host tears the
   * process down once told (CLAUDE_CODING.md; audit 2026-09-29, E5).
   *
   * @param callback function to invoke once teardown is complete
   */
  private onUnload(callback: () => void): void {
    // A report still running ends here instead of working through the stop until the host kills the process after
    // stopTimeout (round 165, govee 2026-10-31).
    this.diagnostics.stop();
    void this.shutdown()
      .catch(() => {
        /* states DB already going down — nothing left to report to */
      })
      // The offline markers stand already, should the start take longer than the host waits (stopTimeout).
      .then(() => Promise.allSettled([this.startRun, ...this.deletesRunning]))
      .finally(() => {
        this.closed = true;
        callback();
      });
  }

  /** Close what runs and write the final markers — the way of the stop and of a start that failed (`failStart`). */
  private async shutdown(): Promise<void> {
    this.unloading = true;
    // A call still waiting for its place fails now instead of on a timer the stop clears.
    if (this.releaseHostHold) {
      this.releaseHostHold();
      this.keepLimitMemory();
    }
    this.clearTimeout(this.balanceTimer);
    this.clearTimeout(this.rediscoverTimer);
    // A search in flight is ended here: js-controller clears the adapter's timers on stop, so
    // its own settle timer never fires — in compact mode its sockets stayed bound and its promise
    // open until the host process restarted (audit 2026-09-29, E4). Open description fetches go
    // with it.
    for (const finish of [...this.searchesInFlight]) {
      finish();
    }
    for (const request of [...this.fetchesInFlight]) {
      request.destroy();
    }
    this.ssdpListener?.close();
    this.ssdpListener = undefined;
    this.pushReceiver?.close();
    for (const supervisor of this.supervisorById.values()) {
      supervisor.close();
    }
    // A stopped adapter talks to nothing, so no device may keep claiming to be connected —
    // that state paints the symbol on the device object (statusStates.onlineId), and the
    // instance-wide info.connection alone would leave every device green. The protocol
    // flags and the overview go with them; devicesTotal stays, how many devices there are
    // did not change.
    //
    // The callback goes LAST, after the writes: reporting "done" straight away loses them,
    // the host tears the process down as soon as it is told.
    // Through the mirror: a marker that already says so is not written again (audit 2026-09-29, E3).
    const writes: Promise<unknown>[] = [this.writeStateNow("info.connection", false)];
    for (const deviceId of this.deviceConnected.keys()) {
      this.deviceConnected.set(deviceId, false);
      writes.push(this.writeStateNow(`${deviceId}.info.connection`, false));
      // The protocol flags on the card go down with the connection — a stopped adapter
      // is connected over no protocol.
      for (const proto of TRANSPORT_IDS) {
        writes.push(this.writeStateNow(`${deviceId}.info.transports.${proto}`, false));
      }
    }
    writes.push(this.writeStateNow("info.devicesOnline", 0));
    writes.push(this.writeStateNow("info.devicesAllOnline", false));
    // A device patch still inside its coalescing window is written now — a timer on a stopped
    // adapter never fires, and the memory is what the next start rests on.
    for (const deviceId of [...this.pendingDevicePatches.keys()]) {
      writes.push(this.flushDevicePatch(deviceId));
    }
    await Promise.all(writes);
  }

  /** Leave the call windows for the next process of this instance — a file that cannot be written costs only them. */
  private keepLimitMemory(): void {
    try {
      saveLimitMemory(utils.getAbsoluteInstanceDataDir(this));
    } catch (e) {
      this.log.debug(`the call windows are not handed on to the next start (${errText(e)})`);
    }
  }

  /**
   * Auto-discovery at start: with nothing to run yet, scan the network now and return the finds;
   * with found or entered devices, return the found ones and leave the search to
   * the background (see discoverAdditionalDevices). XML/pre-2010 receivers do not answer SSDP
   * and never appear here.
   *
   * @param configuredCount how many devices are entered by hand
   * @param known the remembered devices the user did not delete (`loadRemembered` — the exclusion list rules over them
   *   too, not only over fresh finds: a delete whose store write failed would otherwise run again)
   * @returns the device records to run this session, and whether this start already searched the network (then no
   *   background search follows right behind it — review 2026-10-05, A57)
   */
  private async autoDiscover(
    configuredCount: number,
    known: readonly DeviceRecord[],
  ): Promise<{ devices: DeviceRecord[]; searched: boolean }> {
    if (known.length > 0 || configuredCount > 0) {
      // Found devices — and the entered ones — start NOW: the network search used to gate
      // every restart by its collect window although the devices were already known. It still
      // runs, in the background, to pick up newcomers and moved devices. Behind the running
      // devices on purpose: a find is read against the RUNNING set (an entered device's identity, its
      // offline state), and a search that ran before them would take a moved device for a
      // stranger and start it a second time.
      // Routine, so debug (see the configured-devices line in onReady): only a device that
      // answers earns an info line, its own "ready".
      this.log.debug(
        known.length > 0
          ? `connecting ${known.length} remembered device(s); the network search runs in the background`
          : "the network search runs in the background, behind the configured devices",
      );
      return { devices: [...known], searched: false };
    }
    this.log.info("auto-discovery via SSDP (older XML-only devices must be added manually)");
    const merged = await this.runDiscovery();
    // The line above announced the search at info — its result belongs at the same level, or
    // the log reads "still searching" for good (krobi 2026-09-22).
    this.log.info(
      merged.length > 0
        ? `network search finished — found ${merged.length} device(s)`
        : "network search finished — no Yamaha device answered (older XML-only devices must be added by hand)",
    );
    return { devices: merged, searched: true };
  }

  /**
   * Search the network and absorb what it found (`absorbFinds`). Shared by the blocking
   * first-setup path and the background search.
   *
   * @returns the device records the search established
   */
  private async runDiscovery(): Promise<DeviceRecord[]> {
    const found = await this.searchNetwork();
    return this.serializedMerge(() => this.absorbFinds(found));
  }

  /**
   * Search the network — the half of a discovery that may run while a merge is in flight.
   *
   * @returns what answered
   */
  private async searchNetwork(): Promise<DiscoveredDevice[]> {
    // Every search counts against the throttle, whoever asked for it — otherwise the first
    // offline device would fire another one right behind the start-up search.
    this.lastRediscovery = Date.now();
    let found: DiscoveredDevice[] = [];
    try {
      found = await discoverYamaha({
        search: (target, ms) => this.network.search(target, ms),
        fetch: url => this.network.fetch(url),
        log: this.log,
      });
      this.searchOnce.recovered("search.scan", "the network search works");
    } catch (e) {
      this.searchOnce.report("search.scan", `auto-discovery scan failed, using the remembered devices: ${errText(e)}`);
    }
    return found;
  }

  /**
   * The model the profile remembers for a running device — a seam for the tests.
   *
   * @param deviceId the id-safe device id
   * @returns the model name, or undefined
   */
  private rememberedModelOf(deviceId: string): string | undefined {
    return this.profiles.get(deviceId)?.model();
  }

  /**
   * The one migrated device a stranger of this model may be: asked and silent at its address, without a
   * learned identity, and the only such one. A migrated row is the single device of the previous adapter — the
   * model is proof enough there. Two of them are none (nothing says which one moved), and a
   * discovered device never qualifies: it carries its identity from its first search on.
   *
   * @param model the model the find advertises
   * @param answers what the devices asked for this find's sake said (`askAtOldAddresses`)
   * @returns the orphan, or undefined
   */
  private orphanOfModel(model: string | undefined, answers: ReadonlyMap<string, boolean>): DeviceRecord | undefined {
    if (!model) {
      return undefined;
    }
    const orphans = [...this.deviceRecords.values()].filter(
      record =>
        record.source === "migrated" &&
        !record.identity &&
        // Proven gone, not assumed from "not connected": a row between two attempts may be back already.
        answers.get(record.id) === false &&
        this.rememberedModelOf(record.id) === model,
    );
    if (orphans.length !== 1) {
      if (orphans.length > 1) {
        this.log.debug(
          `${orphans.length} migrated ${model} devices are offline without identity — a find cannot be assigned to one of them`,
        );
      }
      return undefined;
    }
    return orphans[0];
  }

  /**
   * Ask the running devices a find could be, whether they still answer at their own address. A find that tells no serial
   * is one of them moved, or another receiver of the same model — nothing in the find says which. Only a device without
   * identity is asked, and only when a stranger shows up that it could be. Asked before the ids are decided
   * ({@link inIdOrder}): an answer may take seconds.
   *
   * @param found what the network answered
   * @returns per asked device whether it answered
   */
  private async askAtOldAddresses(found: readonly DiscoveredDevice[]): Promise<Map<string, boolean>> {
    const running = [...this.deviceRecords.values()];
    const at = (record: DeviceRecord): boolean =>
      found.some(find => find.ip === record.ip || find.ip === this.resolvedHosts.get(record.id));
    const { excluded } = await this.stores.read();
    const strangers = found.filter(
      find => !this.knownDeviceIps.has(find.ip) && !isExcluded([], excluded, { ...find, id: "" }),
    );
    const asked = running.filter(
      record =>
        record.source !== "manual" &&
        !record.identity &&
        !at(record) &&
        strangers.some(
          find =>
            couldBe(record, find) ||
            (record.source === "migrated" &&
              find.model !== undefined &&
              this.rememberedModelOf(record.id) === find.model),
        ),
    );
    const answers = await Promise.all(asked.map(async ({ id }) => [id, await this.answersAtItsAddress(id)] as const));
    return new Map(answers);
  }

  /**
   * Whether a running device answers at its address now. A connection attempt that takes longer than the cap is talking
   * to its device — an address nobody answers at ends an attempt within its connect timeouts.
   *
   * @param deviceId the device
   * @returns whether it answers
   */
  private async answersAtItsAddress(deviceId: string): Promise<boolean> {
    let cap: ioBroker.Timeout | undefined;
    const capped = new Promise<boolean>(resolve => {
      cap = this.setTimeout(() => resolve(true), REMOVE_SETTLE_CAP_MS);
    });
    try {
      return await Promise.race([this.supervisorById.get(deviceId)?.answers() ?? false, capped]);
    } finally {
      this.clearTimeout(cap);
    }
  }

  /**
   * Merge what a search (or a single NOTIFY probe) found with the remembered devices, keep the
   * user's decisions in force, persist the result, and hand back what the running set has to
   * be reconciled with. The one path for every find, however it arrived.
   *
   * Against the RUNNING set the finds are read three ways: a find at an entered device's own address
   * teaches that device its identity; a find whose identity is a MIGRATED device's, at another
   * address, is that device moved (it follows the receiver — nobody typed its address); a find whose
   * identity is a MANUAL device's, elsewhere, is said once and left alone (the typed address is
   * what the user wants). A stranger of a model a silent, identity-less migrated device remembers
   * is that device too, when it is the only such one (`orphanOfModel`).
   *
   * @param found what the network answered
   * @returns the records to reconcile: new/remembered discovered devices, plus moved migrated devices
   */
  private async absorbFinds(found: readonly DiscoveredDevice[]): Promise<DeviceRecord[]> {
    const answers = await this.askAtOldAddresses(found);
    if (this.unloading) {
      return []; // the question outlived the adapter — a closed connection's silence proves nothing
    }
    const answering = new Set([...answers].filter(([, there]) => there).map(([id]) => id));
    const running = [...this.deviceRecords.values()];
    // Whether a record sits at an address — its typed one, or what its typed hostname resolves to.
    const at = (record: DeviceRecord, ip: string): boolean =>
      record.ip === ip || this.resolvedHosts.get(record.id) === ip;
    for (const device of found) {
      const own = running.find(record => record.source !== "discovered" && at(record, device.ip));
      if (own && device.identity) {
        this.learnIdentity(own.id, device.identity);
      }
    }
    // Devices the user deleted from the card list stay out — otherwise the next search simply
    // undoes the delete: by id (the plain list), by identity or by the address they were deleted
    // at (`excluded.json`), and — for a delete that happened while THIS search was running — by
    // the session's `removed` set. So do the ones entered by hand: a receiver the
    // user gave a fixed address and entered by hand would otherwise come back as a SECOND card,
    // and the store would carry the found address back over the typed one (`mergeDiscovered`
    // updates a known id's address). Both the id and the address are matched — the search reads
    // the name off the device, the user typed their own, so the same receiver can carry two ids.
    const manual = this.enteredDevices();
    const manualIds = new Set(manual.map(device => device.id));
    const manualIps = new Set(manual.flatMap(device => [device.ip, this.resolvedHosts.get(device.id) ?? device.ip]));
    // A device deleted under 2.x is on the plain list by the id 2.x derived from its advertised
    // name — a find gets its id by the 3.0.0 rule now, so that one is checked too.
    const legacyIdAt = new Map(found.map(find => [find.ip, sanitizeId(find.name || find.ip)]));
    const moved: DeviceRecord[] = [];
    let kept: DeviceRecord[] = [];
    // ONE step on the stores: the merge is computed on what they hold at that moment and written in the same step — a
    // delete in the device manager can no longer fall between this read and this write and come back with it (review
    // 2026-10-05, A31). The owner writes nothing unchanged (a search repeats every five minutes while a device is off)
    // and nothing over a file it could not read (A2).
    // A find at an entered device's address that tells no identity is that device: by its name it would pass for a found
    // twin of the same model and take that one's record along when it is sorted out below.
    const strangers = found.filter(find => find.identity !== undefined || !manualIps.has(find.ip));
    const absorb = (taken: ReadonlySet<string>): Promise<unknown> =>
      this.stores.update(now => {
        // What this run already runs from a search is remembered too, also while the store cannot be read or after a write
        // failed — otherwise the next search gave the running device a second id: a second tree at the same address.
        const runningFound = running
          .filter(record => record.source === "discovered" && !now.discovered.some(known => known.id === record.id))
          .map(({ source: _source, ...record }) => record);
        const known = [...now.discovered, ...runningFound];
        // A deleted device that announces itself is out before the merge: it would take another one's record along.
        const admitted = strangers.filter(find => !isExcluded([], now.excluded, { ...find, id: "" }));
        const merged = mergeDiscovered(
          known,
          admitted,
          (dropped, takenId) =>
            this.warnSearchOnce(
              `collision|${dropped}|${takenId}`,
              `discovered device "${dropped}" skipped — its address belongs to device "${takenId}"`,
            ),
          taken,
          answering,
        );
        // While an exclusion list cannot be read, a find the store does not remember yet may be a device the user deleted
        // — nothing new is taken until the list reads again (review 2026-10-05, A28).
        const exclusionsRead = !now.unreadable.has("excluded") && !now.unreadable.has("ignored");
        kept = merged.filter(device => {
          const legacyId = legacyIdAt.get(device.ip);
          if (
            this.removed.has(device.id) ||
            isExcluded(now.ignored, now.excluded, device) ||
            (legacyId !== undefined && legacyId !== device.id && now.ignored.includes(legacyId)) ||
            manualIds.has(device.id) ||
            manualIps.has(device.ip)
          ) {
            return false;
          }
          const twin = running.find(
            record => record.source !== "discovered" && sameDevice(record.identity, device.identity),
          );
          if (twin) {
            if (at(twin, device.ip)) {
              return false;
            }
            if (twin.source === "migrated") {
              moved.push({
                ...twin,
                ip: device.ip,
                identity: mergeIdentity(twin.identity, device.identity),
                services: device.services,
              });
              return false;
            }
            if (this.warnedElsewhere.get(twin.id) !== device.ip) {
              this.warnedElsewhere.set(twin.id, device.ip);
              this.log.warn(
                `${twin.id}: the device answers at ${device.ip} now, it was entered at ${twin.ip} — it stays at the typed address; edit the card to move it`,
              );
            }
            return false;
          }
          if (!known.some(record => record.id === device.id)) {
            const orphan = this.orphanOfModel(found.find(find => find.ip === device.ip)?.model, answers);
            if (orphan) {
              moved.push({ ...orphan, ip: device.ip, identity: device.identity, services: device.services });
              return false;
            }
            if (!exclusionsRead) {
              return false;
            }
          }
          return true;
        });
        return { discovered: kept };
      });
    await this.inIdOrder(async () => {
      let taken: ReadonlySet<string>;
      try {
        taken = await this.idsTakenForNewDevice();
      } catch (e) {
        // A find runs also while the device objects cannot be read — it is only not remembered (see device-stores.ts).
        this.log.debug(`the ids in use cannot be read (${errText(e)}) — the running devices count`);
        taken = new Set([...manualIds, ...this.deviceRecords.keys()]);
      }
      await absorb(taken);
    });
    // Two finds that both claim ONE migrated device (a mixed identity, or two devices of the orphan's
    // model): moving it to either would rewrite its address on every search, alternating. Nothing
    // moves until the finds say which one it is (audit 2026-09-24, A17).
    const claims = new Map<string, number>();
    for (const record of moved) {
      claims.set(record.id, (claims.get(record.id) ?? 0) + 1);
    }
    const ambiguous = [...claims].filter(([, count]) => count > 1).map(([id]) => id);
    for (const id of ambiguous) {
      this.log.debug(`${id}: ${claims.get(id)} devices answer for it — not moved`);
    }
    const unambiguous = moved.filter(record => !ambiguous.includes(record.id));
    // Stamped HERE, for both callers: onReady unions the result with the entered devices and stamps
    // again (harmless), the background search hands its result straight to startDevice — and a
    // record without the stamp is one the rediscovery never searches for after it moved.
    return [...kept.map(device => ({ ...device, source: "discovered" as const })), ...unambiguous];
  }

  /**
   * The memory of what was said about a device — the same one for each of its connections, until it is deleted.
   *
   * @param deviceId the id-safe device id
   * @returns the device's memory
   */
  private saidOf(deviceId: string): LogOnce {
    const said = this.saidOnce.get(deviceId) ?? logOnceOn(this.log);
    this.saidOnce.set(deviceId, said);
    return said;
  }

  /**
   * Warn about a search problem once per key, then only at debug — see `searchOnce`.
   *
   * @param key what identifies the problem
   * @param message the line
   */
  private warnSearchOnce(key: string, message: string): void {
    this.searchOnce.report(`search.${key}`, message, { kind: key });
  }

  /**
   * Load a device's capability profile — the one persisted memory of what the device told us
   * (probe memory, YNCA subunit snapshot, learned tree) — from the profile file in the instance data
   * directory, wrapped so every change persists back there through the coalescing writer. What the adapter
   * learned is run state, not a property of the device, so it stays out of the device object (fleet standard
   * „Inventar-Abzug“ point 4, krobi 2026-11-10 14:34). A profile an earlier version left at the device object is
   * taken over while the file holds none for the device.
   *
   * A profile whose device object or file could not be read is used in memory and never persisted: written, the empty
   * profile would replace what the device was taught — the learned tree, the ownership, the settled version (review
   * 2026-10-05, A9).
   *
   * @param deviceId the id-safe device id
   * @param stored the device object as the setup read it; read here when not given
   * @returns the per-device profile store
   */
  private async loadDeviceProfile(deviceId: string, stored?: StoredDevice): Promise<DeviceProfileStore> {
    const { object, readable } = stored ?? (await this.storedDevice(deviceId));
    if (!readable) {
      this.unreadDevices.add(deviceId);
    }
    const profiles = this.readProfiles();
    const store = new DeviceProfileStore(
      deviceId,
      object?.native,
      {
        adapterVersion: this.version ?? "",
        now: () => new Date().toISOString(),
        persist: (profile, clearNative) =>
          readable && profiles
            ? this.persistDeviceProfile(deviceId, profile, clearNative)
            : this.log.debug(
                `${deviceId}: profile not stored — its device object could not be read or the profile file is unusable`,
              ),
        log: message => this.log.debug(message),
      },
      profileText(profiles, deviceId),
    );
    this.profiles.set(deviceId, store);
    return store;
  }

  /**
   * Whether the device that owns a datapoint presents its volume in percent.
   *
   * @param id a `<deviceId>.<relativeId>` state or object id
   * @returns true when that device's volume datapoints read 0…100 %
   */
  private percentFor(id: string): boolean {
    return this.volumePercent.get(id.slice(0, id.indexOf("."))) === true;
  }

  /**
   * Turn percent presentation on or off for ONE device, at once.
   *
   * Called from the device manager, which runs inside this process — the user's own change of the
   * datapoint's form. The datapoint is rebuilt before its value follows: a value written against the
   * old definition is out of range and the js-controller logs it on every refresh.
   *
   * @param deviceId the id-safe device id
   * @param on whether its volume datapoints should read 0…100 %
   */
  public async setVolumePercent(deviceId: string, on: boolean): Promise<void> {
    if (this.volumePercent.get(deviceId) === on) {
      return;
    }
    this.volumePercent.set(deviceId, on);
    await this.writeDeviceObject(deviceId, { native: { volumeAsPercent: on } });
    for (const [id, def] of this.volume.definitionsOf(deviceId)) {
      await this.writePresented(id, def);
      const state = await this.getStateAsync(id);
      // Judged AFTER the read: a report that arrived meanwhile is the value to convert (review 2026-10-05, A34).
      const value = this.volume.standing(id, on, state?.val);
      if (value !== undefined) {
        this.writeState(id, value);
      }
    }
  }

  /**
   * Note whether a datapoint's value has to wait for its new form: while the device's read-in is open, a stored object
   * whose form differs from the built one gets no value (see {@link formDiffers}); the completion gives it its form.
   *
   * @param deviceId the device
   * @param id the full object id
   * @param def the definition the transports built
   * @param settled whether this write completed the read-in
   */
  private noteForm(deviceId: string, id: string, def: ObjectDef, settled: boolean): void {
    const open = this.profiles.get(deviceId)?.tree?.settledVersion !== this.version;
    const stored = (this.known.get(id) as { common?: Record<string, unknown> } | undefined)?.common;
    if (!settled && open && def.type === "state" && formDiffers(stored, this.presentVolume(id, def).common)) {
      this.formWaiting.add(id);
      return;
    }
    this.formWaiting.delete(id);
    this.formWaitingLogged.delete(id);
  }

  /**
   * Add what a transport learned to a datapoint — never take anything away (krobi 2026-10-02: a receiver
   * that was read in keeps its tree; only the completion of a read-in may shrink it). A new object is written
   * as built. An existing state keeps its type, unit, write flag, names and bounds; it only gains the
   * dropdown entries and the bounds it did not have — and, for a list of names the user gives in the receiver
   * (`liveLabels`), the new labels of its existing entries. A transport that drops or comes back therefore changes
   * nothing, and an incomplete definition (a standby answer, a transport without the list) clears nothing.
   *
   * @param id the full object id (`<deviceId>.<relativeId>`)
   * @param def the definition the transports built
   */
  private async writeLearned(id: string, def: ObjectDef): Promise<void> {
    const stored = this.known.get(id) as { type?: unknown; common?: Record<string, unknown> } | undefined;
    if (!stored?.common) {
      await this.writePresented(id, def);
      return;
    }
    const common: Record<string, unknown> = {};
    // An explanation the object does not carry yet is added — it changes nothing about the datapoint's form (a
    // folder the device header created first gets the one its transports declare).
    if (stored.common.desc === undefined && def.common.desc !== undefined) {
      common.desc = def.common.desc;
    }
    if (def.type !== "state" || stored.type !== "state") {
      if (Object.keys(common).length > 0) {
        await this.writeObject(id, { common });
      }
      return;
    }
    const written = withValueLabels(
      id.slice(id.indexOf(".") + 1),
      this.presentVolume(id, def),
      this.systemLanguage ?? "en",
    );
    const before = stored.common.states;
    const kept = before !== null && typeof before === "object" ? (before as Record<string, string>) : {};
    // New keys are added. For a list whose labels are names the user gives in the receiver (inputs, scenes, sound
    // programs — `liveLabels`), an existing key also takes its new label: a renamed input reaches the dropdown while the
    // adapter runs (krobi 2026-10-05). Never a key removed: Y-01 forbids deleting and emptying, not renaming.
    const added = Object.fromEntries(
      Object.entries(written.common.states ?? {}).filter(
        ([key, label]) => !Object.hasOwn(kept, key) || (def.liveLabels === true && kept[key] !== label),
      ),
    );
    if (Object.keys(added).length > 0) {
      common.states = added;
      this.storedStates.set(id, { ...kept, ...added });
    }
    for (const field of BOUND_FIELDS) {
      if (stored.common[field] === undefined && written.common[field] !== undefined) {
        common[field] = written.common[field];
      }
    }
    if (Object.keys(common).length === 0) {
      return;
    }
    await this.writeObject(id, { common });
    this.storedBounds.set(id, boundsOfCommon({ ...stored.common, ...common }));
  }

  /**
   * Whether a state is one only the adapter writes (`common.write: false`) — judged on the object store,
   * in memory; a writable state keeps the database compare, which also corrects a lost user command.
   *
   * @param id the namespace-relative object id
   * @returns true for a known read-only state
   */
  private isReadOnlyState(id: string): boolean {
    const stored = this.known.get(id) as { type?: unknown; common?: { write?: unknown } } | undefined;
    return stored?.type === "state" && stored.common?.write === false;
  }

  /**
   * Write one object definition through the percent presentation — shared by the upsert funnel
   * and the live switch, so both produce exactly the same object.
   *
   * @param id the full object id
   * @param def the definition the coordinator produced
   */
  private async writePresented(id: string, def: ObjectDef): Promise<void> {
    // The value words in the system language, after the owner is chosen — one table for every transport.
    const written = withValueLabels(
      id.slice(id.indexOf(".") + 1),
      this.presentVolume(id, def),
      this.systemLanguage ?? "en",
    );
    if (written.type === "state") {
      await this.clearStaleBounds(id, written.common);
    }
    await this.writeObject(id, { type: written.type, common: written.common, native: {} });
  }

  /**
   * The object definition to write for a datapoint, once percent mode has had its say (see {@link VolumePresentation}).
   *
   * @param id the full object id
   * @param def the definition the coordinator produced
   * @returns the definition to write
   */
  private presentVolume(id: string, def: ObjectDef): ObjectDef {
    return this.volume.present(id, def);
  }

  /**
   * A device value on its way into a datapoint, converted when that datapoint is in percent.
   *
   * @param id the full state id
   * @param value the value the transport reported, on the device's own scale
   * @returns the value to store
   */
  private volumeAsShown(id: string, value: boolean | number | string | null): boolean | number | string | null {
    return this.volume.shown(id, value);
  }

  /**
   * A user's write on its way out, converted back to the scale the device expects.
   *
   * @param relativeId the state id without the namespace
   * @param value the value the user wrote
   * @returns the value to hand to the device's supervisor
   */
  private volumeAsDeviceScale(relativeId: string, value: ioBroker.StateValue): ioBroker.StateValue {
    return this.volume.toDevice(relativeId, value);
  }

  /**
   * The XML/YNC poll interval in milliseconds, from `config.xmlPollInterval`
   * (seconds, default 60).
   *
   * @returns the interval in ms
   */
  private xmlPollIntervalMs(): number {
    const seconds = Number(this.config.xmlPollInterval);
    return (Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1000;
  }
}

if (require.main !== module) {
  // Export the constructor in compact mode; the class rides on the factory for the tests (an `export` keyword next to
  // `module.exports` makes esbuild warn commonjs-variable-in-esm)
  module.exports = Object.assign((options: Partial<utils.AdapterOptions> | undefined) => new Yamaha(options), {
    Yamaha,
  });
} else {
  // Start the instance directly
  (() => new Yamaha())();
}
