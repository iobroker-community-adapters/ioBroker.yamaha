import { explanation } from "./explanation";

const en = (id: string): string | undefined => (explanation(id) as Record<string, string> | undefined)?.en;

describe("the explanation a datapoint is written with", () => {
  test("a zone's datapoint is explained like the main zone's, Zone B's too", () => {
    expect(en("mute")).toBe("Silences the sound; the volume setting stays.");
    expect(en("multiroom.zone2.mute")).toBe(en("mute"));
    expect(en("multiroom.zoneB.mute")).toBe(en("mute"));
    expect(en("multiroom.zone4.player.album")).toBe(en("player.album"));
  });

  test("it is there in all eleven languages", () => {
    const texts = Object.values(explanation("power") as Record<string, string>);
    expect(texts).toHaveLength(11);
    expect(new Set(texts).size).toBe(11);
  });

  test("each protocol flag is explained, the group's server zone keeps its own", () => {
    for (const id of ["ynca", "yxc", "xml"]) {
      expect(en(`info.transports.${id}`)).toMatch(/protocol/);
    }
    expect(en("multiroom.group.serverZone")).toMatch(/linked devices/);
  });

  test("an id the table does not hold gets none", () => {
    expect(explanation("sound.bass")).toBeUndefined();
    expect(explanation("constructor")).toBeUndefined();
  });
});
