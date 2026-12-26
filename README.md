# <img src="https://cdn.jsdelivr.net/gh/iobroker-community-adapters/ioBroker.yamaha@master/admin/yamaha.svg?v=2.10.0" width="48" align="top" /> ioBroker.yamaha

**Release:** [![npm version](https://img.shields.io/npm/v/iobroker.yamaha)](https://www.npmjs.com/package/iobroker.yamaha) ![stable](https://iobroker.live/badges/yamaha-stable.svg) ![Installations](https://iobroker.live/badges/yamaha-installed.svg) [![npm downloads](https://img.shields.io/npm/dt/iobroker.yamaha)](https://www.npmjs.com/package/iobroker.yamaha)

**Build:** [![Test and Release](https://github.com/iobroker-community-adapters/ioBroker.yamaha/actions/workflows/test-and-release.yml/badge.svg)](https://github.com/iobroker-community-adapters/ioBroker.yamaha/actions/workflows/test-and-release.yml) ![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen) ![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue) [![License](https://img.shields.io/badge/license-MIT-green)](LICENSE) [![Sentry](https://img.shields.io/badge/error%20reporting-Sentry-362d59?logo=sentry&logoColor=white)](https://github.com/ioBroker/plugin-sentry#plugin-sentry)

**Support:** [![Ko-fi](https://img.shields.io/badge/Ko--fi-Support-ff5e5b?logo=ko-fi)](https://ko-fi.com/krobipd) [![PayPal](https://img.shields.io/badge/Donate-PayPal-blue.svg)](https://paypal.me/krobipd)

> [!IMPORTANT]
> This adapter cannot be installed from github

Controls [Yamaha](https://www.yamaha.com/) AV receivers and MusicCast devices from
ioBroker over the local network. It unites the three protocols Yamaha speaks —
YNCA (the text control protocol of the networked receivers), MusicCast / Yamaha
Extended Control (the richer JSON protocol of the MusicCast generation), and the
legacy XML protocol of the oldest pre-2010 models — behind one object tree.

## Features

- **Three protocols, one adapter** — YNCA, MusicCast (Yamaha Extended Control) and the legacy XML
  protocol of the pre-2010 models, used in parallel on one object tree
- **Instant updates** — MusicCast pushes its changes, YNCA reports over its live connection
- **Capability-driven** — the object tree is built from what each device reports, no hardcoded model list
- **Now playing, per zone** — one player block per zone, whatever that zone is listening to, with
  menu browsing, presets and favourites
- **Multi-zone and multiroom** — zones 2–4 with their own player and scenes, party mode, MusicCast groups
- **Automatic discovery** — an empty device list finds and sets up Yamaha network devices at startup
- **Self-healing connections** — a single protocol reconnects on its own while the others keep running

## Documentation

The **[Wiki](https://github.com/iobroker-community-adapters/ioBroker.yamaha/wiki)** has the full
documentation in English and German: 

| | |
|---|---|
| **[Upgrade](https://github.com/iobroker-community-adapters/ioBroker.yamaha/wiki/Upgrade)** | coming from yamaha 0.5.x, from `musiccast`, or from an earlier version — **read this first if you already run one of them** |
| **[Setup](https://github.com/iobroker-community-adapters/ioBroker.yamaha/wiki/Setup)** | finding your device, manual entry, what happens on the first start |
| **[Protocols](https://github.com/iobroker-community-adapters/ioBroker.yamaha/wiki/Protocols)** | why your device can more or less than someone else's |
| **[Datapoints](https://github.com/iobroker-community-adapters/ioBroker.yamaha/wiki/Datapoints)** | what is in the object tree and where to find it |
| **[Devices](https://github.com/iobroker-community-adapters/ioBroker.yamaha/wiki/Devices)** | which Yamaha devices work, and what each class can do |
| **[Troubleshooting](https://github.com/iobroker-community-adapters/ioBroker.yamaha/wiki/Troubleshooting)** | sorted by symptom |

A short version ships with the adapter and is shown in the admin ([English](docs/en/README.md) ·
[Deutsch](docs/de/README.md)).

## Sentry / Error reporting

**This adapter uses Sentry libraries to automatically report exceptions and code errors to the developers.** Reporting is active by default. It stays off when the ioBroker diagnostics setting is `none` (`diag` in the system configuration), when data reporting is disabled for this instance or its host (`disableDataReporting`), and on CI systems. A report contains the error with its stack trace and technical context such as versions and platform, plus an anonymous installation ID.

For details and how to disable it, see the [Sentry plugin documentation](https://github.com/ioBroker/plugin-sentry#plugin-sentry). Error reporting requires js-controller 3.0 or newer.

## Requirements

- Node.js >= 22
- js-controller >= 8.0.2
- admin >= 8.3.27

## Ports

| Port | Protocol | Direction | Purpose |
|---|---|---|---|
| 41100 | UDP | incoming | MusicCast devices report their changes |
| 1900 | UDP | incoming, shared with other UPnP services | devices announcing themselves — only while the network search is on |
| 1900 (multicast 239.255.255.250) | UDP | outgoing | the network search |
| 50000 | TCP | outgoing | YNCA control of the receivers |
| 80 and the port a device announces | TCP | outgoing | MusicCast and XML control, the device description |

## Troubleshooting

The wiki page **[Troubleshooting](https://github.com/iobroker-community-adapters/ioBroker.yamaha/wiki/Troubleshooting)**
([Fehlersuche](https://github.com/iobroker-community-adapters/ioBroker.yamaha/wiki/Fehlersuche)) is sorted by symptom. For
an issue, attach the diagnostics report from the **Expert** tab of the instance settings.

## Changelog

<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->

### **WORK IN PROGRESS**

- (krobipd) Improved: Adding, changing or deleting a device on its card no longer restarts the adapter; the device list now lives in the device objects
- (krobipd) Fixed: Scripts that send the adapter an unknown command get an error back instead of no answer
- (krobipd) Fixed: Buttons fall back to false once the receiver answered the press, and menu presses made at once all run
- (krobipd) Fixed: A broken MusicCast answer no longer empties datapoints
- (krobipd) Fixed: The diagnostics report names why a receiver could not be read live
- (krobipd) Fixed: The cover address is again exactly the one the receiver reports, nothing is appended to it anymore
- (krobipd) Changed: Datapoints of zones 2 to 4, Zone B, list slots and source presets name their zone, slot or source ("Zone 2 Mute"); the ids stay
- (krobipd) Fixed: The alarm's repeat switch is named "Alarm repeat", and a radio without RDS gets no radio text values anymore
- (krobipd) Fixed: The network player's play position shows the running second; before, it stayed empty until you wrote to it
- (krobipd) Fixed: A zone whose remote keys the receiver marks as not assigned no longer offers the main zone's keys
- (krobipd) Changed: Text, model, firmware, tuner frequency and play time datapoints carry the standard roles; several translations are fixed
- (krobipd) New: Receivers from 2008 to 2011 offer bass, treble, Pure Direct, Adaptive DRC and more over XML, wherever they answer
- (krobipd) Fixed: The sound program of the RX-V2065 and HTR-6295 is shown and can be set
- (krobipd) New: Auro-3D listening mode, Auro-Matic preset and strength on MusicCast devices
- (krobipd) New: Surround:AI, the contents display and the HDMI video preset can be set on MusicCast devices
- (krobipd) Fixed: A malformed Auro-3D status no longer keeps a zone from updating
- (krobipd) Fixed: Receivers with Auro-3D offer all their surround decoders for selection
- (krobipd) Improved: Slow devices get more time to answer, and an unclear playback error shows the reason the device gives
- (krobipd) Fixed: More speakers and soundbars show the right icon
- (krobipd) New: Two settings decide what happens to a datapoint you record when the adapter no longer provides it
- (krobipd) Fixed: The question before deleting a device no longer says its history is lost, and the log counts only what was deleted
- (krobipd) Fixed: A command the receiver refuses, such as a volume while it is off, is logged once with the reason instead of three warnings each time
- (krobipd) Improved: Every datapoint explains itself in the object tree
- (krobipd) Improved: Your aliases follow when a device gets its new id
- (krobipd) Fixed: Two receivers of the same model without a serial number stay two devices, each with its own address and values
- (krobipd) Changed: A start that fails ends the instance with an error instead of leaving it running without function
- (krobipd) Changed: The YNCA control port datapoint is removed
- (krobipd) Changed: The admin's port check now sees the network interface chosen in the settings; the instance restarts once after the update
- (krobipd) Changed: Requires js-controller 8.0.2 and admin 8.3.27 or newer

### 3.4.0 (2026-12-05)

- (@GermanBluefox) The UDP push port 41100 is reported to js-controller 8 as UDP port, which warns when a port is used twice. Before, js-controller 8 listed it as TCP port
- (copilot) Adapter requires node.js >= 22.19.0 now

### 3.3.0 (2026-10-14)

- (krobipd) New: Diagnostics report on the new Expert tab, with a "Report a device" issue form for it
- (krobipd) New: Names you change in the receiver or the MusicCast app reach the input, scene and sound program dropdowns while the adapter runs
- (krobipd) Changed: YNCA, MusicCast and XML datapoints now share names, roles and value lists
- (krobipd) Changed: The YNCA input dropdown shows your input names; advanced.inputNames.\* is removed
- (krobipd) Changed: sound.adaptiveDrc is a switch on every receiver; writing "Auto" still works
- (krobipd) Changed: On MusicCast-only devices, sleep is a dropdown and bass and treble are in dB
- (krobipd) Changed: The Zone B name moves from multiroom.zoneB.name to multiroom.zoneB.zoneName
- (krobipd) Changed: The network interface setting applies to every connection of the adapter
- (krobipd) Fixed: info.model and info.firmware are filled on devices without YNCA
- (krobipd) Fixed: Scene, tuner and playback commands work on more receivers
- (krobipd) Fixed: Empty or invalid values written to scene.recall or a preset no longer recall anything
- (krobipd) Fixed: A tuner frequency written right after the band goes to the new band
- (krobipd) Fixed: Switches on 2008–2017 receivers no longer show an On/Standby list
- (krobipd) Fixed: The on-screen remote works over XML on the 2012 entry class (RX-V473 …)
- (krobipd) Fixed: A YNCA receiver that did not answer at one start is read in full at the next
- (krobipd) Fixed: Editing a device card no longer restarts the instance, and deleted receivers stay deleted
- (krobipd) Fixed: Zones on Main Zone Sync show the main zone's playback; zones without a media input get no player datapoints
- (krobipd) Fixed: MusicCast link groups, favourites and volume right after power-on on soundbars work reliably
- (krobipd) Fixed: Receivers with a CD drive and MusicCast get their CD datapoints
- (krobipd) Fixed: Scenes without a title show as "Scene 1", "Scene 2" … in the scene dropdown instead of a bare number
- (krobipd) Fixed: Menu paths find entries on later pages, and XML menus are no longer hidden after a "not now" answer
- (krobipd) Fixed: A powered-off XML receiver goes offline in seconds
- (krobipd) Fixed: A MusicCast-only device that loses power goes offline within three minutes instead of fifteen

### 3.2.0 (2026-10-02)

- (krobipd) Fixed: Dropdown lists such as sound program, sleep timer and Adaptive DRC no longer go empty when the receiver loses power; lists emptied that way come back
- (krobipd) Changed: Your datapoints stay exactly as they are while the adapter runs, also when a receiver goes offline; they change only after an adapter or firmware update
- (krobipd) New: A command the receiver refuses over one protocol, or one sent while that protocol is offline, goes out over another protocol that understands it
- (krobipd) New: A firmware update of the receiver is noticed and logged; the adapter reads the receiver again and reports it ready once that is done
- (krobipd) Fixed: Datapoints of found receivers are no longer deleted at adapter start when the receiver list cannot be read or an entered receiver has the same address

### 3.1.3 (2026-10-02)

- (krobipd) Fixed: Menu lines fill again after switching player.browse.source, also on receivers that were in standby when the adapter started
- (krobipd) Fixed: On receivers that offer their menus only over XML (models from before 2010), the menu lines no longer stay empty after a source switch
- (krobipd) Changed: A new instance starts switched off and waits until you have set it up; existing instances keep their own setting

### 3.1.2 (2026-09-30)

- (krobipd) Fixed: The sleep timer lists the receiver's own values again (Off, 30 min …) instead of MusicCast's minutes, so a picked value is one the receiver accepts

[Older changelogs can be found there](CHANGELOG_OLD.md)

## History

The yamaha adapter has a long lineage on ioBroker, and this version continues it —
for existing users it is simply a new version of the same adapter:

- **[soef](https://github.com/soef)** created the adapter in 2015 and built the
  original control over Yamaha's XML network protocol, with realtime state updates
  and multi-zone support.
- **[Garfonso](https://github.com/Garfonso)**, **[Sneak-L8](https://github.com/Sneak-L8)**
  and **[Apollon77](https://github.com/Apollon77)** contributed over the following
  years — admin compatibility, fixes and Sentry crash reporting.
- The **[ioBroker Community Adapters](https://github.com/iobroker-community-adapters)**
  team — notably [foxriver76](https://github.com/foxriver76) and
  [mcm1957](https://github.com/mcm1957) — maintained the adapter from 2020 to 2026,
  releasing versions up to 0.5.4.
- Since 2026, [krobi](https://github.com/krobipd) maintains the adapter in the community
  organisation and rebuilt it from the ground up, uniting the YNCA, MusicCast (YXC)
  and legacy XML protocols behind one object tree.

## Support

- [ioBroker Forum](https://forum.iobroker.net/)
- [GitHub Issues](https://github.com/iobroker-community-adapters/ioBroker.yamaha/issues)

### Support Development

This adapter is free and open source. If you find it useful, consider buying me a coffee:

[![Ko-fi](https://img.shields.io/badge/Ko--fi-Support%20me-ff5e5b?logo=ko-fi)](https://ko-fi.com/krobipd) [![PayPal](https://img.shields.io/badge/Donate-PayPal-blue.svg)](https://paypal.me/krobipd)

## License

The MIT License (MIT)

Copyright (c) 2015-2024 soef <soef@gmx.net>  
Copyright (c) 2026 iobroker-community-adapters <iobroker-community-adapters@gmx.de>  
Copyright (c) 2026 krobi <krobi@power-dreams.com>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
