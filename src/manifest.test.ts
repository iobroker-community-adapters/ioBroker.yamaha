import { explanation } from "./lib/catalog/explanation";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SWITCHABLE_GROUPS } from "./lib/catalog/groups";
import { YNCA_CATALOG } from "./lib/ynca/catalog";
import { YXC_AMP_CATALOG } from "./lib/yxc/catalog";
import { XML_AMP_CATALOG } from "./lib/xml/catalog";
import { DAB_FIELDS } from "./lib/yxc/play-info";

/**
 * Manifest and admin wiring the integration boot test cannot see. Both checks here guard
 * something that stays GREEN while being broken: the adapter boots, the linter and the type
 * check pass, and only the user notices that a button or a whole datapoint group is missing.
 */
describe("io-package.json manifest", () => {
  const root = join(__dirname, "..");
  const io = JSON.parse(readFileSync(join(root, "io-package.json"), "utf8")) as {
    common?: { supportedMessages?: { deviceManager?: boolean } };
    native?: Record<string, unknown>;
  };

  it("enables device-manager messages (common.supportedMessages.deviceManager)", () => {
    // The device manager only works with this flag: without it js-controller delivers no
    // `dm:*` message, so neither the add button nor the device cards appear — yet the
    // adapter still boots green.
    expect(io.common?.supportedMessages?.deviceManager).toBe(true);
  });

  it("offers a switch and a default for every switchable datapoint group", () => {
    // Three places have to agree, and nothing else notices when they drift: the groups the
    // code knows (a datapoint's group decides whether it is created at all), the switches on
    // the configuration page, and the defaults in the manifest. Add a group in the code and
    // forget the switch, and its datapoints can never be turned off; forget the default and
    // the switch starts out empty.
    const config = readFileSync(join(root, "admin", "jsonConfig.json"), "utf8");
    for (const group of SWITCHABLE_GROUPS) {
      expect(config, `switch for group_${group}`).toContain(`"group_${group}"`);
      expect(io.native, `default for group_${group}`).toHaveProperty(`group_${group}`);
    }
    // …and nothing the other way round either: a leftover switch would offer the user a
    // control over datapoints that no longer belong to a group.
    const switches = [...config.matchAll(/"(group_[a-z]+)"\s*:/g)].map(match => match[1]);
    for (const name of new Set(switches)) {
      expect(
        SWITCHABLE_GROUPS.map(group => `group_${group}`),
        `${name} has no group`,
      ).toContain(name);
    }
  });
});

describe("every datapoint is explained", () => {
  // The object inventory shows what the fixture devices build; a catalog entry none of them builds is invisible to it.
  // The four zone/tuner tables, in BOTH entry shapes: the YNCA table carries `nameKey`/`descKey` on the entry itself, the
  // MusicCast and XML tables inside `common` (a first version read the top level only and skipped 29 entries in silence).
  it("no catalog entry goes without an explanation", () => {
    const bare: string[] = [];
    for (const entry of [...YNCA_CATALOG, ...YXC_AMP_CATALOG, ...XML_AMP_CATALOG, ...DAB_FIELDS]) {
      const shallow = entry as { nameKey?: string; descKey?: string; derived?: boolean };
      const nested = (entry as { common?: { nameKey?: string; descKey?: string } }).common;
      const id = (entry as { id?: string; state?: string }).id ?? (entry as { state?: string }).state ?? "?";
      const named = shallow.nameKey ?? nested?.nameKey;
      if (!shallow.derived && named && !(shallow.descKey ?? nested?.descKey) && !explanation(id)) {
        bare.push(`${id} (${named})`);
      }
    }
    expect([...new Set(bare)].sort(), "each of these needs a descKey or a line in explanation.ts").toEqual([]);
  });
});

describe("no object is built without the explanation that exists for it", () => {
  /**
   * The catalog invariant above walks the four zone/tuner TABLES. It cannot see the objects that the
   * MusicCast and XML controllers build inline with `tName("someKey")` — and those were exactly
   * the ones left without a description twice in a row: first because the insertion only matched
   * table entries, then because `ObjectDef["common"]` had no `desc` field at all, so the key had
   * nowhere to go. Both times the tree looked complete and eight tuner/scene datapoints were bare.
   *
   * This check reads the SOURCE instead: wherever a translation key is used to name an object and
   * an explanation key exists for it, the explanation has to be used too.
   */
  it("every name key with an explanation uses it", () => {
    const root = join(__dirname);
    const en = JSON.parse(readFileSync(join(root, "../admin/i18n/en.json"), "utf8")) as Record<string, string>;
    const explained = new Map<string, string>();
    for (const key of Object.keys(en)) {
      if (key.startsWith("desc") && !key.startsWith("descChannel")) {
        explained.set(key[4].toLowerCase() + key.slice(5), key);
      }
    }
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
          files.push(full);
        }
      }
    };
    walk(root);
    const missing: string[] = [];
    const undecidedNames: string[] = [];
    /** Object names that need no explanation — the name already says it. */
    const NAMES_WITHOUT_EXPLANATION = new Set<string>([
      "alarm",
      "alarmArmed",
      "alarmMode",
      "alarmVolume",
      "allDevicesOnline",
      "band",
      "browse",
      "cd",
      "dab",
      "devicesOnline",
      "devicesTotal",
      "discTime",
      "frequency",
      "info",
      "information",
      "ipAddress",
      "mediaPlayer",
      "model",
      "networkPlayer",
      "nextDabService",
      "nextPreset",
      "previousDabService",
      "previousPreset",
      "totalTracks",
      "trackNumber",
      "tuner",
    ]);
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/(?:nameKey:\s*"|tName\(\s*")([A-Za-z0-9]+)"/g)) {
        const descKey = explained.get(match[1]);
        if (!descKey) {
          continue;
        }
        const around = source.slice(Math.max(0, match.index - 200), match.index + 240);
        if (!around.includes(descKey)) {
          missing.push(`${file.slice(root.length + 1)}: ${match[1]} → ${descKey}`);
        }
      }
      // The symmetric half: an object NAME that carries no explanation at all must be a
      // deliberate decision, not an oversight. Two datapoints slipped through the rule above
      // because the same meaning had a SECOND key (`tuned` beside `tunedToAStation`), for which
      // no explanation existed — so nothing was demanded and the tree stayed bare.
      for (const match of source.matchAll(/name:\s*tName\("([A-Za-z0-9]+)"\)/g)) {
        const after = source.slice(match.index, match.index + 300);
        if (after.includes("desc: tName(") || NAMES_WITHOUT_EXPLANATION.has(match[1])) {
          continue;
        }
        undecidedNames.push(`${file.slice(root.length + 1)}: ${match[1]}`);
      }
    }
    expect(missing, "these build an object but drop the explanation that exists for it").toEqual([]);
    expect(undecidedNames, "these name an object with no explanation and are not listed as self-explanatory").toEqual(
      [],
    );
  });
});
