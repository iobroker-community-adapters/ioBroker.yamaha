# CLAUDE.md — ioBroker.yamaha

Adapter-spezifischer Kontext. Globale Dev-Standards: `../CLAUDE.md` + `../CLAUDE_*.md`.
Recherche, Konzept und Plan: lokaler Recherche-Ordner des Adapters (nicht im Repo) · Projekt-Memory: `project_yamaha_greenfield`.

## Projekt

Greenfield-Neubau in TypeScript, der die zwei funktional toten Adapter **yamaha** (soef, alte
XML-API) und **musiccast** (foxthefox, MusicCast/YXC) durch **einen** lebenden Adapter ersetzt.
Echte Übernahme des community-`iobroker.yamaha` (durchgehende npm-Linie seit 2015) — Copyright-Kette
soef + community + krobi bleibt erhalten (`reference_copyright_credits_rewrite`).

Leitziel: max. Geräte-Kompatibilität (jedes netzwerkfähige Yamaha ab ~2010) **und** max.
Funktionalität (voller MusicCast-Reichtum). Vorbild-Adapter (Multi-Transport): `govee-smart`.

## Die 3-Protokoll-Landschaft (Kern)

- **YNCA** (Text `@SUBUNIT:FUNC=VAL`, TCP :50000) — Steuer-Basis aller Netz-AVRs 2010–2020. In Node
  **keine reife Lib** → **TS-Eigenbau**, Python-`ynca` als Protokoll-Spec. Nur **1** Verbindung/Gerät.
- **YXC / MusicCast** (JSON-HTTP + UDP-Push :41100) — MusicCast-Geräteklasse + Reichtum
  (Medien/Tuner/CD/Multiroom), via `yamaha-yxc-nodejs`. Re-Subscribe-Keepalive Pflicht (der musiccast-Bug).
- **XML-Schreibbarkeit kommt aus desc.xml:** wo die Gerätebeschreibung eine Befehlsliste deklariert, ist ein Datenpunkt
  genau dort schreibbar, wo sie einen seiner `putPaths` für die Zone deklariert, mit den dort deklarierten Grenzen
  (`descriptorPuts`); ohne Beschreibung (2020er Generation) gilt die Katalogregel. **Was die Receiver von 2008 bis 2011
  können, ohne es zu sagen** (weder desc.xml noch `Basic_Status`), steht je Modell in `xml/undeclared-functions.ts`: Quelle
  sind die Ergänzungsdateien der Yamaha-App „AV Controller“, jede Funktion hat ein eigenes GET, und ein Datenpunkt entsteht
  nur, wo der Receiver es beantwortet (Y-23). Programmlisten, Sleep und Enhancer ergänzt `completeDescriptor`; was die desc
  selbst deklariert, bleibt. 2009 (RX-V2065, HTR-6295) trägt das Programm direkt in `Pgm_Sel` (`programFlat`). Die Wiedergabe liest XML aus dem
  `Play_Info` der Quelle, die das Gerät je Eingang als `Src_Name` deklariert.
- **Wertebeschriftungen kommen aus EINER Tabelle** (`catalog/state-labels.ts`, angewandt in `main.ts` `writePresented`
  in der Systemsprache): die Transporte deklarieren, WELCHE Werte ein Datenpunkt nimmt, die Tabelle sagt, wie sie
  heißen; Gerätewörter (Eingänge, Szenentitel, DSP-Programme, Marken) behalten ihren Text mit Begründung in
  `test/readable-values.json`, und ein Listenwert, den das Gerät gerade nicht meldet, ist `null`, nie `""`.
- **XML/YNC** (`<YAMAHA_AV>`, HTTP :80) — Steuer-API der Geräte vor ~2010; **dritter, gleichberechtigter
  Transport** (Fallback, wenn weder YNCA noch YXC antworten).
- YNCA + YXC laufen auf einem MusicCast-AVR **parallel** (kein Konflikt) — pro Gerät/Fähigkeit geroutet.
- **Zeichensatz:** Gerätetext wird als BYTES gesammelt und EINMAL dekodiert (`util.ts` `decodeDeviceText`: strikt
  UTF-8, sonst Latin-1) — YNCA je Zeile, HTTP je Antwortkörper; nie je Paket, sonst zerbricht ein Umlaut an der
  Paketgrenze. Geschrieben wird Latin-1 nur, wo die Liste es deklariert (YNCA `ZONENAME`/`ZONEBNAME`, XML-desc
  `Text 1,9,Latin-1`); ein Namens-Schreibvorgang läuft durch `textWriteProblem` (Steuerzeichen, Länge, Latin-1).
- **YNCA-Generation aus dem Gerät, nie aus `SYS:VERSION`:** `yncaGenerationEvidence` — Subunit SERVER = 2012+
  (`Return`/`One`), PC = 2010/11 (`Back`/`Single`); Zonen-`TONEMODE` = MusicCast-Generation (Zonen-Klang ±6/0,5,
  sonst die offizielle ±10/2). Die Protokollhälfte von `SYS:VERSION` trennt keine Generation (gemessen).

## Grundsatz: alle drei Protokolle, alle Generationen — immer vollständig (krobi 2026-10-05)

Anlass: Das Gesamt-Review vom 2026-10-05 fand 58 Fehler. Viele davon waren Lücken der Art „nur ein Protokoll kann es“, die
jahrelang niemand benannt hat: YNCA ohne Eingangsnamen, `info.model` nur über YNCA, Schreibwege ohne Ergebnis und damit ohne
Y-04-Rückfall, ein XML-Steuerkreuz, das die Gerätebeschreibung deklariert und der Code ignoriert. Das gilt ab jetzt für JEDE
Änderung und JEDES Review:

- **Jede Funktion, jeder Datenpunkt, jede Korrektur wird für YNCA, MusicCast UND XML umgesetzt, eingebunden und getestet** —
  überall, wo das Protokoll den Wert tragen kann. „Nur Protokoll X kann das“ gilt erst, wenn Spezifikation, Befehlsliste oder
  `desc.xml` es belegen (Beleg im Code-Kommentar); sonst ist es eine Lücke.
- **Jede Gerätegeneration zählt und wird mit einem Fixture getestet:**
  - YNCA: 2010/11 (PC, `Back`/`Single`), 2012+ (SERVER, `Return`/`One`), MusicCast-Generation (Zonen-`TONEMODE`).
  - XML: 2008 (`Vol`/`Surr`/`List_Info_2`, eigene desc.xml), 2009–2017 (desc.xml mit Puts), 2020 (kein desc.xml).
  - MusicCast: die API-Stände (Schwellen wie 1.19).
    Eine Änderung nennt, welche Generationen sie betrifft.
- **Für den Nutzer darf es KEINEN Unterschied machen, welches Protokoll einen Datenpunkt bedient** (krobi 2026-10-05: „alle 3
  protokolle müssen sich konsistent verhalten“). Derselbe kanonische Datenpunkt hat auf jedem Protokoll:
  - dieselbe Form: Typ, Einheit, Rolle, Name, Werteliste in derselben Schreibweise und mit denselben Beschriftungen.
  - dieselben Werte beim Lesen: aufbereitet nach denselben Regeln (Skala, Einheit, Leer-/„kein Wert“ = `null`, getrimmte
    Texte). Nie liefert ein Protokoll roh, was ein anderes aufbereitet.
  - dasselbe Schreibverhalten: Zahlen, Raster, Grenzen, Leerwerte und Texte werden gleich normalisiert, geprüft oder
    abgewiesen; ein Wert, den eines verwirft, verwirft jedes; jedes liefert ein `WriteOutcome`, liest zurück und lässt den
    Y-04-Rückfall zu.
  - dasselbe Fehlerverhalten: eine Absage oder ein stiller Verwurf hinterlässt auf jedem Protokoll dieselbe Spur im Log.

  Eine Abweichung ist ein Fehler, außer sie steht begründet in der Ausnahmeliste der Paritätsprüfung (Beleg: das Protokoll
  kann es nachweislich nicht).

- **Entschiedene Formen (krobi 2026-10-05):** feste Stufen = Dropdown, freie Zahl = Zahl — `sleep` ist auf allen drei
  Protokollen das Dropdown `Off`/`30 min`…`120 min` (MusicCast nimmt weiter Minuten an); `sound.adaptiveDrc` ist überall ein
  Schalter (`Auto` = an, geschriebenes „Auto" bleibt gültig); Bass/Höhen sind überall dB (MusicCast-Halbdezibel-Stufen
  halbiert, `halfDb`); der Subwoofer bleibt bei MusicCast-only-Geräten in Gerätestufen (Bereich je Modell verschieden,
  Schrittweite nirgends belegt). Eine desc.xml-Taste mit `Assigned="No"` wird nicht angeboten. Die Zone-B-Datenpunkte heißen
  wie die jeder Zone (Power/Mute/Volume/Zone name, Rolle `switch.power.zone`), mit denselben Ids: der Zonenname ist
  `multiroom.zoneB.zoneName` (krobi 2026-10-05 23:15, Y-35; die alte Id `name` räumt das Update über `RENAMED_STATE_IDS`).
- **Jeder Schreibweg liefert ein Ergebnis** (`sent`/`refused`/`unavailable`/`unclear` — bewusst gewählt, nie ein vergessenes
  `undefined`), und **jeder Wert, den ein Controller meldet, hat ein Objekt** (sonst verwirft der Transport-Adapter ihn still).
- **Prüfung:** `src/lib/parity.test.ts` startet die Inventar-Fixture-Geräte, liest jedes einmal je Protokoll (echter Client,
  Controller und Transport-Adapter, `test/helpers/parity-harness.ts`) und vergleicht die Form jedes Datenpunkts, den zwei
  Protokolle auf einem Receiver bauen (`catalog/object-form.ts` `formDifferences`), prüft, dass jeder gemeldete Wert ein
  Objekt hat, und dass eine Id auf jedem Receiver Typ und Namen behält. Abweichungen nur in seiner Ausnahmeliste mit
  Begründung. Schutztests zu Entscheidungen (`src/decisions/`) decken alle drei Protokolle ab (Ergänzungen über die Werkbank).
- **Reviews** prüfen ausdrücklich, ob eine Funktion auf allen drei Protokollen und allen Generationen vorhanden ist und sich
  gleich verhält — und sagen es laut, wenn nicht.

## Einlesen und Eingelesen (krobi 2026-10-02) — ein eingelesener Receiver bleibt stehen

**Grundsatz:** Ein Receiver ändert im Produktleben nicht, was er kann (höchstens per Firmware). Wer welchen Datenpunkt
bedient, wird EINMAL bestimmt und im Fähigkeitsprofil gespeichert (`lib/lifecycle/learned-tree.ts`: `shared` nur für
Datenpunkte mit mehr als einem Protokoll, Owner zuerst; `transports`, `settledVersion`, `firmware`). Der laufende Code
löscht und leert nichts. Belege und Befund: `.claude/dev-history.md` 2026-10-02 (Audit „Einlesen und Zuständigkeit“ vom selben Tag).

- **Eingelesen (Normalbetrieb):** `upsertObject` ist additiv (`main.ts` `writeLearned`) — ein neues Objekt wird angelegt,
  ein bestehendes bekommt nur fehlende Listeneinträge und fehlende Grenzen; Typ, Einheit, Schreibrecht und Namen bleiben.
  Ein Protokoll, das später einen Datenpunkt bedient, wird zuständig nur, wenn es nach Rang vorn liegt UND die Form hält
  (`keepsForm`) — eine Richtung, gemerkt (der YNCA-Menübeweis, Forum 85413).
- **Namen, die der Nutzer im Receiver vergibt, ziehen im Betrieb nach** (krobi 2026-10-05): Eingänge, Szenen, Klangprogramme
  (wo MusicCast sie umbenennt), Zonen. Ihre Datenpunkte tragen `liveLabels` (`ObjectDef`), und `writeLearned` übernimmt für
  sie die neue BESCHRIFTUNG bestehender Listeneinträge — Schlüssel, Typ, Grenzen bleiben, nichts wird gelöscht oder geleert
  (Y-01 verbietet Löschen und Leeren, nicht Umbenennen). Y-25 gilt für alle drei Protokolle: auch YNCA beschriftet sein
  Eingangs-Dropdown aus `INPNAME…`.
- **Einlesen:** nach Neuinstallation, Adapter-Update (`settledVersion` ≠ Version) und Firmware-Update. Abgeschlossen bei
  EINER Verbindung, in der jedes bekannte Protokoll antwortet und jeder Lesevorgang von einem eingeschalteten Receiver
  stammt (`readComplete`: YNCA `awake` im Profil; MusicCast/XML lesen standby-unabhängig). Nur dieser Abschluss koordiniert
  voll (`clearStaleStates`/`clearStaleBounds`: eine Einheit, Grenze oder Liste, die die neue Form nicht trägt, verschwindet
  als Schlüssel, nie als `null`) und entfernt unter DIESEM Gerät umbenannte Ids, nie gefüllte Datenpunkte und Tasten, die
  kein Protokoll baute, und leere Kanäle (`settleDeviceTree`); `info.*` gehört dem Adapter.
- **Erst die Form, dann der Wert:** solange das Einlesen offen ist, bekommt ein Datenpunkt, dessen gespeichertes Objekt eine
  andere Form hat als die gebaute (Typ; bei Zahlen Einheit, Grenzen, Schritt — `formDiffers`), keinen Wert; der Abschluss
  gibt ihm Form und Wert (Server-Test 2026-10-06: ein Wahrheitswert im Text-Datenpunkt `sound.adaptiveDrc`). Auch der Gerätekopf
  (`ensureDeviceHeader`) schreibt bei einem gespeicherten `info.model` nur den Namen, nie Rolle oder Typ (Vorlauf 2026-10-30). Bewacht von der
  Inventar-Suite „upgrade with the receivers switched off“ (`fixtures.power(false)`: Mitschnitt-Zustand). Sonst starten
  die Prüfgeräte eingeschaltet — das committete Inventar ist die vollständig eingelesene Neuinstallation (Werkbank
  2026-10-07: die Aufstiegs-Suite vergleicht in Vorlagenform gegen `INVENTORY`); eingeschaltet beweist der RX-V473 kein
  YNCA-Menü (#613), sein Baum trägt also keinen unbewiesenen Menü-Anspruch.
- **Firmware-Update:** ein anderer Stand (YNCA `SYS:VERSION`, MusicCast `system_version`, XML `version`; leer zählt nicht)
  schreibt `new firmware found (alt → neu) — reading the receiver again, this can take a few minutes` und öffnet das Einlesen;
  sein Abschluss schreibt dieselbe Bereit-Zeile wie der Start (`readyLine`).
- **YNCA im Standby:** ein Sweep im Standby ist unvollständig; `PWR=On` liest nach 30 s alle Funktionen vereinigend nach
  (`refreshInBackground`), `yncaCapabilities`/`yncaAvail`/`yncaStaticValues` werden nie durch Kleineres ersetzt.
- **MusicCast-Lautstärke:** die Anzeige-Skala (`yxcVolumeMode` je Zone) wird beim Einlesen festgelegt; zeigt der Receiver
  die andere, rechnet der Adapter aus dem rohen Schrittwert um (ohne rohen Wert: kein Wert), statt den Datenpunkt umzubauen.
  Systemeinträge (`yxcSystemEntries`) und XML-Zonen (`xmlZones`) werden vereinigt gemerkt, `xmlConfig` darübergelegt.
- **Start-Aufräumen nur für Nutzeraktionen:** aus der Liste gelöschte Geräte, abgeschaltete Gruppen. Ein gefundenes Gerät
  behält seinen Baum; sind die Geräteobjekte nicht lesbar oder ist die Geräteliste noch nicht ganz umgezogen, wird gar kein
  Gerätebaum gelöscht.

## Befehls-Schleuse (`lib/lifecycle/command-gate.ts`) — JEDER Gerätebefehl geht hier durch

**Eine Schleuse pro Gerät UND Transport** (krobi 2026-08-26: „global im adapter verankert, wo jeder
befehl durch muss" — pro Geräteverbindung, weil der Takt eine Eigenschaft DER VERBINDUNG ist; eine
adapterweite Schleuse ließe den 19-s-Sweep von Receiver A den Tastendruck an Receiver B blockieren).
Erzeugt in `attempt-device.ts` (`gateFor`), durchgereicht an Client UND Controller. Eigenschaften:
**serialisiert** (ein Vorgang je Verbindung), **taktet** (`COMMAND_SPACING_MS`: YNCA 100 ms =
Yamaha-Spezifikation via ynca-python `protocol.py`, gelesen aus `api-limits.json` und zwischen JEDER Zeile gehalten,
auch innerhalb einer Klammer — `gate.spaced()`, Runde 171; YXC/XML 0 ms, aber serialisiert — Embedded-Geräte
vertragen keine parallelen Anfragen), **Vorrang** (`"user"` überholt `"background"`, sonst wartet ein
Tastendruck hinter dem Sweep; Nutzerbefehle behalten untereinander ihre Reihenfolge), **Abbruch**
(`close()` leert die Warteschlange, bricht `signal` ab, `gate.delay()` löst sofort auf → EIN
Abschalt-Kennzeichen statt drei Eigenbauten; `gate.closed` gated jeden `emit()` der Controller;
`DeviceSupervisor.close()` bricht auch einen LAUFENDEN Verbindungsversuch ab und schließt jede schon gebaute
Verbindung). **YNCA-Absagen ordnet nur eine Klammer zu:** ein Nutzer-PUT läuft als EINE Schleusen-Operation
zwischen zwei `@SYS:VERSION=?`-Markern (der vordere nur nach Hintergrundverkehr); nur eine Absage INNERHALB
der Klammer ist das Urteil über den PUT — gemessen kommt eine Absage bis 1,5 s später, hinter der nächsten
Zeile; der Pad-Dialekt kommt aus einer geklammerten Probe, nie aus einem Tastendruck.
YNCA schleust in `writeLine` (send=user, get=background), YXC/XML im Client-Konstruktor
(Schreibbefehle am Endpunkt-Verb erkannt: `set|recall|toggle|start|stop|manage|prepare|control|switch|store|clear`). Deshalb
brauchen die Browse-Treiber KEINE eigene Pause mehr. Vorbild: nut2 `nut-client.ts`-Warteschlange.

## Architektur (Ist-Stand, Multi-Transport pro Gerät)

Pro konfiguriertem Gerät ein `DeviceSupervisor` (`lib/lifecycle/`), der EINEN `ConnectionHandle` online hält —
nach dem Multi-Transport-Neubau ist das ein `MultiTransportHandle`, der ALLE antwortenden Transporte auf EINEM
Objektbaum vereint (keine „erster gewinnt"-Kaskade mehr). `lib/attempt-device.ts` (`connectTransports`) baut
jeden der drei Transporte über eine **Factory** hinter einem `lib/lifecycle/transport-connection-adapter.ts`,
verbindet alle drei **parallel** (`Promise.all` — ein YNCA-Timeout verzögert YXC/XML nicht mehr) und übergibt
die lebende Menge + die Factories dem Handle. Die drei Controller (`lib/device-controller.ts` = YNCA,
`lib/yxc/device-controller.ts`, `lib/xml/device-controller.ts`) bleiben UNVERÄNDERT hinter dem Adapter — er
fängt ihre `upsertObject`/`setStateAck`-deps ab, kanonisiert die IDs und filtert jeden Transport auf die ihm
zugeteilten Datenpunkte. Zuständig (Owner) je Datenpunkt = das modernste Protokoll, das ihn beim Einlesen nachweislich
bedient (`lib/catalog/owner-policy.ts`: Rang YXC > YNCA > XML, überstimmt vom reicheren/schreibbaren/korrekt-skalierten
Transport laut Zensus); `lib/catalog/object-tree-coordinator.ts` berechnet daraus EINEN Baum, jeder State genau
einmal, jeder Write an den Owner. Ein Owner ohne eigene Werteliste leiht nur eine mit SEINEN Schlüsseln (`lentStates`:
gleicher Werttyp, bei Text gleicher Wortschatz oder das belegte Wörterbuch). **Die Zuständigkeit wird EINMAL bestimmt und
gespeichert, nie aus den gerade verbundenen Protokollen neu berechnet** (krobi 2026-10-02, Abschnitt „Einlesen und
Eingelesen“ unten). **Wiederkehrende Antworten werden pro Gerät gemerkt** (`lib/lifecycle/probe-memory.ts`, gehalten in
`main.ts` neben dem Subunit-Cache, PERSISTIERT im Fähigkeitsprofil in `profiles.json` im Datenordner der Instanz
(über den Flotten-Master `lib/data-file.ts`, nie im `native`) —
s. „Schnellstart" unten): YXC-`getFeatures`/Modell
und die XML-Browse-Quellen-Probe sind über die Gerätelaufzeit konstant — ein Reconnect fragt sie nicht
erneut; **vom Nutzer umbenennbare Namen** (MusicCast-`getNameText`, XML-Eingangs-/Szenen-/Zonennamen) werden
dagegen bei JEDER Verbindung frisch gelesen, das Gedächtnis ist nur Rückfall (`ProbeMemory.refresh`). Der YNCA-Subunit-Cache prüft die Identität jetzt ZUERST (2 Abrufe Modell+Firmware, ~0,2 s) und
sweept erst danach; vorher kostete ein veralteter Cache Sweep→Probe→Sweep (~40 s, langsamer als ohne
Cache). Die Ausfall-Erkennung der beiden Poll-Transporte liegt gemeinsam in
`lib/lifecycle/poll-drop-detector.ts`, die Zonentabelle in `lib/catalog/zones.ts` (EINE für alle Transporte;
die frühere Mehrfach-Pflege hatte den Zonen-Equalizer-Cache gebrochen). Das Handle reicht nur GEÄNDERTE Objekt-Definitionen
weiter (Fingerabdruck je Id, die Karte hält `main.ts` je Gerät über Reconnects; jede gelöschte Id fällt heraus, sonst fehlt
einem zurückkehrenden Kind der Elternkanal), und `main.ts` schreibt Objekte über den Flotten-Master `KnownObjects`
(`lib/known-objects.ts`, ein Sammel-Lesen beim Start, Schreiben nur bei Unterschied). **Werte entdoppelt `main.ts`, nie der
Controller:** jeder Controller liefert jeden Wert; schreibgeschützte Zustände vergleicht der Speicher-Spiegel
(`lifecycle/write-mirror.ts`; nach der Sammel-Lesung heißt „kein Eintrag“ = kein Wert, nie ein Einzel-Lesen; die Sammel-Lesung
steht vor der Start-Markierung `info.connection`, die schreibgeschützten `instanceObjects` gelten schon vor der Objekt-Spiegelung als
schreibgeschützt), beschreibbare `setStateChangedAsync`, und der
Transport-Adapter liefert einer neu gewonnenen Id sofort ihren letzten Wert nach. **Ein Abriss oder eine Rückkehr EINES
Transports schreibt nichts und verteilt nichts um** (ein Receiver verliert den Strom als Ganzes): das Handle schließt ihn,
baut ihn über seine Factory mit eigenem Backoff neu auf und lernt nach der Rückkehr nur hinzu. **Ein Schreibbefehl geht an
den Zuständigen; ist der offline oder lehnt das Gerät ab, an das nächste Protokoll, das den Wert unverändert trägt**
(`canCarryWrite`: gleicher Typ, gleiche Einheit, schreibbar, bei Listen gleicher Wortschatz) — nie nach einem unklaren
YNCA-Urteil und nie bei einem nicht lesbaren Datenpunkt (Taste, Schritt). Ein Transport, den das Gerät schon einmal
beantwortet hat (YNCA-Profil, MusicCast-/XML-Identität), der beim Verbinden aber schweigt, wird genauso nachverbunden; ein
nie beantworteter Transport wird nicht wiederholt. Erst wenn der LETZTE lebende
Transport wegfällt, meldet das Handle den Drop an den Supervisor, der die ganze Menge neu verbindet. YXC/XML
melden Drop nach mehreren erfolglosen Keepalive-Polls, YNCA über das echte Socket-Drop-Event (Drops vor der
Handler-Registrierung werden gelatcht — im Client wie im Handle; `start()` iteriert eine KOPIE der lebenden
Menge, und reißen dabei alle ab, gibt es keine „ready"-Zeile, sondern keine Verbindung).

**YNCA-Init ist ein 2-Pass-Sweep** (`device-controller.ts` `sweepDevice`): erst eine `AVAIL=?`-Probe je
Katalog-Subunit (~2 s; SYS antwortet nie auf AVAIL und wird immer gesweept), dann der gezielte Sweep nur über
die anwesenden Subunits — statt ~39 s Blind-Sweep. Antwortet KEIN Subunit auf AVAIL, fällt er auf den vollen
Blind-Sweep zurück (kein Feature-Verlust bei unbekannter Firmware; an allen 10 Fixtures verifiziert: jedes
Func-Subunit antwortet auch auf AVAIL). Das Probe-Ergebnis wird pro Gerät gecacht (`lib/ynca/subunit-cache.ts`,
in-memory über Reconnects + persistiert im **Device-Objekt** `native.yncaAvail` — nicht im Instanz-Objekt, das
würde restarten), Schlüssel = model+firmware; bei Abweichung wird neu geprobt. Die Admin-Gruppenschalter
filtern die Katalog-Entries VOR dem Sweep (`isEntryEnabled` → `isGroupEnabled`): eine abgeschaltete Gruppe wird
gar nicht mehr abgefragt.

Datenpunkte: ein gemeinsamer Katalog je Transport (`ynca/catalog.ts`, `yxc/catalog.ts`, `xml/catalog.ts`) liefert
Objekt-`common` UND Wert-Mapping aus EINER Liste; die `common` werden über `catalog/value-coerce.ts` intelligent
typisiert (onoff→boolean, enum→Dropdown, number→unit/range). **Numerische YNCA-Schreibwerte tragen ein
PFLICHT-Zahlenformat** (`NumberSpec.decimals` + Step-Raster in `encode`, Referenz ynca-python
`number_to_string_with_stepsize`): ohne Dezimalpunkt liest die Receiver-Firmware die Ziffern als Zehntel —
`VOL=-38` kam als −3,8 dB an (Issue #612; MAXVOL hat den 16.5-Sonderfall per `wireEncode`, FMFREQ ist auf dem DRAHT MHz mit
zwei Nachkommastellen — der Datenpunkt `tuner.frequency` ist seit v2.0.0 einheitlich kHz, die nur lesbaren gespeicherten Sender
`tuner.storedStations.*.*.frequency` ebenso mit Rolle `value`, krobi 2026-10-30 „KHz ist der Weg!!“). **Preset-/Favoriten-Oberfläche (#613, Parität zum alten musiccast-Adapter):** YNCA
`TUN.PRESET` lesbar+schreibbar (Sentinel „No Preset"→0 via `wireDecode`) + Up/Down-Buttons, DAB-/FM-Presets
schreibbar, Quellen-Abruf `player.<src>.preset` nur auf den Preset-fähigen Subunits (`YNCA_PLAYER_SOURCES` mit `preset: true`, Spec
ynca-python-Mixins; write-only, PLAYBACKINFO-gegated). YXC: Favoriten-/Zuletzt-/Senderlisten als Einzel-Datenpunkte je Platz
(`catalog/list-slots.ts`, JSON nur daneben) + Abruf-Nummern, Tuner-Presets je Band (`getFeatures tuner.preset.type` common/separate steuert Abruf-Band),
Geräte-eigene Wertelisten aus `getFeatures` werden Dropdowns (`YxcZone.valueLists`), Wecker-Block `clock.*`
über die Setter der Spezifikation schreibbar (Zeitabgleich, Uhrformat, Wecker) mit eigener Admin-Gruppe
`group_clock`. **Abruf-Zone (2026-08-26):** `recallPreset`/`recallRecentItem`/`recallTunerPreset` schalten die
ZIELZONE auf die Quelle — deshalb ging ein Favorit früher immer in die Hauptzone und riss sie von
ihrem Programm weg. Die Kommandos sind jetzt deklarativ (`netusbPreset`/`netusbRecent`/`tunerPreset`),
der Controller setzt die Zone über `zoneListeningTo(source)`: er merkt je Zone den Eingang (aus dem
Status) und die aktive Netzwerk-Quelle (`player.netPlayer.source`), Hauptzone gewinnt bei Gleichstand,
Rückfall main (= jedes Einzonen-Gerät). Der Client-Vertrag `yxc/client-contract.ts` ist seit demselben
Tag KEINE Hand-Kopie mehr, sondern aus der Klasse abgeleitet (`{ [K in keyof YamahaYxcClient]: … }` —
öffentliche Oberfläche, strukturell, damit Test-Doppelgänger sie ohne Vererbung erfüllen); der
Controller-Test nutzt einen aufzeichnenden Stellvertreter statt 51 handgeschriebener Methoden.
Die gemeinsame Browse-Verdrahtung (Objekte + Maschine + Treiber verbinden) liegt in
`browse/surface.ts` — vorher dreimal fast gleich in den Controllern. XML-Sonderzeichen laufen
über `xml/entities.ts` (dekodieren beim Lesen, escapen beim Schreiben — der Vorgänger bekam das
von seiner XML-Bibliothek geschenkt, unser Regex-Weg braucht es explizit; sonst erscheint ein
Ordner „Rock & Pop" verstümmelt und der Pfad-Datenpunkt findet ihn nie).
Die YXC-DAB-Felder speisen die geteilten `tuner.dab.*`-Detail-IDs (`DAB_FIELDS`, eine Quelle für
Anlage+Parse); preset/audioMode liegen seit v2.0.0 FLACH (Band-Parse), der frühere
Owner-Override `tuner.dab.preset` ist weg — `tuner.preset` ist auf beiden Transporten schreibbar.
**Menü-Browsing (#613, `lib/browse/`):** transport-neutrale `BrowseEngine` (besitzt die
`player.browse.*`-States: 8 Zeilen-Fenster mit 📁/♪-Präfix, selectLine=OK, page/back/home,
`path`-Auto-Lauf mit Seiten-Suche + Timeout, `rows`-JSON, busy) + drei Treiber:
YNCA `LISTINFO/LISTSEL/LISTPAGE/LISTCURSOR` (Quelle: offizielle YNCA-Befehlsliste
des RX-V671 — ynca-python implementiert die
List-Funktionen NICHT; Fenster kommt als Zeilen-Burst + Auto-Feedback über die stehende
Verbindung, Burst-Debounce im Treiber; open() schaltet den MAIN-Eingang um wie die
Fernbedienung), YXC `netusb/getListInfo+setListControl` (Pull, absoluter Index,
Attribut-Bitmaske b1=Select/b2=Play, Thumbnails), XML `List_Info/List_Control`
(Busy-Polling; die Start-Probe über die neun Quellen mit `List_Info` entscheidet die Quellen). Jeder fähige
Transport steuert IDENTISCHE `player.browse.*`-Objekte bei → Koordinator dedupt, Modernität
wählt den einen Owner, Schreibrouting läuft wie überall; Ordner-Präfix `player.` = der
gebündelte Admin-Schalter „Wiedergabe & Browsen" (`group_player`, krobi-Entscheidung
2026-08-25 — kein eigener Browse-Schalter). Engine/Treiber takten über die Befehlsschleuse des
Controllers (Pflicht-Abhängigkeit wie Probe-Gedächtnis und Subunit-Cache). Der Objektbaum ist thematisch gruppiert
(`catalog/groups.ts`, `groupOf(id)` bucketet nach dem ERSTEN Kanal-Segment — Zonen-States fallen damit
in die multiroom-Gruppe, test-verankert in groups.test.ts): die Wiedergabe-Quellen unter `player.*`, DAB unter `tuner.dab`,
Multiroom statt `dist`. **Der `multiroom`-Ordner trägt den Geltungsbereich selbst** (v1.0.0-Schnitt): direkt im
Ordner nur Gerät-weites mit „(all zones)"-Namen (masterPower/party/partyMute), die MusicCast-Link-States im
Unterordner `multiroom.group` (role/id/name/serverZone/linkedDevices/linkDevice/leave/streamingEnabled —
`streamingEnabled` = „Zone DARF streamen", live belegt true ohne Gruppe), Zonen als `multiroom.zoneN`-Unterordner.
Die zwei gerätweiten YXC-Katalog-Einträge (`multiroom.partyEnable`/`multiroom.group.streamingEnabled` aus dem
Zonen-Status) werden von Objekt-Mapper UND Status-Parser NUR für die Main-Zone emittiert — sonst entstehen
`multiroom.zoneN.multiroom.*`-Duplikate (der v1.0.0-Bugfund). Acht Datenpunktgruppen
(Wiedergabe/Tuner/Multiroom/HDMI/Szenen/Klang/Erweitert/Uhr) sind
im Admin per `group_*`-Schalter abschaltbar — Zone 2/3/4, Zone B und masterPower gehören zur Multiroom-Gruppe — `isGroupEnabled` gated `upsertObject`+`setStateAck`,
`cleanupStaleObjects` räumt eine abgeschaltete Gruppe weg (beszel-Muster); der Verstärker-Kern (Power/Volume/Mute/
Input/Sound-Programm/Sleep/Info) ist immer an, ohne eigenen Schalter (wie beszels `info.online`/`.status`). Alt-IDs
aus der Vor-Gruppierung (`pure-helpers.ts` `RENAMED_CHANNELS`/`renamedObjectIds`) werden beim Update weggeräumt.
**Geräte-Typ-Icons:** `lib/device-type.ts` erkennt die Geräteklasse am gemeldeten Modellnamen
(Präfix-Matrix AV-Receiver/Stereo/Speaker/Soundbar/CD, unbekannt→AV-Receiver) und liefert eigene
Inline-SVG-Silhouetten (KEINE Yamaha-Marke); gesetzt am Device-Objekt über den zentralen
`setStateAck`-Hook in `main.ts` (jeder `info.model`-Write, Änderungs-Cache) und auf der
Geräte-Karte (`device-management.ts` liest das Modell in `loadDevices`). `ensureDeviceHeader`
sät die Standard-Silhouette schon beim Anlegen — aber nur wenn noch KEINE gesetzt ist, sonst
fiele eine Soundbar bei jedem Start bis zum ersten Modell-Report auf den Receiver zurück.
**Seit 2.10.0** sind die Silhouetten Piktogramme nach Flotten-Rezept (`currentColor`, nur
path/circle), und `ensureDeviceHeader` HEILT ein Icon, das keines der fünf aktuellen ist, aus
dem im Profil gemerkten Modell — Details im Abschnitt „Audit 2026-09-15 (v2.10.0)".
**Anzeigename am Device-Objekt** (`updateDeviceLabel` + `pure-helpers.nextDeviceLabel`): der
Migrationspfad taufte das Gerät auf seine IP (der Alt-Adapter kannte nichts anderes); die Objekt-ID
trägt seit 3.0.0 Modell und Seriennummer (Abschnitt „Geräte-ID“), nie den Namen. Deshalb wird NUR
`common.name` nachgezogen: MusicCast-Zonenname
(`yxc/device-controller.zoneNameFrom` aus `system/getNameText`, generische Zonennamen gefiltert)
schlägt Modell. Überschrieben wird ausschließlich der eigene Platzhalter (= die ID) oder der zuletzt
selbst geschriebene Name — ein User-Name bleibt, deshalb dort bewusst OHNE `preserve`, die
Vorbedingung prüft `nextDeviceLabel`. Die Geräte-Karte titelt nach dem Objektnamen, nicht nach dem
Tabelleneintrag (die Zeile trägt die gespeicherte `id`, Abschnitt „Geräte-ID“). Das Adapter-Logo
`admin/yamaha.svg` behält das etablierte Kreis-Stimmgabel-Motiv (krobi-Entscheidung — Ersatzmotiv
abgelehnt) mit THEME-FESTEN Farben — nie `currentColor` (rendert als `<img>` schwarz, unsichtbar
im Dunkel-Modus; der Alt-Fehler). Bis 2.9.2 dunkle Striche plus helle via Medien-Abfrage im SVG;
**seit 2.10.0 EINE feste Farbe `#78869a`** ohne `<style>`, weil die Media-Query dem OS folgt, nicht
dem Admin-Theme (Abschnitt „Audit 2026-09-15").
YXC-HTTP über den eigenen `yxc/http-client.ts`
(keine externe Lib; die Command-URLs sind unit-verifiziert). **Jede YXC-Anfrage trägt die Kopfzeilen
`X-AppName`/`X-AppPort` (`YXC_SUBSCRIPTION_HEADERS`) — DAS ist die UDP-Push-Anmeldung; ohne sie sendet kein
Gerät je ein Event** (beim Lib-Ersatz v0.9.0 verloren gegangen, per Referenz-Test gegen einen echten
HTTP-Server abgesichert). Der 5-Minuten-Keepalive-Poll erneuert die Anmeldung. YXC-Schreibbefehle laufen
direkt über `write.apply`-Funktionen im Katalog (kein Methodennamen-Switch mehr; nur Equalizer/Tuner-Frequenz
bleiben deklarativ, weil sie Controller-Zustand brauchen). YXC-Push: ein geteilter UDP-Empfänger
(`yxc/push-receiver.ts`) auf :41100, geroutet per aufgelöster Quell-IP (Hostnamen-Zeilen werden aufgelöst), sonst
per `device_id` im Ereignis; ob die Ereignisse eines Geräts WIRKLICH ankommen, urteilt `yxc/push-liveness.ts`
(zwei Änderungen ohne Ereignis → wie ohne Push: Voll-Abfrage je Keepalive, jeder Schreibvorgang zurückgelesen).
**Jeder Schreibvorgang wird gespiegelt:** YNCA liest nach jedem PUT zurück, MusicCast und XML auch nach einer
Ablehnung — ein abgelehnter Wert steht nie länger als ein Rücklesen auf dem Datenpunkt. Discovery: SSDP-M-SEARCH + HTTP-`fetch` in `main.ts`
(adapter-Timer, sonst S5005), reine Logik in `lib/discovery.ts`.

## Diagnosebericht (Experte-Tab, krobi 2026-10-05, Vorbild govee-smart)

Instanz-Einstellungen = Tabs `_main` (bisheriger Inhalt) + `_expert` („Experte", Name/Schlüssel wie govee). Der Experte-Tab
ist die React-Komponente `src-admin/` (Vite + Module Federation, `ConfigCustomYamahaSet/Components/DiagnosticsConfig`),
gebaut per `npm run build:admin` (`tasks.js`) nach `admin/custom/` — **getrackt** wie bei govee; `build:admin` installiert
`src-admin` selbst (gemessen 2026-10-06 mit npm 10.9.7 aus frischem Checkout, wie der CI-Job `admin-component`).
**Seit Werkbank-Runde 97 (2026-10-07) Flottenstandard** (Seite „Diagnosebericht — Flottenstandard“, `Entwicklung/
CLAUDE_ADMIN_UI.md` § „Diagnosekarte und Reiter“): die Karte, `diagnosticsApi.ts`, `diagnosticsTexts.ts`, `tabMemory.ts`
und unter `src/lib/diagnostics/` `byte-ring`, `log-ring`, `placeholders`, `report-file`, `report-jobs` sind Stufe-1-Master,
byte-gleich. Der Ablauf (`start` sofort, `result` alle 2 s, weil der Admin-Browser jede Antwort nach 30 s abbricht; Bericht
nur im Speicher bis zum Abholen; Rahmen mit `readMe`, Version, Zeit, `connected`; Dateiname) gehört dem Master `ReportJobs`.
yamaha liefert nur `YamahaReportSource` (`diagnostics-handler.ts` — der Dateiname bleibt, Wächter Y-11 liest ihn): Geräte,
das Live-Lesen eines verbundenen Receivers (der Mitschnitt wird davor genommen) und den Inhalt (`report.ts`
`buildReportBody`).

- **Auslesen nur lesend, über die bestehenden Clients und ihre Befehls-Schleuse** (`lib/diagnostics/device-capture.ts`,
  eingehängt in `attempt-device.ts` per `TransportConnectionAdapter.readWith`, durchgereicht Handle → Supervisor): YNCA
  `AVAIL`-Probe + Katalog-`=?` der anwesenden Subunits (`YncaClient.capture`, jede empfangene Zeile wörtlich), MusicCast nur
  Endpunkte `get*` (`YamahaYxcClient.read` weist alles andere ab, bevor es das Gerät erreicht), XML `desc.xml` + GET je Zone/
  Quelle. Antworten im Format der Inventar-Fixtures — ein Nutzerbericht wird zum Fixture. Kein Einlesen, kein Owner-Wechsel.
- **Bericht** (`report.ts`): Umgebung (Node, js-controller, **musiccast-Adapter direkt gelesen**: `status` = not installed /
  installed, no instance / installed, switched off / switched on, not running / running, je Instanz `enabled` + `alive`;
  dazu Push-Port :41100 belegt?), Gerät, Zuständigkeit je Datenpunkt, Rohantworten, Profil (`native` plus der Eintrag aus
  `profiles.json` unter `capabilityProfile`), Objektbaum mit
  Werten, Logzeilen (`LogRing`, alle Stufen inkl. debug, auch bei Loglevel info).
- **Mitschnitt** (`traffic-recorder.ts`, krobi-Plan 2026-10-06, nur im Speicher — nach Neustart leer): je Gerät ein Recorder
  in `main.ts` (`recorders`, über Neuverbindungen hinweg), gefüttert an den Draht-Nähten (`recorded-transports.ts`: YNCA-Socket-
  Fabrik, MusicCast-Transport, XML-Poster/-Getter — nie in den Clients, so hört er auch Marker und Rücklesungen), MusicCast-
  Ereignisse roh über `register(…, onRaw)`. Je Quelle ein Ring mit Byte-Grenze (YNCA/MusicCast 256 KB, XML/Ereignisse 128 KB);
  Wiederholtes zählt hoch statt zu stapeln (Spielzeit wird beim Vergleich ignoriert); ein Eintrag über 64 KB bleibt nur mit
  Größe stehen, nie halb. Dazu die letzten 30 Befehle je versuchtem Protokoll mit Ausweichgrund (`routeWrite`, offline
  verworfen im Supervisor), 50 Verbindungsereignisse mit dem Grund je Protokoll und die Zuständigkeiten der letzten
  Verbindung. Der Bericht nimmt den Schnappschuss VOR seiner Live-Abfrage (`trail()`), sonst schöbe diese die Vorgeschichte
  aus den Ringen. Nichts davon wird Datenpunkt (Y-24). „Getrennt seit“ nimmt nach einem Neustart (Verlauf ohne
  „disconnected“) die letzte Änderung von `info.connection` des Geräts, solange es `false` sagt.
- **Platzhalter** (Master `placeholders.ts`: Adressen, MACs, Mail per Form; Namen als ganzes Wort): yamaha sammelt in
  `personal-values.ts` (`PersonalValues`), was keine Form hat — Seriennummer/MAC/SSID/Netz-/Standort-/Zonennamen aus ihren
  Fundstellen (YXC-Schlüssel, XML-Tags, YNCA `ZONENAME`), UUIDs (`analytics_info`, UPnP-UDN), Eingangsnamen (krobi
  2026-10-06; YNCA `INPNAME…`, MusicCast `input_list`, XML `Input_Sel_Item`, `input`-Dropdown — nur, wo sie vom Werksnamen
  abweichen) — und meldet sie mit `name()`; Geheimnisse leert `blankSecrets` vorher. Ein Name nur aus Protokollwörtern
  („Radio“) wird nicht ersetzt — der Master ersetzt ganze Wörter mit `_`/`-` als Grenze und träfe sonst `net_radio`.

## Chroniken — verlegt nach `.claude/dev-history.md` (2026-09-21)

Die datierten Audit-, Umbau-, Plan- und Stand-Abschnitte stehen wörtlich in `.claude/dev-history.md`, Eintrag „2026-09-21 — Aus CLAUDE.md verlegt“ (lokal, gitignored). Dort liegen:

- Geräte-Wahrheit statt Alt-Adapter-Erbe (Umbau nach der RX-V6A-Komplett-Ernte 2026-09-01)
- Objektbaum 2.0.0 — „Läuft gerade" statt 16 Kopien (2026-09-01)
- In-Depth-Audit 2026-09-03 (v2.2.0) — Regeln, die im Code stehen müssen
- Voll-Audit 2026-09-06 — Regeln, die im Code stehen müssen
- Voll-Audit 2026-09-02 (v2.0.4) — Regeln, die im Code stehen müssen
- Aufräumen, Identität und Ruheform (Fehler-Audit 2026-09-02)
- Audit-Umsetzung 2026-09-12 (v2.9.0) — Regeln, die im Code stehen müssen
- Bugfix 2.9.1 — die Netzsuche abzuschalten ist KEIN Löschbefehl
- In-depth 2026-09-17 (v2.11.0) — Regeln, die im Code stehen müssen
- Audit 2026-09-15 (v2.10.0) — Regeln, die im Code stehen müssen
- Stand
- Die Bildschirm-Fernbedienung auf allen drei Protokollen (v2.4.0, #613)
- Fähigkeiten kommen vom Gerät (v2.6.0, Audit + Plan 2026-09-09)
- Phase 2 des Fähigkeits-Plans (v2.7.1): ein Profil, schnellerer Erst-Sweep, Baum folgt dem Gerät

## Geräte-ID (3.0.0, krobi 2026-09-25)

**Die Objekt-Id ist Modell + die letzten 4 Stellen der Seriennummer, klein** (`device-id.ts` `serialId`, `wx-030-2b3c`);
gleiche Endung bei gleichem Modell → das zweite (nach Seriennummer sortiert) die ganze Seriennummer; ohne Seriennummer
das Modell mit `-2`/`-3` (`modelId`); ohne Modell der getippte Name oder die IP (`nameId`). Vorbild homeconnect.
**Einmal festgelegt, gespeichert, nie neu abgeleitet:** die Id ist die Objekt-Id des Geräteobjekts, das auch den Platz in
der Liste trägt (Abschnitt „Geräteliste in den Geräteobjekten“); `rowDeviceId` fällt nur für Zeilen ohne `id` (die
Übernahme einer Tabelle von vor 3.0.0) auf die 2.x-Formel `sanitizeId` zurück. **Umzug** (`migrateDeviceIds`, VOR allem anderen in `onReady`):
die entschiedene Id steht als `native.nextId` am alten Geräteobjekt, den Umzug fährt der Flotten-Master `moveDatapoints`
(`datapoint-move.ts`: Journal, Objekte samt Aufzeichnung, Werte, Räume, Funktionen, Aliase, Löschen — die Wurzel zuletzt). Sein
Löschen ist `finishMove`: erst wird das neue Geräteobjekt fertig gestellt (`settledDevice`: Platzhalter-Name, Label und
`entered.name` auf die neue Id, `nextId` weg, `native.idScheme = 3`) und das Profil übergeben, dann gehen die alten Ids. Bis
dahin liest `deviceListsOf` das Gerät nur unter der alten Id. Ein abgebrochener Umzug läuft über `nextId` oder das Journal
(`resumeMoves`) erneut. **3.0.0 bis 3.4.0 schrieben das Journal OHNE Namensraum:** `moveStore` lehnt eine Ziel-Id außerhalb der
Instanz ab (sonst läge das Gerät außerhalb und wäre hier gelöscht), der alte Baum bleibt, die Id wird neu entschieden.
Was der Start nicht entscheiden kann, entscheidet `checkIdDecision` beim ersten
Kontakt und schreibt NUR `native.nextId` — der Umzug läuft beim nächsten Start; nie ein eigener Neustart (Wegwerf-Umgebungen
starten nicht neu, ein gescheiterter Umzug hieße Neustart-Schleife). Belege: `.claude/dev-history.md` 2026-09-25.

## Geräteliste in den Geräteobjekten (krobi 2026-11-05 22:46, Werkbank-Runde 170)

Jedes Gerät steht in seinem eigenen Geräteobjekt: getippt in `native.entered = { name, ip }` (`name` = die Id; beim
0.5.4-Receiver seine alte Adresse — sie markiert das Gerät, das seinem Receiver folgt, `parseDevices`), gefunden in
`native.found` (`storedFound`: Adresse, Identität mit beiden Schlüsseln, Modell, Dienste). `lib/device-list.ts`
`deviceListsOf` liest beide Listen aus `getDevicesAsync()` (nur die eigenen Geräte der obersten Ebene; ein Gerät mitten im
Id-Umzug zählt einmal). Vorbild shelly 12.0.0 / homewizard ab 0.3.0. Ein Geräteobjekt zu schreiben startet nichts neu: die
Karte schreibt das Objekt, `deviceListChanged` → `followDeviceList` startet neue Geräte, verbindet geänderte Adressen neu und
schaltet die Suche um (`listChangedEarly`, solange der Empfänger noch nicht steht). `excluded.json`/`ignored.json` bleiben
Dateien im Datenordner; `DeviceStores` hält alle drei Listen auf einer Kette (gefunden = die Geräteobjekte).

**Übernahme** (`takeOverDeviceLists`, nur solange das Instanz-native `devices`/`ip`/`IP` trägt): die Zeilen gehen in
`native.entered` (die Tabelle gewinnt; ein auf der Karte gelöschtes Gerät — Ausschluss vorhanden, kein Objekt mehr — bleibt
gelöscht, denn eine vor dem Umzug geöffnete Einstellungsseite speichert die alte Liste zurück; eine seither auf der Karte
geänderte Adresse fällt dabei zurück wie unter 3.3.0, dessen Karte dieselbe Tabelle schrieb — nach dem Server-Vortest
tragen die Objekte noch das `entered` des Testbaus, und die zurückgespielte Tabelle ist die Wahrheit), `discovered.json` geht in
`native.found` (ohne ungültige, reservierte und ausgeschlossene Ids; verweigert, solange eine Ausschlussliste nicht lesbar
ist). Erst wenn alles gelang, verlassen die Schlüssel per `DEVICE_LIST_DROPS` die Einstellungen im einen
Einstellungs-Schreibvorgang des Starts (`migrateInstanceSettings`, der Start endet dort); bis dahin übernimmt jeder Start
erneut, und kein Gerätebaum wird gelöscht. Nur dann gibt `handOverVolumePercent` den Prozent-Schalter von 2.8.0 an jedes
bekannte, nicht ausgeschlossene Gerät (false bei unlesbaren Geräteobjekten). `discovered.json` bleibt liegen und wird nie
mehr geschrieben. Eine Rückkehr auf 3.3.0 findet eine leere Tabelle und löscht beim Start die Bäume der getippten und der
erst unter 3.5.0 gefundenen Geräte.

## Identität, Löschen, Wiederfinden (2.12.0, 2026-09-22)

**Ein Gerät ist seine Seriennummer, nicht sein Name und nicht seine Adresse.** `lib/device-identity.ts`:
`DeviceIdentity { serial?, mac? }`, `identityFrom` (hex, nie nur Nullen — die bereinigten Fixtures tragen
`00000000`/`RXV6A0000`, zwei solche Geräte sind NICHT eines), `sameDevice` (serial ODER mac gleich, beide
gesetzt), `mergeIdentity`. Drei Quellen liefern dieselbe Nummer (am RX-V6A gemessen): UPnP `<serialNumber>`

- UDN-MAC (die Suche, `discovery.ts` `parseYamahaDescription`), YXC `getDeviceInfo.system_id`/`device_id`
  (ProbeMemory `yxcDeviceIds`, NICHT Teil des Validierungs-Strings `yxcIdentity`), XML `System_ID` (schon in
  `xmlIdentity`); `DeviceProfileStore.identity()` leitet sie ab, `main.ts` `learnIdentity` schreibt sie an
  `deviceRecords`, `native.identity` und — bei gefundenen Geräten — in `native.found` (`rememberIdentity`). **Die Objekt-Id wird
  einmal festgelegt und nie neu abgeleitet** (Abschnitt „Geräte-ID“); die Identität ist der Abgleichsschlüssel
  DANEBEN. `mergeDiscovered` matcht zuerst nach Identität (Umbenennung + Umzug halten den Baum), dann nach dem Namen
  (2.x-Id oder heutige Namens-Id) — nie über eine widersprechende Identität und nie von einem Fund OHNE Identität auf
  einen Datensatz MIT Identität; neue Funde bekommen `deviceIdFor`; `mergeIdentity` ERSETZT bei widersprechender Seriennummer.

**Drei Herkünfte** (`DeviceSource`): `manual` = getippt → Adresse gilt, volle Konsequenz, der Adapter folgt
nicht (eine `warn`-Zeile je neuer Adresse, `warnedElsewhere`); `migrated` = die Zeile der 0.5.4-Migration
(`isDottedQuad(name)` — `legacyDeviceRow` schreibt so; `addDevice` speichert eine getippte Zeile als
`{ id, name: id, ip }`, der Name ist nie eine IP, also bleibt sie `manual`) → folgt dem Gerät und schreibt die neue Adresse in
`native.entered.ip` seines Geräteobjekts (`updateEnteredAddress`, kein Neustart); `discovered` → folgt. Unter `auto` zählt
nur eine GETIPPTE Zeile als „Liste gefüllt" (`searchesTheNetwork`), sonst wäre eine migrierte Anlage nie zu finden. **Eine
Suche läuft nie vor den getippten Geräten** (`autoDiscover` mit getippten Geräten: Hintergrund) — ein Fund wird gegen
die LAUFENDE Menge gelesen, sonst würde ein umgezogenes Gerät als Fremder ein zweites Mal gestartet.
`absorbFinds` ist der EINE Merge-Pfad (Suche und NOTIFY): Fund an der eigenen Adresse einer Zeile lehrt ihr
die Identität; Fund mit der Identität einer migrierten Zeile woanders = Umzug; einer manuellen = Warnung;
**Waise gleichen Modells** (`orphanOfModel`): ein Fremder gehört zur einzigen migrierten Zeile ohne Identität,
die BEWIESEN offline ist (`failedOnce` — ein Versuch scheiterte, keiner gelang seither; „noch nicht
verbunden" ist nicht offline) und deren gemerktes Modell (`DeviceProfileStore.model()`) passt.

**Offline in Sekunden, nicht Minuten** (Server-Test 2026-09-22 10:41, stromloser RX-V6A stand 2 min später noch
„verbunden"): `info.connection` fällt erst mit dem LETZTEN Transport, und MusicCast urteilt nach drei
Fünf-Minuten-Polls — bis 15 min. Seit demselben Tag fragt `MultiTransportHandle.handleTransportDrop` beim ersten
Abriss die übrigen Transporte sofort (`TransportConnection.verifyAlive?()`, optional; YXC + XML: EINE Statusabfrage
der ersten Zone, Fehlschlag = `dropDetector.report()`, gleichzeitige Frager teilen eine Frage; YNCA urteilt selbst
über sein Keepalive) — ein stromloses Gerät ist damit ~93 s nach dem Stecker offline (gemessen; YNCA 90 s + eine Abfrage),
und die schnelle Suche hängt sich dahinter. Nadeln Y30–Y32.
Ein Gerät NUR mit MusicCast hat keinen zweiten Transport, der den Abriss meldet: es fragt deshalb jede Minute nach
(`LIVENESS_MS`, Takt der XML-Abfrage; ein Ereignis seit der letzten Frage gilt als Lebenszeichen und fragt nichts) und
gilt nach drei unbeantworteten Fragen als weg — ≤ 3 min statt bis 15 min (Inventar-Suite „counterpart gone and back“,
Flotten-Frist 300 s, 2026-10-06).

**Umgezogen oder aus:** Der Verlust EINES Transports (`setTransports` schrumpft) stellt die Suche mit kurzer
Drossel scharf (`REDISCOVER_QUICK_INTERVAL_MS` 20 s, danach die 5 Minuten) — vorher meldete das Handle „weg"
erst nach dem LETZTEN Transport (YXC: 15 min). Der passive Hörer `lib/ssdp-listener.ts` (Port 1900,
`reuseAddr`, Membership je Such-Interface, Muster fakeroku) hört `NOTIFY ssdp:alive`: bekannte Adresse →
nichts; unbekannte → höchstens einmal je Minute (`NOTIFY_PROBE_THROTTLE_MS`) `probeDescription` → derselbe
Merge-Pfad — scheitert der Abruf (Boot-Alive vor dem HTTP-Server), nach 5 s erneut (`NOTIFY_RETRY_MS`). **Der Umzug
wartet auf den laufenden Versuch der alten Adresse** (`awaitSettled`, wie das Löschen) — sonst schreiben zwei
Supervisoren dasselbe `info.*`. Code-Nachweis des IP-Pfads mit dem Advisor 2026-09-22 (kein Hardware-Test). Bind-Fehler = eine `warn`-Zeile, weiter mit periodischer Suche. Findet eine Suche ein offlines
Gerät nirgends, sagt EINE `debug`-Zeile je Ausfall „not found on the network — keeping its objects"
(`reportedMissing`), nichts ändert sich. **Läuft KEIN Gerät, sucht der Adapter alle 5 min weiter** (`scheduleIdleSearch`,
derselbe Timer wie die Wiedersuche) — sonst hinge ein später eingeschaltetes oder gerade wieder zugelassenes Gerät allein
am NOTIFY. **Log-Regel für Suchen:** was auf `info` angekündigt wird, meldet auf `info` sein Ergebnis — die Startsuche
schließt mit „network search finished — found N / no Yamaha device answered", eine vom Nutzer ausgelöste Suche
(`rediscoverNow`) sagt „searching the network for X" und „X: not on the network right now — admitted again …"; die
Hintergrund-Polls bleiben `debug`. **Ein Gerät, das aus ist, ist aus** (krobi 2026-09-22: kein Adapter der Flotte
meldet ein offlines Gerät im Log): „no reachable transport" ist seit demselben Tag `debug` statt `warn`, die
Dedup-Klasse `ReachabilityDedup` (warn einmal, dann debug) ist mit ihrer Nadel W8 (Welle 3 + Sammeltabelle)
entfernt — `info.connection` trägt den Zustand. Dasselbe gilt für die Rückkehr: die `ready`-Zeile steht je Adapterlauf einmal auf `info`
(`firstReady`, `main.ts` `readyShown`), jede Rückkehr nach einem Abriss auf `debug` (Inventar-Suite „counterpart gone
and back“, 2026-10-06); die Bereit-Zeile nach einem Firmware-Update (Y-21) bleibt `info`.

**Löschen ist endgültig** (`device-management.ts` `deleteDevice`): Bestätigung in der UI VOR dem Handler
(dm-utils `confirmation` am Deskriptor, Text nennt die Datenpunkte — `showConfirmation` im Handler wartete
ohne Timeout, und der Tabellen-Write des manuellen Zweigs startete die Instanz mitten im Handler neu: der
Balken), dann Ausschluss ZUERST (`excluded.json` `{id, ip, identity}`; das 2.x-`string[]` `ignored.json` wird nur
noch gelesen und beim Wiederzulassen gekürzt, A31; `isExcluded`: Id, Identität, oder Adresse NUR bei Eintrag ohne Identität),
dann `removeDevice` (Stopp + Baum samt Geräteobjekt und damit sein Platz in der Liste, beide Zweige; antwortet `gone` —
steht das Objekt noch, sagt der Dialog es; EINE `info`-Zeile „device deleted — removed N datapoint(s)", gezählt wie
die Bilanz: nur `state`-Objekte — krobi 2026-09-22 nach dem Server-Test), Antwort `{ delete }`, und `deviceListChanged`
erst hinter der Antwort. `main.ts` `removed` hält ein in dieser Sitzung gelöschtes Gerät aus einer bereits laufenden
Suche heraus. Rückweg: „+ Hinzufügen" (hebt Id- und Adress-Ausschluss auf) oder die Instanz-Aktion
„Ausgeschlossene Geräte…" (`excludedDevices`, Häkchen → beide Listen bereinigt → `rediscoverNow(lifted)`
räumt `removed` und sucht sofort).

**Nicht blind probieren** (`attempt-device.ts`): innerhalb einer Serie fehlgeschlagener Versuche probieren die
Wiederholungen nur die Transporte, die die UPnP-Beschreibung belegt (`services` — YXC/XML; YNCA steht nie
drin und wird immer probiert); der ERSTE Versuch nach jedem Erfolg (Start, erster Reconnect nach Abriss) ist
voll (`failedInARow` in `startDevice`) — ein Firmware-Update, das MusicCast bringt, reißt die Verbindung und
wird genau dort gesehen. Ohne Beschreibung (getippt, migriert) immer alle drei.

**Der Start-Pfad konsultiert die Ausschlussliste ebenfalls** (`autoDiscover` filtert `known` durch `isExcluded`,
Nadel Y29): scheitert das Löschen des Geräteobjekts, steht ein ausgeschlossenes Gerät noch mit `native.found` da — ohne den
Filter (`rememberedDevices`) liefe es beim nächsten Start wieder, Löschen per Neustart rückgängig.

**Wiki-Stil (krobi 2026-09-22, govee als Maß):** Startseite = Begrüßung, Themen, Issue-Link — keine Protokoll-Tabelle
(die steht auf Protocols); im Fließtext keine Versions-Marker („seit 2.x", „(ab 2.12.0)") und keine Rückblicke („bis
2.11.0 …"), keine Zahlen ohne Nutzen (Anfragen/s, Datenpunkt-Zahl, „90 % der Skripte"), keine Port-/Hörer-Mechanik
(41100, 1900, `SSDP listener unavailable`). Das Wiki beschreibt den heutigen Stand; die Historie ist der Changelog.

Beleg: Chat-Analyse 2026-09-22 + vier Advisor-Runden + Server-Test, Mutationswelle 19 (Y1–Y50), Chronik in `.claude/dev-history.md`.

## Netzwerk-Adresse (Flottenregel Runde 87, umgesetzt 2026-10-06)

Die in den Einstellungen gewählte Adresse (`bind`, jsonConfig `type: "ip"` — die eine Schnittstelle des Adapters, Flottenstandard
„eine Schnittstelle“, Prüfpaket `listen-port-declaration` R9; die Admin-Portprüfung liest sie neben `port`) ist die einzige, auf der der Adapter
lauscht, sendet und verbindet: SSDP-Suche und -Hörer, YNCA-TCP, MusicCast- und XML-HTTP, der Fund-Abruf und der
MusicCast-Ereignisport (gebunden auf die Adresse, die Geräte schicken ihre Ereignisse an die Quelle der Anmeldung).
Was „alle Adressen“ heißt und ob der Rechner eine Adresse trägt, steht im Flotten-Master `lib/network-address.ts`;
`lib/source-address.ts` hält nur die Entscheidung dieses Starts (`decideSourceAddress` in `onReady`, `localAddressOption`
für die Clients). Eine Adresse, die der Rechner nicht trägt, fällt auf alle Adressen zurück, mit genau einer `warn`-Zeile.
Bewacht von den Inventar-Suiten `chosen network address` / `missing network address`.

**Abgelehnte Einstellung:** nur `discovery` mit einem Wert, den die Auswahl nicht anbietet (`lib/discovery-mode.ts`,
`SettingsError` als erstes in `onReady`, Exit-Code 11). Ein fehlender oder geleerter Schlüssel ist `auto`; ein unbrauchbares
`xmlPollInterval` fällt auf 60 s, eine fremde Adresse auf alle zurück — beides hält die Instanz nie an.

## Erreichbarkeit + Anspruch: zwei Regeln, die v1.5.0 eingezogen hat

**1) Kein Anspruch ohne Nachweis (#613):** ein Transport beansprucht `player.browse.*` erst, wenn eine Probe es
belegt (YNCA `LISTINFO=?` mit Listen-Feldern; die Absagen `@UNDEFINED`/`@RESTRICTED` tragen keinen Subunit — es zählt
das AUSBLEIBEN einer Antwort), und bei `MAIN:PWR != On` wird nicht geprobt. Beweist eingeschaltet KEINE Quelle eine
Liste, entscheidet eine geklammerte Probe: nur `@UNDEFINED` heißt „kein Menü“, `@RESTRICTED` (Netzmodul noch nicht bereit)
lässt den Anspruch unbewiesen stehen wie im Standby — sonst entfernte ein im selben Lauf abschließendes Einlesen das Menü. **YNCA-Fähigkeitsbeweise (Menü,
Tasten-Dialekt, Zonen-Tastenfelder) werden gemerkt wie die XML-Probe (`yncaBrowseSources`, ein Beweis wird nie durch eine
spätere Absage verkleinert); fehlt einer beim Verbinden, holt `PWR=On` oder eine vom Gerät selbst gesendete Listenzeile ihn
nach, und YNCA übernimmt das Menü in derselben Sitzung — einmal, gemerkt im Fähigkeitsprofil.** Ein leeres XML-Menüfenster direkt nach dem Quellenwechsel gilt
nicht als Menü: `Jump_Line 1` (2008er: `Page Up`), dann bis 20 × 1 s nachlesen. **2) Gemerktes darf keine Verbindung
vortäuschen:** der YXC-Start ist nur erfolgreich, wenn eine Zone wirklich antwortet — der Zonen-Status ist die
einzige Start-Anfrage, die immer ans Gerät geht. Belege und Prüfstand in `.claude/dev-history.md`.

## Datenpunkt-Bilanz im Log (v1.5.0, beszel-Form)

EINE `info`-Zeile `Object tree updated: created N datapoint(s), removed M datapoint(s)`, still bei
0/0 — die drei früheren Lösch-Zeilen (vorherige Konfiguration / umbenannt / abgeschaltete Gruppe)
stehen jetzt auf `debug`. Zwei Eigenheiten gegenüber beszel: (a) Es wird ein Startschnappschuss
gebraucht (`snapshotExistingDatapoints`, VOR Aufräumen und Verbinden), weil `upsertObject` bei jedem
Anfassen `extendObject` fährt — sonst meldete jeder Neustart den ganzen Baum als neu. (b) Geräte
verbinden asynchron und parallel, deshalb ein 5-Sekunden-Nachlauf (`DATAPOINT_BALANCE_SETTLE_MS`)
statt einer Zeile je Gerät: EINE Umschaltung, EIN Ergebnis. Gezählt werden NUR `state`-Objekte,
nicht die Kanäle/Geräteknoten drumherum. Regel-Herkunft: Memory `feedback_adapter_verantwortet_datenpunkte`.
**Aufräumen nie gefüllter Datenpunkte:** nur beim Abschluss eines Einlesens (`settleDeviceTree`, Abschnitt „Einlesen und
Eingelesen“) — nie beim Verbinden, nie im Bilanz-Durchgang.

## Namen sind Übersetzungsobjekte (2026-09-02, Gate-Pflicht)

`common.name` jedes States und Kanals ist ein Objekt über **elf Sprachen**, nie ein fester String
(Kernteam-Linie mcm1957, nut2 #15; ioBroker löst selbst in die Sprache des Lesers auf). Umgesetzt
in `lib/i18n.ts`: `tName(key, …args)` baut das Objekt aus **`admin/i18n/<lang>.json`** — denselben
Dateien, aus denen die Konfigurationsseite liest. **Der Schlüssel ist ein Bezeichner** (`adaptiveDRC`, seit
2026-09-03 Flottenstandard), eine Sprache ohne Eintrag fällt auf den ENGLISCHEN Text zurück, nie auf den Schlüssel, und
der Typ `I18nKey` macht einen Tippfehler zum Compile-Fehler.

- **Bewusst NICHT adapter-core `I18n`:** dessen `getTranslatedObject` **wirft**, solange `init()`
  nicht lief — damit hinge jeder Objektname an der Startreihenfolge, und die reinen Katalogmodule
  (samt ihrer Unit-Tests) zögen die ganze Adapter-Laufzeit mit herein. **Seit 3.1.3 läuft `await I18n.init()`
  trotzdem als ERSTE Anweisung in `onReady`, und erst danach entsteht der Gerätemanager** (Flotten-Prüfung
  `i18n-before-messages`: js-controller liefert Nachrichten vor dem Ende von `onReady`, dm-utils hört ab seinem
  Konstruktor) — die Namen bauen weiter über `tName`. Fehlertexte über den Flotten-Master `lib/err-text.ts` (`errText`),
  der frühere Zwilling `errorMessage` in `util.ts` ist weg.
- **Zwei Wege, je nachdem WANN der Name gebraucht wird.** Die drei Protokoll-Kataloge sind
  Modul-Konstanten (vor jedem Adapterstart ausgewertet) → sie tragen den **Schlüssel** (`nameKey`
  auf `CatalogEntry`, `common.nameKey` bei XML/YXC, `CHANNEL_NAME_KEYS`), und die Objekt-Bauer
  (`catalogToObjects`, `xml/device-controller`, `yxc/object-mapper`) lösen ihn auf. Alles, was zur
  **Verbindungszeit** gebaut wird, umschließt sein Literal direkt mit `tName(...)`.
- **`io-package.json` instanceObjects** tragen das fertige Objekt; der zentrale
  `sync-iopackage-from-i18n.py` hält sie an `admin/i18n` (yamaha ist dort eingetragen).
- **Kein Gerät trägt zwei gleichnamige Datenpunkte, in keiner Sprache** (Flottenregel D19, krobi 2026-10-29): `main.ts`
  `upsertObject` schreibt jeden State-Namen durch `catalog/qualified-name.ts` (Zone vorn: „Zone 2 Stumm“, Quellen-Preset:
  „Internetradio: Speicherplatz aufrufen“), Listenplätze nennen Liste und Platz selbst (`list-slots.ts`, „Favoriten 3: Name“); die Id
  bleibt, eine bestehende Installation bekommt den Namen beim Einlesen nach dem Update. Bewacht von `parity.test.ts`
  („names no two datapoints of one receiver alike“). Ein Text-Datenpunkt hat die Rolle `text`, nie `state`.
- **Plain string bleibt, was vom GERÄT kommt:** die Id eines gefundenen Geräts, ein
  MusicCast-Wochentag-Weckkanal, der großgeschriebene Id-Rest eines nicht gelisteten Kanals. Da
  gibt es nichts zu übersetzen.
- **⚠️ Der Quelltext ist nur die halbe Miete — der Name muss auch BESTEHENDE Objekte erreichen**
  (live gemessen nach dem 2.1.0-Update, Gate/Lint/Tests/Mutation alle grün, im echten Baum trugen
  trotzdem NEUN Datenpunkte den alten festen Namen). Zwei Ursachen derselben Form: ein mit
  `setObjectNotExistsAsync` angelegtes Objekt wird nie wieder angefasst (der Geräte-Kopf —
  `info.model`/`info.firmware` kamen nur richtig heraus, weil ein Katalog-Eintrag sie überschreibt),
  und der js-controller lässt das `common` eines BESTEHENDEN `instanceObjects`-Objekts bei jedem
  Update in Ruhe (die eigenen `info.*` des Adapters). Beide werden seit 2.1.1 bei jedem Start per
  `extendObject` geschrieben (merged → Aufzeichnungs-Einstellungen des Nutzers überleben).
  **Prüfung dafür: `python3 Entwicklung/scripts/check-live-tree.py yamaha` nach dem Server-Update** —
  das ist die Hälfte, die kein statisches Gate sehen kann.

## Portierungs-Referenz (lokaler Recherche-Ordner, NICHT im Adapter-Repo)

Alt-Code der Übernahme als Portierungs-Quelle — 2026-08-01 aus dem publizierten Adapter ausgelagert
(erzeugte sonst repochecker-Findings: fehlende Abhängigkeiten, altes `utils.adapter`-Muster, native Timer);
per git-Historie + dort weiter abrufbar:

- `main.js` — XML-Befehle (via `yamaha-nodejs-soef`) + YNCA-Echtzeit-Events (via `y5`).
- `discover.js` — SSDP-Discovery (Quelle Phase 6).
- `soef.js` / `tools.js` — Alt-Helfer.

## Community-Status (seit 2026-08-18 — ÜBERNOMMEN)

Der Adapter lebt im Community-Repo `iobroker-community-adapters/ioBroker.yamaha` (krobi = Maintainer,
push/triage — Repo-Einstellungen/About nur via mcm/Org). **Community-Standard gilt:** Release-Branch
**`master`** (Arbeit auf `developing`, die CI prüft seit 2026-08-23 BEIDE Zweige — vorher fiel ein nur
unter Windows roter Test erst am Release-Tag auf und verbrannte v1.1.0; `deploy` hängt am Tag, aus
einem Push auf `developing` wird nie ein Release), Changelog-Bullets mit `(krobipd)`-Präfix, Community-CI (KEINE Fleet-Jobs
repochecker-version-gate/workflow-lint/adapter-inventory/ci-passed, kein push-`paths-ignore` seit mcm1957s `2dfd1d6`
vom 2026-09-25; Bots `automerge-iobroker-bot`/`auto-merge.yml`/dependabot in
Community-Form), Asset-URLs auf `iobroker-community-adapters/…@master`. Das Fleet-Tooling erkennt das
automatisch an `package.json repository.url` (`scripts/_community.py`). Der alte krobipd-Fork ist
archiviert; Historie beider Linien steckt via ours-Merge im master.

**v1.0.0 = Übernahme-Release** mit `common.messages`-Update-Warndialog (oldVersion<1.0.0, warn,
agree/cancel): Komplett-Neubau, Objektbaum neu, Alt-Datenpunkte werden entfernt, IP wird übernommen.
Der Upgrade-Pfad vom Ur-Adapter 0.5.4 ist test-bewiesen (`pure-helpers.test.ts` „upgrade path"):
`legacyDeviceRow` (config.ip/IP, Hostname ok, `:port`-Suffix wird gestrippt) + `cleanupStaleObjects`
räumt den KOMPLETTEN Alt-Baum (47 Instanz-Objekte + dynamische `Realtime.*`/`SystemConfig.*`/`inputEnum`).

**Update-Meldungen (`common.messages`, sieben: 1.0.0, 2.0.0, 2.2.0, 2.8.0, 3.0.0, 3.1.0 — `player.playback` nach Rollenkatalog —, 3.3.0 — Adaptive DRC als Schalter, MusicCast-`sleep` als Text, Zone-B-Name unter `zoneName`, `advanced.inputNames.*` entfallen) folgen seit 2026-09-27 der Flotten-Form:**
Titel = die Warnung, Text je Sprache ≤ 200 Zeichen mit einem Beispiel alt → neu, `link` auf die englische Wiki-Seite
`Upgrade` (Gate `audit_upgrade_messages_short`, `CLAUDE_CONSISTENCY.md`).

## Design-Entscheidungen (belegt, nicht wieder aufmachen)

- **Objektbaum = sauberer Neuschnitt** (Greenfield), yamaha-Nutzer per one-shot-Migration; musiccast-Nutzer
  nicht migrierbar (fremder Namensraum) → freiwilliger Umstieg + Doku.
- **Manifest bleibt auf der released Version** — den Bump macht `npm run release`.
- **Sentry seit v1.5.0** auf krobis eigenem power-dreams-Projekt (de.sentry.io, EU) — dieselbe DSN wie die übrigen Adapter, NICHT der geerbte community-DSN (der wurde bei der Übernahme entfernt). Details: Memory `reference_sentry_integration`.
- **Bei MusicCast-Befehlen gilt die Yamaha-App** (krobi 2026-12-23): Schreibt ein fremdes Projekt einen Befehl anders als Yamahas
  App „MusicCast Controller“, bleibt es bei dem der App. Bekannte Abweichungen (gelesen gegen App 7.01):
  `setAuroMaticPreset?type=` (adorobis/ha-musiccast-extras und `pyamaha-yec` 0.7.0: `preset=`), `setAuroMaticStrength?strength=`
  (ha-musiccast-extras: `value=`), `setSurroundDecoderType` (`pyamaha-yec`: `setSurrDecoderType`).
- **Ersatzweg mit `next` — nur für den Auro-3D-Hörmodus (`sound.auro3dMode`) und das Auro-Matic-Preset (`sound.auroMaticPreset`),
  für keinen anderen Befehl** (krobi 2026-12-23): Der Adapter schickt zuerst den gewählten Wert. Lehnt der Receiver ihn ab, obwohl er
  ihn selbst in seiner Liste führt, schaltet der Adapter mit `next` weiter, bis der Status den Wert meldet, höchstens einmal durch die
  Liste; danach gilt der Befehl als abgelehnt. Antwortet der Receiver nicht, wird nicht weitergeschaltet. Grund: Die Yamaha-App
  schaltet genau diese beiden Einstellungen nur mit `next` um. An keinem Gerät getestet (Stand 2026-12-23).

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
- **Y-11** No adapter uninstalls another one; that musiccast must be removed before the update is stated in the documentation. The one exception of its own: the diagnostics report reads the musiccast adapter (installed, instances, enabled, alive) and writes nothing. Whether an instance entered at a datapoint records values and runs, yamaha looks up before it deletes the datapoint, as the fleet standard of the two deletion options sets it for every adapter.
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

## Was die Flotten-Suiten erzwingen (Inventarlauf 2026-10-22)

Die Suiten kamen mit dem Vorlage-Merge; der erste Lauf fand sechs Adapterfehler. Belege in `.claude/dev-history.md` 2026-10-22.

- **D12:** die Bilanzzeile nennt immer beide Zahlen, angelegt und entfernt.
- **D10:** eine Nachricht, die der Adapter nicht kennt, bekommt eine Fehlerantwort.
- **DB-14:** ohne Live-Lesung nennt der Bericht den Grund als Schlüssel (`liveError`: `noAnswer`/`connectionLost`), und die
  Verlaufsereignisse sind Schlüssel (`transportDropped`, `transportBack` …), nie englische Sätze.
- **D9 mit GV-13:** eine Taste fällt auf false/ack zurück, sobald das Gerät ihren Druck beantwortet hat — genommen
  (`sent`) oder abgelehnt (`refused`); ein unbeantworteter (`unclear`) oder nie gesendeter Druck (`unavailable`) bleibt wie
  geschrieben, denn nur das Gerät bestätigt (`routeWrite` → `confirmPress`; die Suite drückt alle auf einmal, Frist 15 s;
  `press-all-buttons.test.ts` misst beides). Seit Werkbank-Runde 142 drückt D9 jede danach noch unbestätigte Taste einzeln
  nach und lässt sie true/ack:false stehen, wenn nur der Druck sie schrieb, kein Aufruf in ihrem Kontext lief und ein
  Fenster von 1 s ohne jeden Aufruf blieb (vom Adapter selbst verworfen, GV-13) — D9 dauert dadurch rund 110 s. Menüschritte reihen sich ein statt verworfen zu werden; die `BrowseEngine`
  antwortet erst nach dem Lauf (`sent`, `unclear` bei einem Fehler), YNCA-Schritte holen das Urteil über `settled()`, und
  ein Schritt ohne offenes Menü (`isOpen()` des Treibers) ist `unavailable` — jeder Treiber sendet dann nichts.
- **D6/C26b (Y-01):** eine falsche MusicCast-Antwort schreibt nichts — ein fehlendes, `null`- oder falsch typisiertes Feld
  bleibt stehen (`yxc/values.ts` `reported`, `null` nur für das ausdrücklich leere Wort), und `clearIdle` leert den
  Wiedergabe-Block nur, wenn jede Medienquelle geantwortet hat und der Zoneneingang bekannt ist (`yxc/wrong-answers.test.ts`).
  Drift gibt es nur bei JSON; dieselbe Regel „unbekannter Eingang ist kein Leerlauf“ gilt für YNCA (`seedZone`, gesät erst
  mit bekanntem Eingang), XML überspringt eine Zone ohne Play-Info-Antwort schon immer.
- **D21:** jeder HTTP-Aufruf (MusicCast, XML, Beschreibungsabruf der Suche) läuft durch `HOST_HOLD` (`lib/host-hold.ts`,
  prozessweit je Host wie `GateRegistry`): eine 429 hält den Host für ihr `Retry-After`, ab drei Serverfehlern in Folge
  wachsend 5 s → 60 s mit einem Aufruf zur Zeit; ein gehaltener Aufruf antwortet als `HttpStatusError` wie der Host.
  Seit Runde 171 hält `HOST_HOLD` außerdem jedes HTTP-Fenster aus `api-limits.json` je Receiver (ein Aufruf wartet auf
  seinen Platz, belegt ab Senden bis ein Fenster nach der Antwort); die YNCA-Verbindungen laufen durch dieselben
  Fenster ihrer Deklaration (`YNCA_CONNECTIONS`, `heldFactory` in `ynca/ynca-client.ts`), die einen Versuch über dem
  Maximum sofort abweisen statt zu warten — ein Warten hielte den MusicCast-/XML-Aufbau desselben Geräteversuchs auf.
  Ebenso jedes M-SEARCH (`SSDP_SENDS` in `network-search.ts`): ohne Platz im Fenster bleibt eine Wiederholung ungesendet
  — drei je Schnittstelle passen nur bis zu vier Schnittstellen in die deklarierten 12 je 20 s.

## Objekt-Inventar aus Fixtures (`npm run test:inventory`)

Der Nachweis, dass ein Update JEDEN Datenpunkt einer bestehenden Installation erreicht — ohne
Server, für alle Gerätetypen (Flottenstandard, `Entwicklung/CLAUDE_TEMPLATES.md`). Acht
Fixture-Geräte decken die fünf Geräteklassen aus `device-type.ts` UND alle Transport-Kombinationen
ab: MusicCast+YNCA (RX-A2070), alle drei auf EINEM Receiver (RX-V6A), YNCA allein (RX-V473, R-N500),
XML allein (RX-V3900, der 2008er Dialekt), MusicCast allein (WX-030, YSP-1600, CD-NT670D).
Die Antworten sind echte Geräteantworten aus den gebündelten
Mitschnitten, destilliert nach `test/fixtures/inventory/` — die XML-Hälfte ist von krobis eigener
Konfiguration bereinigt (Eingangsnamen auf Werkseinstellung, System-ID genullt), sie gehört nicht
in ein öffentliches Repo.

- **Zwei Dateien seit Werkbank-Runde 203:** `test/inventory-core.js` ist der Flotten-Master (byte-gleich, alle Vorlagen-Suiten),
  `test/inventory.js` trägt nur die Stellen dieses Adapters und seine eigenen Suiten in `suites(suite)`. Ein eigener Test
  steht nie in einer Vorlagen-Suite. Der Stand des Vorgängers kommt aus `previousNative()` (Gerätetabelle in den
  Einstellungen, 3.4.0).
- **Der Adapter bekommt KEINE Test-Naht.** `XmlClient`/`YamahaYxcClient` nehmen zwar einen
  einspeisbaren Transport, aber `attempt-device.ts` baut sie mit den Vorgaben, und von der
  Konfiguration führt kein Weg dorthin. Statt einen zu legen, biegt `test/inventory-hook.cjs` die
  ZIELADRESSE außerhalb des Adapters um (`NODE_OPTIONS=--require`, Routing-Tabelle über die
  Umgebung). Unbekannte Geräteadressen werden abgewiesen: eine vergessene Route fällt auf, statt
  still ins echte Netz zu gehen.
- **Drei Fallen, alle am echten Fehlversuch belegt:** (a) `net.connect(options)` reicht Node's
  normalisiertes `[options, cb]`-Array als EIN Argument weiter und markiert es mit einem internen
  Symbol — ein neu gebautes Array wird mit `ERR_MISSING_ARGS` abgelehnt, es muss an Ort und Stelle
  geändert werden. (b) MusicCast adressiert per URL-Zeichenkette, XML per Options-Objekt; wer nur
  eine Form erkennt, bekommt einen halb verbundenen Baum. (c) Was der Haken nicht sicher als
  Geräteaufruf erkennt, geht UNVERÄNDERT durch — der Adapter spricht über dieselben APIs mit der
  Zustands-/Objektdatenbank, und ein „normalisierendes" Argument dort beendet die Instanz vor dem
  ersten Gerätekontakt.
- **Der Lautstärke-Schalter wird in BEIDEN Stellungen geprüft** (seit 2.8.0): die eigene Suite „volume as percent“ startet
  alle Fixtures mit `volumeAsPercent: true` am INSTANZ-Objekt — der Umstiegs-Weg, den ein Gerät ohne eigene Antwort
  einmal erbt (2.9.0) — und sichert, dass jedes Gerät ihn als EIGENE Antwort festgeschrieben hat, dass JEDER
  `volume`-Datenpunkt jeder Zone 0…100 %, Schritt 0,5, Rolle `level.volume` und die Prozent-Erklärung trägt und dass GENAU
  dieselben Datenpunkte entstehen wie in der Vorgabe-Stellung (sonst ginge die erste Zusicherung leer durch). Am
  Vorgabe-Baum (`test/objects.inventory.json`) sichert sie: eine Skala je Gerät, jede Grenze ist die DEKLARIERTE der Zone
  (der RX-V6A meldet main 0…97 und Zone 2 0…90,5), und die mit 2.8.0 entfernten Ids fehlen.
- **Gewartet wird auf einen BAUM, nicht auf eine Zahl.** Der Gerätekopf (`info.*`) existiert lange
  vor der ersten Transportantwort, also sieht ein Baum aus lauter Köpfen „stabil" aus und das
  Inventar käme leer heraus. Erst wenn jedes Gerät mehr als seine Kopfobjekte trägt, wird auf Ruhe
  gewartet (Bilanz-Nachlauf 5 s). ⚠️ **Der ADAPTER-eigene Zweig `yamaha.0.info.*` liegt auf
  derselben Tiefe wie ein Gerätekopf** und muss am ERSTEN Segment ausgeschlossen werden — als Gerät
  mitgezählt erhöht er den Stand um eins: die Schleife steigt aus, während ein echtes Gerät noch
  fehlt, und die Zusicherung schlägt fehl, sobald alle da sind (`only 8 of 7 …`, Gate D06 rot beim
  2.5.1-Vorlauf; das Inventar selbst blieb heil, weil die Ruhe-Schleife danach den Baum fertig
  werden lässt).
- **Ein gesäter Baum ist erst gebaut, wenn das Gerät VERBUNDEN meldet**, und Ruhe heißt: der INHALT der
  verglichenen Felder ändert sich nicht mehr (nicht die Zeilenzahl) — sonst vergleicht die Aufstiegs-Suite
  einen halb gebauten Abzug (2.5.2, Beleg in `.claude/dev-history.md`).
- **`npm run build` gehört von Hand davor** — der Lauf startet den Adapter aus `build/`.
- **Die Aufstiegs-Suite vergleicht auch `icon`** (`COMPARED` in `test/inventory.js`): das Geräte-Piktogramm wird
  beim Start aus dem gemerkten Modell geheilt, und nichts anderes bemerkte ein Gerät mit veraltetem.
- **Ein Ordner mit Erklärung hat einen übersetzten Namen, und jede Id-Drift bekommt ihren Elternpfad im
  Baum-Koordinator** — beides sieht nur der GEBAUTE Baum (Beleg in `.claude/dev-history.md`).

## Tests

- **Zwei getrennte Läufe; `npm test` ist seit 3.1.3 der Flotten-Standard `test:ts && test:package`.** `test:ts` =
  vitest über `src/**/*.test.ts` + `test/standards/` — darin ist auch `src/main.test.ts`, das den Adapter GEMOCKT
  hochfährt, nicht echt. Der echte Boot-Test ist `test/integration.js` (`@iobroker/testing` startet js-controller +
  Instanz, ~30 s) an `test:integration`: die CI fährt ihn (`testing-action-adapter` ruft `test:unit` UND
  `test:integration`), im Release-Vorlauf ersetzt ihn `test:inventory` (dieselbe Startsuite). `passWithNoTests` ist
  raus — ein nicht mehr greifendes `include` muss rot melden, nicht grün.
- **Datenordner der Instanz** (`excluded.json`, `ignored.json`; `discovered.json` liest nur noch die einmalige Übernahme) ist seit 3.1.3 als
  `common.dataFolder` deklariert, damit js-controller ihn sichert; die Inventar-Suiten leeren ihn vor jedem Start
  (`clearInstanceData`), die Aufstiegs-Suite legt eine Ausschlussliste des Vorgängers zurück (`seedInstanceData`).
- **Mutationstabellen** (lokales Nadel-Repo `mutation-testing`, nicht im Adapter-Repo; ROOT = dieser Adapter):
  JEDE Tabelle mit diesem `ROOT` zählt für D09 — die fünf Wellen-Originale `mutations_yamaha.py` … `…5.py` leben
  NEBEN der Sammeltabelle `mutations_yamaha_all.py` und tragen dieselben Regeln: eine Nadel wird in JEDER Tabelle
  nachgezogen, die sie führt, ebenso jeder `EQUIVALENT`-Vermerk. Nadeln sind exakte Quellzeilen — nach Prettier
  oder einem Umbau ZUERST `mutation-test.py <tabelle> --check` (jede Nadel genau 1×), nie `build_mutations.py`
  blind. Jede neue Entscheidung seit dem Vorgänger-Tag braucht eine Nadel in ihrer Region (D09); ein
  Überlebender ist eine Testlücke. Die Wellen-Chronik (IDs, Zählstände je Welle) steht in `.claude/dev-history.md`.
- **HW-freies Testen:** `ynca`-Python bringt debug-server + echte Geräte-Logs → YNCA-Client dagegen testbar.
- **Test-Helfer liegen in `test/helpers/`, nie unter `src/**/__fixtures__`** — der Build übersetzt jedes `.ts`
  unter `src/` außer `*.test.ts`, npm liefert es aus (`src/lib/build-scope.test.ts` wird rot). JSON-Fixtures
  dürfen in `src/` liegen, solange keine Produktivdatei sie importiert.

## Doku-Flächen (seit 2026-09-11)

Drei Flächen, jede Aussage lebt an genau EINER Stelle:

| Fläche                                     | Rolle                                                                                                                     | Gate                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `README.md`                                | Schaufenster: was ist das, Voraussetzungen, Konfiguration in Kurzform, Wiki-Tabelle                                       | Konsistenz-Audit (Pflicht-Abschnitte + Reihenfolge), Prüfbot E6006     |
| `docs/en/README.md` · `docs/de/README.md`  | der Kurzweg, den ioBroker über `common.docs` ausliefert und der Admin anzeigt — kanonisch für Einrichtung und Fehlersuche | Paket-Check `common-docs` (`iobroker-adapter-checks`, `npm test` + CI) |
| Wiki (`Entwicklung/iobroker.yamaha.wiki/`) | die Tiefe: Umstieg, Protokolle, Datenpunkte, Geräte, Fehlersuche — 14 Inhaltsseiten = 7 Paare EN+DE, handgeschrieben      | Gate A13 (Form, Ids, Sync)                                             |

**Das Wiki prüft Gate A13** (`../scripts/check-wiki.py`, seit 2026-09-12): Klon sauber, Gegenstelle auf
demselben Stand, Sprachpaare, Sidebar, keine erfundene Datenpunkt-Id, neue Datenpunkt-Arten dokumentiert. Es ist
ein eigenes git-Repo (`…/ioBroker.yamaha.wiki.git`), der Release-Commit fasst es nicht an — der Wiki-Commit
wird VOR dem Release-Vorlauf gepusht, sonst hält A13 (R2). Den INHALT prüft kein Gate: nach jedem Release, das
Datenpunkte, Verhalten oder die Admin-Oberfläche ändert, gehören die betroffenen Seiten von Hand nachgezogen —
besonders `Datapoints`/`Datenpunkte` und `Upgrade`/`Umstieg`.
Die Wiki-Seite `Setup`/`Einrichtung` erklärt nur, was darunter passiert; die Einrichtung selbst steht in `docs/`
und stünde sonst doppelt.
