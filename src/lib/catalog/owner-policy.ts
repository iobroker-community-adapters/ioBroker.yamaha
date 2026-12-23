import { ZONE_PREFIX } from "./zones";
/**
 * The transports the adapter speaks — the one list (review 2026-10-05, E: it stood four times). Ordered
 * most-modern-first, which is the default ownership rank: when several protocols can do the same, the most modern
 * one serves it (krobi). YXC is push + structured JSON, YNCA the text-poll base, XML the pre-2010 fallback.
 */
export const TRANSPORTS = ["yxc", "ynca", "xml"] as const;

/** One of the {@link TRANSPORTS}. */
export type Transport = (typeof TRANSPORTS)[number];

/**
 * Whether a value (untrusted storage, a request) names a transport.
 *
 * @param value the value
 * @returns true for one of the {@link TRANSPORTS}
 */
export function isTransport(value: unknown): value is Transport {
  return (TRANSPORTS as readonly unknown[]).includes(value);
}

/** Ownership preference by modernity — see {@link TRANSPORTS}. */
const MODERNITY: readonly Transport[] = TRANSPORTS;

/**
 * The wire vocabulary a transport's dropdown VALUES are spelled in. YNCA and the XML API share the
 * classic spelling — the RX-V6A harvest lists the same 27 main-zone / 20 zone-2 inputs over both,
 * and every INP value of Yamaha's 21 official YNCA lists is a verbatim XML `Param` of the six XML
 * input lists (analysis 2026-09-08). MusicCast has its own ids ("hdmi1", "net_radio").
 * A declared list may replace a union only on a datapoint whose owner WRITES the same vocabulary:
 * a MusicCast list on a YNCA-owned input would offer values the write path cannot send.
 */
export const STATES_VOCABULARY: Readonly<Record<Transport, "classic" | "musiccast">> = {
  ynca: "classic",
  xml: "classic",
  yxc: "musiccast",
};

/**
 * Per-capability ownership preference that OVERRIDES pure modernity — from the capability
 * census of 2026-08-11 (§3). These are the shared keys
 * where YXC is present but NOT equivalent: wrong scale, read-only, or a poorer type. Each list
 * is the preferred owner order for that key; the first present transport wins.
 *
 * Exported for the guard test that pins the table's SIZE and keys: removing one override
 * (2.8.0 removed `volume`) must be a deliberate, visible edit, not a silent side effect of
 * a neighbouring change.
 */
export const OWNER_OVERRIDES: Record<string, readonly Transport[]> = {
  // `volume` deliberately has NO override any more (2026-09-11). The census §3a entry read
  // MusicCast's raw 0..161 step count and concluded YNCA/XML were the better owners because they
  // speak decibels. That measured the wrong thing: MusicCast is the ONLY transport that can report
  // what the receiver actually DISPLAYS (`actual_volume`), so for this datapoint it is the richer
  // one, not the poorer. The old override also failed at its own goal — where YNCA does not serve
  // a zone it fell through to MusicCast anyway, leaving one device carrying decibels in main and
  // a raw step count in zone 3 (measured on the RX-A2070 fixture). Plain modernity is correct here.
  // §3c write loss — YXC is read-only for these, YNCA (and often XML) is writable.
  "advanced.maxVolume": ["ynca", "xml", "yxc"],
  // Same class (audit 2026-09-24, C20): MusicCast reports the third HDMI output and the speaker
  // pattern in getFuncStatus (RX-A3080 capture) but has no documented setter for HDMI OUT 3;
  // YNCA's HDMIOUT3 and SPPATTERN are writable. By modernity MusicCast took both read-only.
  "hdmi.out3": ["ynca", "yxc"],
  "advanced.speakers.pattern": ["ynca", "yxc"],
  // §3c write loss on the unified player block (v2.0.0): YXC reads playback/repeat/shuffle and
  // sets repeat/shuffle directly only from API 1.19 and only on the network player (setRepeat/
  // setShuffle, audit 2026-09-29, C37) — never playback, never a CD; YNCA sets all three on every
  // source. Zone mirrors collapse to the same template, so this covers multiroom.zoneN.player.* too.
  "player.playback": ["ynca", "yxc"],
  "player.repeat": ["ynca", "yxc"],
  "player.shuffle": ["ynca", "yxc"],
  // §3a scale conflict, second case (audit 2026-09-06): MusicCast counts the tone controls in
  // half-decibels (−12…+12 in 25 steps over the same range the YNCA spec calls −6…+6 dB in 25
  // steps of 0.5, measured across 19 device captures). Both scales are correct for their own
  // protocol, but only one of them is decibels — so the documented dB scale wins wherever it is
  // present (unlike `volume`, which MusicCast owns by modernity since 2.8.0). Since 2026-10-05 MusicCast shows bass
  // and treble in decibels too (its half-decibel steps halved, `yxc/catalog.ts` `halfDb`); the order stays, so an
  // existing receiver keeps its owner. The subwoofer trim keeps MusicCast's device steps (no documented step size).
  "sound.bass": ["ynca", "xml", "yxc"],
  "sound.treble": ["ynca", "xml", "yxc"],
  // YNCA joined this key with the 2026-09-06 catalog wave (MAIN:SWFRTRIM, wire form `0.0`/`3.0`);
  // it is the documented-decibel side, so it goes in front — without it MusicCast would have won
  // back the very scale conflict this override exists to prevent, on every YNCA+MusicCast receiver.
  "sound.subwooferTrim": ["ynca", "xml", "yxc"],
  // MusicCast writes these three since 2026-09-24 (C8), through setters no specification names
  // (aiomusiccast/Home Assistant); YNCA's are documented, report a change at once over the held
  // connection, and speak the classic vocabulary every existing script writes.
  "sound.extraBass": ["ynca", "xml", "yxc"],
  "sound.adaptiveDrc": ["ynca", "xml", "yxc"],
  "sound.surroundDecoder": ["ynca", "yxc"],
  // Surround:AI joined MusicCast on 2026-09-09 (the RX-A3080 declares `surround_ai` and reports it
  // in getStatus); it writes it since 3.5.0, through a setter only Yamaha's own app names. YNCA's documented switch
  // stays in front, so an existing receiver keeps its owner.
  "sound.surroundAI": ["ynca", "yxc"],
  // Same class (audit 2026-09-29, B8): MusicCast reports `contents_display`, its setter is known from the app
  // alone; the RX-A850 list declares YNCA's CONTENTSDISP writable, six desc.xml the XML one (D15).
  "sound.contentsDisplay": ["ynca", "xml", "yxc"],
  // YNCA's DTSDIALOGUECONTROL is read-only in every official list; MusicCast writes it (YXC Basic),
  // and so does XML where desc.xml declares it (RX-A2060, TSR-5810 — D15).
  "sound.dtsDialogueControl": ["yxc", "xml", "ynca"],
  // `sound.dialogueLift` left this table on 2026-09-24: MusicCast writes it now (YXC Basic §5.17)
  // with the device's declared range, so it is no longer the poorer transport (C8).
  // Write-proof beats modernity rank for the scene TRIGGER (#615): YXC declares the
  // recall endpoint per zone (device-verified), XML declares the write value in its
  // Scene_Sel_Item list — but YNCA's claim rests on the scene NAMES being readable,
  // and the 2012 generation (RX-V473/V475) answers the YNCA scene put with
  // @RESTRICTED (ynca-python PRACTICALITIES). The proven writers go first.
  "scene.recall": ["yxc", "xml", "ynca"],
  // The scene LIST is presentation: number + title per slot. MusicCast knows the slot
  // COUNT but no titles; XML declares the titles per zone, YNCA the main zone's names.
  // By modernity MusicCast would own it and — connecting in seconds while the YNCA
  // names ride a 19 s sweep — publish a title-less list on the first contact that then
  // stands until the next restart. The title sources come first; a MusicCast-only
  // device still owns its list alone.
  "scene.list": ["xml", "ynca", "yxc"],
  // input / soundProgram: every transport carries a device list today (XML `Input_Sel_Item` and
  // desc.xml, MusicCast `input_list`/`sound_program_list`, the YNCA candidates narrowed by the
  // probe), so the census's "richness loss" (§3d) is no longer the reason. YNCA stays in front
  // because it REPORTS a switch instantly over its held connection (XML polls) and because its
  // spelling is what every existing script writes ("HDMI1", not "hdmi1"). The device's own list
  // still reaches the dropdown: the coordinator adopts a declared list on the YNCA-owned
  // datapoint (#619), from XML directly and from MusicCast through the evidenced dictionary.
  input: ["ynca", "yxc", "xml"],
  soundProgram: ["ynca", "yxc", "xml"],
  sleep: ["ynca", "xml", "yxc"],
  "tuner.band": ["ynca", "yxc", "xml"],
  // Every protocol builds the model and the firmware from one definition (catalog/info-objects.ts) since the
  // review of 2026-10-05 (A5): before, only YNCA did, and a device without YNCA showed no model and no firmware.
  // YNCA stays in front so an installation keeps the values it showed — its firmware reads "1.10/2.40", where
  // MusicCast reports "2.40" — and MusicCast comes before XML by modernity.
  "info.model": ["ynca", "yxc", "xml"],
  "info.firmware": ["ynca", "yxc", "xml"],
};

/**
 * Per-transport state-id → canonical capability key, for the ids that drift between transports
 * (census §3f, verified against the catalogs). The canonical key is the census left column; the
 * transports not listed already use the canonical id. Zone prefixes are stripped separately.
 */
export const ID_DRIFT: Partial<Record<Transport, Readonly<Record<string, string>>>> = {
  yxc: { subwooferVolume: "sound.subwooferTrim" },
  xml: { hdmiOut1: "hdmi.out1", hdmiOut2: "hdmi.out2" },
};

/**
 * The transport-neutral capability key for a transport's state id: strip a `multiroom.zone2/3/4.` prefix
 * to the per-zone template, then resolve any id drift to the canonical key. Two transports that
 * express the same capability under different ids therefore map to the same key.
 *
 * @param transport the transport the state id comes from
 * @param stateId the transport's own state id (may carry a zone prefix)
 * @returns the canonical capability key
 */
export function capabilityKeyOf(transport: Transport, stateId: string): string {
  const template = stateId.replace(ZONE_PREFIX, "");
  return ID_DRIFT[transport]?.[template] ?? template;
}

/**
 * The drift-resolved, transport-neutral OBJECT id — like {@link capabilityKeyOf} but KEEPS the
 * zone prefix. capabilityKeyOf drops the zone to decide ownership per template; canonicalIdOf
 * keeps it to place the per-zone node in the unified tree. Two transports' zoned ids for the
 * same capability therefore collapse to one node id.
 *
 * @param transport the transport the state id comes from
 * @param stateId the transport's own state id
 * @returns the canonical object id (zone prefix kept, drift resolved)
 */
export function canonicalIdOf(transport: Transport, stateId: string): string {
  const zone = ZONE_PREFIX.exec(stateId)?.[0] ?? "";
  const template = stateId.slice(zone.length);
  return zone + (ID_DRIFT[transport]?.[template] ?? template);
}

/**
 * Whether a write to a capability belongs to its owner alone and never falls back to another transport (Y-04): the
 * on-screen menu (`player.browse.*`) and the remote keys (`remote.*`, in every zone). Another transport's menu is not
 * the one on screen — its states are filtered as a non-owner's, so a line it selected or a key it pressed acted on a
 * window the user never saw (review 2026-10-05, SHARED report).
 *
 * @param key the transport-neutral capability key ({@link capabilityKeyOf})
 * @returns true when only the owner may carry the write
 */
export function ownerOnlyWrite(key: string): boolean {
  return key.startsWith("player.browse.") || key === "remote" || key.startsWith("remote.");
}

/**
 * Decide which transport owns a capability, given the transports that actually offer it on
 * this device. Default is the most modern; a census-driven override wins where the modern
 * transport would be lossy. An override that lists none of the present candidates falls back
 * to modernity, so any non-empty candidate set resolves.
 *
 * A transport that could not PROVE it serves the capability is only chosen when no proven
 * candidate exists — a proof beats both the modernity rank and an override. That is what keeps
 * a receiver in standby whose YNCA menus are not proven yet from displacing the XML driver that
 * answered a real `List_Info` (#613, audit 2026-09-06); once the proof comes, the transport
 * re-publishes its claim without the mark and the device handle hands the key over — once, and
 * remembered in the device's learned tree.
 *
 * @param key the transport-neutral capability key (the unified state id)
 * @param candidates the present transports that offer this key (non-empty)
 * @param unproven the candidates claiming the key without a proof
 * @returns the owning transport
 */
export function pickOwner(key: string, candidates: readonly Transport[], unproven?: ReadonlySet<Transport>): Transport {
  const proven = unproven ? candidates.filter(t => !unproven.has(t)) : candidates;
  // Only when NOBODY proved it does an unproven claim get the capability — otherwise the
  // datapoint would vanish from a device where just one transport can serve it at all.
  const pool = proven.length > 0 ? proven : candidates;
  const preference = OWNER_OVERRIDES[key] ?? MODERNITY;
  // The MODERNITY fallback is defence for a FUTURE override: every entry in the
  // current table lists at least two transports, so an override can never miss all
  // present candidates while more than one is present — today it is unobservable.
  const owner = preference.find(t => pool.includes(t)) ?? MODERNITY.find(t => pool.includes(t));
  return owner ?? pool[0];
}

/**
 * Transports in the order the owner policy prefers them for a capability.
 *
 * @param key the capability key
 * @param candidates the transports to order
 * @param unproven the candidates that claim without a proof
 * @returns the candidates, most preferred first
 */
export function rankOf(key: string, candidates: readonly Transport[], unproven?: ReadonlySet<Transport>): Transport[] {
  const rest = [...candidates];
  const ranked: Transport[] = [];
  while (rest.length > 0) {
    const next = pickOwner(key, rest, unproven);
    ranked.push(next);
    rest.splice(rest.indexOf(next), 1);
  }
  return ranked;
}
