import { tName, type I18nKey } from "../i18n";
import { TRANSPORT_LABELS } from "../ready-line";
import { ZONE_PREFIX } from "./zones";

/**
 * The explanation of a datapoint that more than one protocol builds, or that is built without a catalog entry — one
 * sentence per id, the zone folder left out: a zone's datapoint is explained like the main zone's. Everything a single
 * catalog owns carries its `descKey` there.
 */
const EXPLANATIONS: Readonly<Record<string, I18nKey>> = {
  power: "explainPower",
  mute: "explainMute",
  volumeUp: "explainVolumeUp",
  volumeDown: "explainVolumeDown",
  input: "explainInput",
  "info.devicesTotal": "explainDevicesTotal",
  "info.devicesOnline": "explainDevicesOnline",
  "info.devicesAllOnline": "explainAllDevicesOnline",
  "info.model": "explainModel",
  "info.ip": "explainIp",
  "info.firmware": "explainFirmware",
  ...Object.fromEntries(TRANSPORT_LABELS.map(({ id }) => [`info.transports.${id}`, "explainTransport" as const])),
  "player.album": "explainAlbum",
  "player.artist": "explainArtist",
  "player.track": "explainTrack",
  "player.station": "explainStation",
  "player.channelName": "explainChannelName",
  "player.playback": "explainPlayback",
  "player.repeat": "explainRepeat",
  "player.shuffle": "explainShuffle",
  "player.play": "explainPlay",
  "player.pause": "explainPause",
  "player.stop": "explainStop",
  "player.next": "explainNext",
  "player.prev": "explainPrev",
  "player.bluetooth.connect": "explainBluetoothConnect",
  "player.bluetooth.connected": "explainBluetoothConnected",
  "player.bluetooth.deviceName": "explainBluetoothDevice",
  "player.bluetooth.pairing": "explainPairing",
  "player.bluetooth.pairingCancel": "explainPairingCancel",
  "player.browse.back": "explainMenuBack",
  "player.browse.home": "explainMenuHome",
  "tuner.band": "explainBand",
  "tuner.frequency": "explainFrequency",
  "tuner.presetUp": "explainPresetUp",
  "tuner.presetDown": "explainPresetDown",
  "tuner.dab.serviceUp": "explainServiceUp",
  "tuner.dab.serviceDown": "explainServiceDown",
  "sound.signal.format": "explainSignalFormat",
  "sound.signal.sampling": "explainSignalSampling",
  "sound.signal.bits": "explainSignalBits",
  "sound.equalizer.low": "explainEqualizerLow",
  "sound.equalizer.mid": "explainEqualizerMid",
  "sound.equalizer.high": "explainEqualizerHigh",
  "sound.monaural": "explainMonaural",
  "multiroom.group.serverZone": "explainServerZone",
  "advanced.speakers.speakerA": "explainSpeakers",
  "advanced.speakers.speakerB": "explainSpeakers",
};

/**
 * The explanation a datapoint is written with when its transport brings none of its own. Applied where every definition
 * is written, like its name (`qualifiedName`), so the text never depends on the protocol that serves it (Y-29).
 *
 * @param stateId the state id relative to the device (the instance's own `info.*` relative to the namespace)
 * @returns the explanation in every language, or undefined for an id the table does not hold
 */
export function explanation(stateId: string): ioBroker.StringOrTranslated | undefined {
  const id = stateId.replace(ZONE_PREFIX, "");
  return Object.hasOwn(EXPLANATIONS, id) ? tName(EXPLANATIONS[id]) : undefined;
}
