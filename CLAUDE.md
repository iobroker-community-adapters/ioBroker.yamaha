# CLAUDE.md — ioBroker.yamaha

> Gemeinsame Standards: `../CLAUDE.md` + `../CLAUDE_*.md` (lokal, nicht im Git). Hier steht nur, was für yamaha gilt: Regeln und ihr
> Grund. Belege, Messungen und Verlauf stehen datiert in `.claude/dev-history.md` (lokal), krobis Entscheidungen im versiegelten Block unten.

## Projekt

Neubau in TypeScript, der die alten Adapter **yamaha** (soef) und **musiccast** (foxthefox) ablöst. Ziel: jedes netzwerkfähige
Yamaha-Gerät ab etwa 2008 mit allem, was es kann. Vorbild für mehrere Protokolle: `govee-smart`.

- **Repo:** `iobroker-community-adapters/ioBroker.yamaha`, krobi ist Maintainer (Repo-Einstellungen nur über mcm1957/Org). Die
  Copyright-Kette soef + community + krobi bleibt (Memory `reference_copyright_credits_rewrite`).
- **Community-Standard statt Flotten-CI:** Release-Zweig `master`, Arbeit auf `developing`, die CI prüft beide; `deploy` hängt am Tag.
  Changelog-Zeilen mit `(krobipd)`, Asset-Adressen auf `iobroker-community-adapters/…@master`. Das Werkzeug erkennt das an
  `package.json` `repository.url`.
- **Alt-Code und Recherche** liegen im lokalen Recherche-Ordner des Adapters, nie im Repo.

## Die drei Protokolle

| Protokoll           | Weg                                   | Geräte                                                     |
| ------------------- | ------------------------------------- | ---------------------------------------------------------- |
| **YNCA**            | Text, TCP :50000                      | Netz-AVRs 2010–2020; nur EINE Verbindung je Gerät          |
| **MusicCast (YXC)** | JSON über HTTP, Ereignisse UDP :41100 | MusicCast-Geräte; Medien, Tuner, CD, Multiroom             |
| **XML (YNC)**       | `<YAMAHA_AV>` über HTTP :80           | ab 2008, bei jedem Gerät neben den anderen beiden versucht |

- **YNCA-Generation aus dem Gerät, nie aus `SYS:VERSION`** (`yncaGenerationEvidence`): Subunit SERVER = 2012+ (`Return`/`One`), PC =
  2010/11 (`Back`/`Single`), Zonen-`TONEMODE` = MusicCast-Generation (Zonen-Klang ±6/0,5, sonst ±10/2).
- **YNCA-Zahlen brauchen ihr Drahtformat** (`NumberSpec.decimals` + Raster): ohne Dezimalpunkt liest die Firmware Zehntel (`VOL=-38` kam
  als −3,8 dB an, #612). `FMFREQ` ist auf dem Draht MHz, der Datenpunkt `tuner.frequency` überall kHz.
- **YNCA-Start:** erst Modell und Firmware prüfen, dann `AVAIL=?` je Subunit, dann nur die anwesenden lesen; antwortet keine auf
  `AVAIL`, der volle Durchgang. Abgeschaltete Gruppen werden gar nicht abgefragt.
- **MusicCast-Ereignisse kommen nur, wenn jede Anfrage `X-AppName`/`X-AppPort` trägt** (`YXC_SUBSCRIPTION_HEADERS`); die Abfrage alle
  fünf Minuten erneuert die Anmeldung. Ob Ereignisse wirklich ankommen, urteilt `yxc/push-liveness.ts`; sonst wird voll abgefragt.
- **MusicCast-Abrufe schalten die Zielzone um:** gewählt wird die Zone, die die Quelle gerade hört, sonst `main`. Die gerätweiten
  Einträge aus dem Zonen-Status entstehen nur für `main`.
- **XML-Schreibbarkeit kommt aus `desc.xml`** (`descriptorPuts`, samt Grenzen); ohne Beschreibung (Generation 2020) gilt der Katalog.
  Was Receiver von 2008 bis 2011 können, ohne es zu sagen, steht je Modell in `xml/undeclared-functions.ts` (Quelle: Yamahas App „AV
  Controller“); der Datenpunkt entsteht nur, wo der Receiver das GET beantwortet.
- **XML-Text:** beim Lesen dekodieren, beim Schreiben maskieren (`xml/entities.ts`).
- **Zeichensatz:** Gerätetext wird als Bytes gesammelt und EINMAL dekodiert (`decodeDeviceText`: strikt UTF-8, sonst Latin-1) — YNCA je
  Zeile, HTTP je Antwort, nie je Paket. Ein Namens-Schreibvorgang läuft durch `textWriteProblem`.

## Grundsatz: alle Protokolle, alle Generationen (Y-14, Y-29)

- **Jede Funktion und jede Korrektur wird für YNCA, MusicCast UND XML gebaut und getestet.** „Nur Protokoll X kann das“ gilt erst mit
  Beleg aus Spezifikation, Befehlsliste oder `desc.xml` im Code-Kommentar; sonst ist es eine Lücke.
- **Jede Generation hat ein Fixture:** YNCA 2010/11, 2012+, MusicCast-Generation · XML 2008, 2009–2017 (`desc.xml` mit Puts), 2020
  (ohne `desc.xml`) · MusicCast nach API-Stand (Schwellen wie 1.19). Eine Änderung nennt, welche sie betrifft.
- **Derselbe Datenpunkt ist überall gleich:** Typ, Einheit, Rolle, Name, Werteliste, gelesene Werte („kein Wert“ = `null`, nie `""`),
  Normalisierung beim Schreiben, Spur im Log bei einer Absage.
- **Jeder Schreibweg liefert ein bewusst gewähltes `WriteOutcome`** (`sent`/`refused`/`unavailable`/`unclear`), und jeder gemeldete Wert
  hat ein Objekt, sonst verwirft ihn der Transport-Adapter still.
- `src/lib/parity.test.ts` vergleicht die Fixture-Geräte über die Protokolle; eine Abweichung steht nur mit Begründung in seiner
  Ausnahmeliste. Ein Review prüft diesen Abschnitt ausdrücklich.

## Architektur

```
src/main.ts                    Lebenszyklus, Geräteliste, Suche, Id-Umzug, Schreiben in die Datenbank
src/lib/attempt-device.ts      baut die drei Transporte eines Geräts, parallel
src/lib/lifecycle/             Supervisor, MultiTransportHandle, Befehls-Schleuse, Fähigkeitsprofil, gelernter Baum
src/lib/catalog/               Zuständigkeit, Baum-Koordinator, Gruppen, Zonen, Beschriftungen, Umrechnung
src/lib/{ynca,yxc,xml}/        je Protokoll Client, Katalog, Controller (YNCA-Controller: src/lib/device-controller.ts)
src/lib/browse/                Menü-Blättern: eine Maschine, drei Treiber
src/lib/diagnostics/           Diagnosebericht und Mitschnitt; Karte in src-admin/
```

- **Je Gerät ein `DeviceSupervisor` mit einem `MultiTransportHandle`:** alle antwortenden Protokolle bilden EINEN Baum. Fällt eines
  weg, baut das Handle es mit eigenem Backoff neu auf, schreibt nichts und verteilt nichts um; erst nach dem letzten verbindet der
  Supervisor alles neu.
- **Zuständig je Datenpunkt** ist das modernste Protokoll, das ihn beim Einlesen bedient (`catalog/owner-policy.ts`: YXC > YNCA > XML,
  mit belegten Ausnahmen). Ein Schreibbefehl geht bei Ausfall oder Absage an das nächste, das den Wert unverändert trägt
  (`canCarryWrite`) — nie nach einem unklaren YNCA-Urteil und nie bei Tasten.
- **Eine Liste, die nur ein Protokoll kennt, wird übersetzt geliehen** (`catalog/musiccast-vocabulary.ts`), ganz oder gar nicht: Fehlt ein
  Wort im Wörterbuch, fällt die ganze Liste weg.
- **Ein Katalog je Protokoll** liefert Objektform UND Wert-Umrechnung aus einer Liste.
- **Werte entdoppelt `main.ts`, nie der Controller** (`lifecycle/write-mirror.ts`); Objekte schreibt der Flotten-Master `KnownObjects`.
- **Merken:** was über die Gerätelaufzeit fest ist, liegt im Fähigkeitsprofil (`profiles.json` im Datenordner, nie im `native`), ein
  Beweis wird nie durch Kleineres ersetzt. Namen, die der Nutzer im Receiver ändern kann, werden bei jeder Verbindung gelesen.
- **Jeder Schreibvorgang wird zurückgelesen**, auch nach einer Absage.

### Befehls-Schleuse (`lifecycle/command-gate.ts`)

Eine je Gerät UND Protokoll, denn der Takt gehört zur Verbindung (Y-15). Sie serialisiert, taktet (YNCA 100 ms aus `api-limits.json`,
auch zwischen den Zeilen einer Klammer; MusicCast und XML 0 ms), zieht Nutzerbefehle dem Hintergrund vor und bricht beim Schließen
alles ab. **Eine YNCA-Absage gilt nur innerhalb der Klammer** aus zwei `@SYS:VERSION=?`: sie kommt bis 1,5 s später und trägt keinen
Absender. Alle HTTP-Aufrufe laufen zusätzlich durch `HOST_HOLD` (429, Serverfehler, Fenster aus `api-limits.json`), YNCA-Verbindungen
durch `YNCA_CONNECTIONS`, M-SEARCH durch `SSDP_SENDS`. Ihre Fenster überleben den Neustart (`limit-memory.ts`, `rate-limits.json` im
Datenordner), denn die Neustarts einer Installation zählen zusammen.

### Einlesen und Normalbetrieb (Y-01, Y-02, Y-03)

- **Normalbetrieb ist additiv:** neue Objekte und fehlende Listeneinträge oder Grenzen kommen dazu, sonst ändert sich nichts. Ausnahme:
  Beschriftungen mit `liveLabels` (Namen aus dem Receiver).
- **Eingelesen wird** nach Neuinstallation, Adapter-Update und Firmware-Update. Fertig ist es in EINER Verbindung, in der jedes bekannte
  Protokoll antwortet und der Receiver an ist (`readComplete`). Nur dieser Abschluss räumt auf (`settleDeviceTree`).
- **Erst die Form, dann der Wert:** weicht das gespeicherte Objekt ab (`formDiffers`), bekommt es bis zum Abschluss keinen Wert.
- **YNCA im Standby liest unvollständig;** `PWR=On` holt den Rest nach, vereinigend.
- **Kein Anspruch ohne Nachweis:** das Menü beansprucht ein Protokoll erst nach einer Probe, und nur `@UNDEFINED` heißt „kein Menü“,
  `@RESTRICTED` lässt es offen. MusicCast gilt erst als verbunden, wenn eine Zone wirklich antwortet, nie aus Gemerktem.
- **Eine kaputte MusicCast-Antwort schreibt nichts** (`yxc/values.ts` `reported`); geleert wird der Wiedergabe-Block nur, wenn jede
  Quelle geantwortet hat und der Eingang bekannt ist.

### Objektbaum

- Kanäle sind die Admin-Gruppen (`catalog/groups.ts`). **Ein Zonen-Datenpunkt hängt an ZWEI Schaltern:** Multiroom und seinem Thema.
  `remote.*` folgt „Wiedergabe & Browsen“; der Verstärker-Kern ist immer an.
- `multiroom.*` direkt gilt für das ganze Gerät, `multiroom.group.*` ist die MusicCast-Gruppe, `multiroom.zoneN.*` und `zoneB` die Zonen.
- **Namen:** Übersetzungsobjekte über `tName` aus `admin/i18n/<lang>.json`; Kataloge tragen nur den Schlüssel, weil sie vor dem Start
  ausgewertet werden. Bewusst nicht `I18n.getTranslatedObject` (wirft vor `init()`); `I18n.init()` ist trotzdem die erste Anweisung in
  `onReady`. Kein Gerät hat zwei gleichnamige Datenpunkte (`catalog/qualified-name.ts`). Text vom Gerät bleibt fester Text.
- **Wertebeschriftungen** kommen nur aus `catalog/state-labels.ts`; Gerätewörter und Marken stehen mit Grund in
  `test/readable-values.json`.
- **Der Gerätename** wird nur überschrieben, solange er Platzhalter oder zuletzt selbst geschrieben ist (`nextDeviceLabel`).
- **Piktogramme** (`device-type.ts`) nutzen `currentColor`; das Logo `admin/yamaha.svg` hat EINE feste Farbe, denn es wird als `<img>`
  gezeigt und folgt dem Admin-Theme nicht.
- **Bilanz im Log:** eine `info`-Zeile mit angelegten und entfernten Datenpunkten, still bei 0/0; der Startschnappschuss kommt vor
  Aufräumen und Verbinden.

### Geräte: Id, Liste, Wiederfinden

- **Id** (`device-id.ts`, Y-09): einmal festgelegt, die Objekt-Id des Geräteobjekts. Der Umzug alter Ids läuft in `onReady` vor dem
  Verbinden über den Flotten-Master `moveDatapoints`; was der Start nicht entscheiden kann, merkt sich `native.nextId` für den nächsten
  Start, nie ein eigener Neustart.
- **Angefangene Umzüge zuerst** (`resumeOpenMoves`, vor dem Lesen des Baums; scheitert das, scheitert der Start). Davor fällt jeder
  Vermerk, dessen Ziel ein anderes Gerät ist (`dropForeignJournals`): 3.0.0 bis 3.4.0 konnten ihn für eine schon vergebene Id schreiben,
  und der Master führte die zwei Geräte sonst zusammen. Andere Kennung, oder zwei Plätze in der Liste mit verschiedener Adresse.
- **Ein Umzug, der offen bleibt,** gehört dem nächsten Start: Unter seinen Ids (`openMoves`) wird nichts angelegt, umgezogen oder
  gelöscht, das Gerät läuft unter der alten weiter (`restingIds` laufen nicht). Ist das Ziel belegt (`blocked`), fällt `nextId`, und
  der nächste Kontakt entscheidet neu. Abgeschlossen (`settledDevice`, Profil) wird ein Gerät erst nach dem Löschen der alten Ids.
- **Die Geräteliste steht in den Geräteobjekten** (`native.entered` getippt, `native.found` gefunden, `lib/device-list.ts`); eine
  Änderung startet die Instanz nicht neu. `excluded.json`/`ignored.json` liegen im Datenordner; `discovered.json` liest nur die einmalige
  Übernahme. Solange sie nicht ganz gelang, wird kein Gerätebaum gelöscht.
- **Eine neue Id entsteht in EINER Reihe** (`inIdOrder`: Entscheidung, Suche, Hinzufügen), sonst nehmen zwei baugleiche Geräte dieselbe.
  Vergeben sind die Ids der eingetragenen, gefundenen und laufenden Geräte und jedes `nextId` (`idsTakenForNewDevice`), nicht jedes
  Geräteobjekt: Das eines gelöschten Geräts bleibt mit einer Aufzeichnung stehen, und es soll seine alte Id zurückbekommen. In der
  Reihe wird nie auf `serializedMerge` gewartet, denn der Abgleich wartet auf sie.
- **Ein Gerät ist seine Seriennummer oder MAC** (`device-identity.ts`), nicht Name oder Adresse; Nummern aus lauter Nullen zählen nicht.
  Meldet ein Receiver keine von beiden, entscheidet seine Adresse, wenn Modell oder Name dazu passen (`sitsAt`), erst dann der Name.
- **Umgezogen oder ein zweiter?** Taucht ein Receiver ohne bekannte Kennung an einer neuen Adresse auf, werden die in Frage kommenden Geräte an
  ihrer alten Adresse gefragt (`askAtOldAddresses`, über die laufende Verbindung), denn „verbunden“ gilt nach einem Umzug noch eine Weile.
  Umgezogen ist das eine, das nicht mehr antwortet; schweigt keines oder mehr als eines, ist es ein neues Gerät. Ein eigener Name (nicht
  das Modell) geht vor. Die Frage steht vor `inIdOrder`, denn eine Antwort kann Sekunden dauern.
- **Drei Herkünfte:** `manual` (getippte Adresse gilt, nur eine Warnung), `migrated` (Zeile aus 0.5.4) und `discovered` folgen dem
  Gerät. `absorbFinds` ist der eine Weg für jeden Fund; eine Suche läuft nie vor den getippten Geräten.
- **Offline ist ein Zustand, keine Logzeile.** Reißt ein Protokoll ab, werden die anderen sofort gefragt (`verifyAlive`); ein reines
  MusicCast-Gerät fragt jede Minute. Danach sucht der Adapter das Gerät, auch über `NOTIFY` (`ssdp-listener.ts`).
- **Löschen ist endgültig** (Y-13): erst der Ausschluss, dann der Baum. Der Start filtert ausgeschlossene Geräte ebenfalls; zurück geht
  es über „+ Hinzufügen“ oder „Ausgeschlossene Geräte…“.
- **Nur die gewählte Adresse** (`bind`) wird zum Lauschen, Senden und Verbinden benutzt; trägt der Rechner sie nicht, gelten alle, mit
  einer Warnung. Eine unbekannte Sucheinstellung hält die Instanz an, alles andere fällt auf die Vorgabe.

### Diagnosebericht (Y-36)

- Karte, `ReportJobs`, Ringe und Platzhalter sind Flotten-Master; yamaha liefert nur `YamahaReportSource` (`diagnostics-handler.ts`,
  der Dateiname bleibt, ein Wächter liest ihn) und den Inhalt (`report.ts`).
- Er liest nur, durch die Befehls-Schleuse, und seine Rohantworten haben das Format der Inventar-Fixtures.
- Der Mitschnitt hört am Draht, nicht im Client, liegt nur im Speicher und wird VOR der Live-Abfrage genommen.
- Persönliches ohne erkennbare Form (Namen, SSID, Seriennummern) sammelt `personal-values.ts`; ein Name nur aus Protokollwörtern bleibt.
- `admin/custom/` ist gebaut (`npm run build:admin`) und eingecheckt.

## Design-Entscheidungen

- **Manifest bleibt auf der released Version** — den Bump macht `npm run release`.
- **Ersatzweg mit `next` — nur für den Auro-3D-Hörmodus (`sound.auro3dMode`) und das Auro-Matic-Preset (`sound.auroMaticPreset`),
  für keinen anderen Befehl** (krobi 2026-12-23): Der Adapter schickt zuerst den gewählten Wert. Lehnt der Receiver ihn ab, obwohl er
  ihn selbst in seiner Liste führt, schaltet der Adapter mit `next` weiter, bis der Status den Wert meldet, höchstens einmal durch die
  Liste; danach gilt der Befehl als abgelehnt. Antwortet der Receiver nicht, wird nicht weitergeschaltet. Grund: Die Yamaha-App
  schaltet genau diese beiden Einstellungen nur mit `next` um. An keinem Gerät getestet (Stand 2026-12-23).
- **Der Stopp wartet auf den laufenden Start (`startRun`) und auf jedes laufende Löschen eines Geräts,** erst danach meldet er sich fertig;
  die Offline-Vermerke stehen da schon. Gewartet wird nur in `onUnload`, nie in `shutdown()`, denn ein gescheiterter Start ruft es selbst.
  Was sonst nebenher läuft, hält `closed` an: Neuer Code schreibt über `writeObject`, `replaceObject`, `deleteObject`, `writeStateNow`.
- **Eine Taste fällt erst zurück, wenn das Gerät geantwortet hat** (`sent` oder `refused`); bei `unclear` und `unavailable` bleibt sie
  unbestätigt.
- **Update-Meldungen** (`common.messages`) sind je Sprache höchstens 200 Zeichen lang, mit Beispiel alt → neu und Link auf die
  Wiki-Seite `Upgrade`.

<!-- core-decisions:begin (generated from the sealed register — change only through the Werkbank) -->

## Core decisions (sealed)

krobi's decisions for this adapter. The register with his verbatim words lives in the locked Werkbank tool tree; a change is a request to the Werkbank, never an edit here. Each guarded rule has a test under `src/decisions/`.

- **Y-01** A receiver that has been read in stays as it is: running code never deletes or empties a datapoint, a value list or a limit. Only an adapter update may change them. The one exception: names the user gives in the receiver (inputs, scenes, sound programs, zones) follow at runtime as new labels of existing list entries; keys, type and limits stay.
- **Y-02** What a receiver can do is determined once and stored, never recomputed on every connect; it is queried again at most after an adapter update.
- **Y-03** An outage means the power is gone and all protocols drop together; which protocol owns a datapoint does not change back and forth at runtime.
- **Y-04** A command goes through the most modern protocol that can carry it first (MusicCast before YNCA before XML); if it fails there, through the next one; if it never works, the device cannot do it.
- **Y-05** Volume is one datapoint, volume: it shows what the receiver reports and sends what the receiver expects, with no display twins and no conversion of its own. The only conversion is the percent switch in the admin: it turns the same datapoint into 0–100 %, per device for all zones, set in one place only.
- **Y-07** When the device reports a minimum and a maximum, those are the limits; a zone that reports other values is handled on its own. Bass and treble are decibels on every protocol: the steps MusicCast reports are halved, zone by zone.
- **Y-08** Back is sent as Back. If a device cannot do it, the adapter does not switch to another key on its own; the cursor keys are there for the user.
- **Y-09** The device id is always the model plus the last four characters of the serial number, set once and never derived again; only in the exceptional case does the -2, -3 fallback apply.
- **Y-10** The old adapters (musiccast) are neither a yardstick nor a priority; existing users of this adapter are carried along on upgrades.
- **Y-11** No adapter uninstalls another one; that musiccast must be removed before the update is stated in the documentation. The one exception: the diagnostics report reads the musiccast adapter (installed, instances, enabled, alive) and writes nothing.
- **Y-13** Before a device is deleted the admin asks for confirmation and says that its datapoints go with it; afterwards it is gone for good, and one log line names the device and the number of deleted datapoints.
- **Y-14** All three protocols (YNCA, MusicCast, XML) are fully supported, always; none of them is optional.
- **Y-15** Every device command passes one central command gate, one per device and protocol.
- **Y-16** yamaha is a new development: the old code and the old datapoints are gone, the object tree is cut anew.
- **Y-17** Multiroom is fully built in: forming groups is part of the adapter and needs no switch of its own, and the multiroom datapoints are created with the default settings; switching zones is multiroom.
- **Y-18** Playback and browsing share one admin switch (`player.*`); there is no separate browse switch.
- **Y-19** The logo keeps its circle-and-tuning-fork motif and works in light and dark mode; a technical fix never changes the motif.
- **Y-20** Error reports go to krobi's own Sentry project, not to the community one.
- **Y-21** When the receiver reports new firmware, the adapter reads it in again; its own log line announces this, and at the end the same ready line as at startup appears.
- **Y-22** With 3.0.0 every existing device moves to its new id automatically on the first start, after a warning dialog.
- **Y-23** The adapter finds out by itself, quickly and robustly, what the connected device can do, and creates datapoints only for that.
- **Y-24** What the adapter remembers about a device never becomes a datapoint.
- **Y-25** Inputs carry the names the user gave them in the receiver, on all three protocols (YNCA from @SYS:INPNAME, the keys stay the device codes); there is no second datapoint with the same content (inputText and advanced.inputNames are gone).
- **Y-26** Play time exists as a number (for media players and voice assistants) and as text (for VIS).
- **Y-27** Device search is set in the admin: mixed, manual only (no automatic search) or automatic only. How a device got into the list does not matter; there is no marker for it. The settings have exactly two tabs; the main tab is called Configuration as in govee and holds the device search.
- **Y-28** A device with a new IP address is not offline: the adapter tells the two apart and finds it again at the new address. Whoever enters an IP by hand bears the full consequence.
- **Y-29** The three protocols behave the same: for the user it makes no difference whether YNCA, MusicCast or XML serves a datapoint — the same form, the same values, the same behaviour on a write and on an error. A difference stands only, with its reason, in the parity check's exception list.
- **Y-30** If a protocol takes a free number, the datapoint is a number; if it knows only fixed values, a dropdown. A free number is never text. sleep knows only fixed values on every protocol and is the same dropdown everywhere.
- **Y-31** Adaptive DRC is a switch on every protocol; Auto from the device means on, and a written Auto is still taken.
- **Y-33** On a MusicCast-only device the subwoofer stays in the device's own steps: the range differs per model and nowhere says how many decibels a step is, so nothing is converted.
- **Y-34** A remote key the receiver lists as not assigned (desc.xml Assigned="No") is not offered.
- **Y-35** Zone B is named like every other zone: power, mute, volume and the zone name with the same ids, names and roles as zones 2 to 4.
- **Y-36** The diagnostics report has an Expert tab of its own, as in govee: pick a device, download the report. It only reads the device and changes nothing.
- **Y-37** The cover address (player.albumArt) is exactly the address the receiver reports; only a path without a host (/YamahaRemoteControl/…) gets the receiver's IP in front, as the spec requires. The adapter never appends anything — no album art id, no query.

<!-- core-decisions:end -->

## Tests

- `npm test` = `test:ts` (vitest über `src/**/*.test.ts` und `test/standards/`) + `test:package`. `src/main.test.ts` fährt den Adapter
  gemockt hoch; der echte Start läuft in `test/integration.js` (CI) und im Inventar.
- **Inventar** (`npm run test:inventory`, vorher `npm run build`): die Fixture-Geräte aus echten, bereinigten Mitschnitten decken alle
  Geräteklassen und Protokoll-Kombinationen. `test/inventory-core.js` ist Flotten-Master; eigene Suiten stehen nur in `suites()` von
  `test/inventory.js`, darunter Lautstärke in Prozent und das Update bei ausgeschalteten Receivern.
- **Keine Test-Naht im Adapter:** `test/inventory-hook.cjs` biegt nur die Zieladresse um und weist unbekannte Geräteadressen ab. Beim
  Ändern beachten: Nodes markiertes Argument-Array an Ort und Stelle ändern; MusicCast adressiert per Text, XML per Objekt; was nicht
  sicher ein Geräteaufruf ist, geht unverändert durch.
- **Gewartet wird auf Inhalt, nie auf eine Zahl:** ein Gerät zählt erst mit mehr als seinem Kopf, `yamaha.0.info.*` ist kein Gerät.
- **Test-Helfer liegen in `test/helpers/`**, nie unter `src/` (der Build lieferte sie aus).
- **Nadeltabellen** (lokales Nadel-Repo): jede Tabelle dieses Adapters zählt, eine Nadel wird in JEDER nachgezogen, die sie führt. Jede
  neue Entscheidung braucht eine.

## Doku

| Fläche                        | Rolle                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------- |
| `README.md`                   | Schaufenster und Konfiguration in Kurzform                                            |
| `docs/en` · `docs/de`         | Einrichtung und Fehlersuche, maßgeblich; der Admin zeigt sie an                       |
| Wiki (`iobroker.yamaha.wiki`) | Tiefe: Umstieg, Protokolle, Datenpunkte, Geräte; Deutsch und Englisch als Seitenpaare |

- Jede Aussage steht an genau einer Stelle. Das Wiki ist ein eigenes Repo und wird VOR dem Release-Lauf gepusht; seinen Inhalt prüft
  kein Gate, also nach jeder Änderung an Datenpunkten, Verhalten oder Oberfläche von Hand nachziehen.
- **Wiki-Stil** (krobi 2026-09-22): beschreibt den heutigen Stand, ohne „seit Version …“, ohne Rückblicke, ohne Zahlen ohne Nutzen und
  ohne Port-Mechanik. Die Geschichte ist der Changelog.
