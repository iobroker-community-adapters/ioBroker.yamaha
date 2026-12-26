import { problemLog } from "../problem-log";
import { yxcListLanguage, YxcBrowseDriver } from "./yxc-browse-driver";
import { BrowseEngine } from "./browse-engine";
import type { BrowseWindow } from "./types";

/**
 * A list_info response shaping helper. The device's root is `menu_layer` 0 (YXC Basic Rev 1.10
 * §13.1.2; the RX-V6A capture answers 0 at the root of NET RADIO, SERVER and USB).
 *
 * @param partial Fields that override the empty root list
 */
function listResponse(partial: Record<string, unknown>): Record<string, unknown> {
  return { response_code: 0, menu_layer: 0, menu_name: "Root", max_line: 0, list_info: [], ...partial };
}

function setup(inputs: string[]): {
  driver: YxcBrowseDriver;
  calls: Array<{ method: string; args: unknown[] }>;
  windows: BrowseWindow[];
  respond: (response: Record<string, unknown>) => void;
} {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  let response: Record<string, unknown> = listResponse({});
  const driver = new YxcBrowseDriver(
    {
      getListInfo: (input, index, size, lang) => {
        calls.push({ method: "getListInfo", args: [input, index, size, lang] });
        return Promise.resolve(response);
      },
      setListControl: (type, index, zone) => {
        calls.push({ method: "setListControl", args: [type, index, zone] });
        return Promise.resolve({ response_code: 0 });
      },
    },
    inputs,
  );
  const windows: BrowseWindow[] = [];
  driver.attach({ onWindow: (window: BrowseWindow) => windows.push(window) } as unknown as BrowseEngine);
  return { driver, calls, windows, respond: r => (response = r) };
}

describe("YxcBrowseDriver", () => {
  it("offers the browsable inputs the device actually has", () => {
    const { driver } = setup(["net_radio", "server", "tuner", "hdmi1", "qobuz"]);
    expect(driver.sources()).toEqual({ netRadio: "Net Radio", server: "Media server", qobuz: "Qobuz" });
  });

  // b1 = Select, b2 = Play (YXC Basic Rev 1.10 §7.7). An album carries both: read as an item it could
  // never be opened (audit 2026-09-24, C13).
  it("renders a fetched window with the attribute bitmask decoded", async () => {
    const { driver, windows, respond } = setup(["net_radio"]);
    respond(
      listResponse({
        menu_name: "NET RADIO",
        menu_layer: 2,
        max_line: 4,
        list_info: [
          { text: "Bookmarks", attribute: 0b10 },
          { text: "Best of", attribute: 0b110, thumbnail: "http://x/y.jpg" },
          { text: "Radio Paradise", attribute: 0b100 },
          { text: "— header —", attribute: 0 },
        ],
      }),
    );
    await driver.open("netRadio");
    expect(windows).toHaveLength(1);
    expect(windows[0]).toEqual({
      menuName: "NET RADIO",
      layer: 3,
      totalItems: 4,
      currentLine: 1,
      rows: [
        { line: 1, text: "Bookmarks", kind: "folder" },
        { line: 2, text: "Best of", kind: "folder", playable: true, thumbnail: "http://x/y.jpg" },
        { line: 3, text: "Radio Paradise", kind: "item" },
        { line: 4, text: "— header —", kind: "unselectable" },
      ],
    });
  });

  // MusicCast counts its root as 0; the surface counts it as 1 like XML and YNCA, 0 there meaning "no
  // menu open" (audit 2026-09-24, C4).
  it("the device root is shown as layer 1", async () => {
    const { driver, windows } = setup(["net_radio"]);
    await driver.open("netRadio");
    expect(windows[0].layer).toBe(1);
  });

  it("plays a folder line as a whole — an album; a plain folder or an unselectable line is not played", async () => {
    const { driver, calls, respond } = setup(["net_radio"]);
    respond(
      listResponse({
        max_line: 3,
        list_info: [
          { text: "Album", attribute: 0b110 },
          { text: "Folder", attribute: 0b10 },
          { text: "Header", attribute: 0 },
        ],
      }),
    );
    await driver.open("netRadio");
    calls.length = 0;
    await driver.playContainer(2);
    await driver.playContainer(3);
    expect(calls).toEqual([]);
    await driver.playContainer(1);
    expect(calls[0]).toEqual({ method: "setListControl", args: ["play", 0, "main"] });
    // Selecting the album opens it.
    calls.length = 0;
    await driver.select(1);
    expect(calls[0]).toEqual({ method: "setListControl", args: ["select", 0, undefined] });
  });

  it("selects a folder with type=select and an item with type=play on the absolute index", async () => {
    const { driver, calls, respond } = setup(["net_radio"]);
    respond(
      listResponse({
        max_line: 20,
        list_info: [
          { text: "Folder", attribute: 0b10 },
          { text: "Song", attribute: 0b100 },
        ],
      }),
    );
    await driver.open("netRadio");
    await driver.pageDown(); // index 8 — selections below are absolute to it
    calls.length = 0;
    await driver.select(2);
    expect(calls[0]).toEqual({ method: "setListControl", args: ["play", 9, "main"] });
    calls.length = 0;
    await driver.select(1);
    expect(calls[0]).toEqual({ method: "setListControl", args: ["select", 8, undefined] });
  });

  // YXC Basic §7.8: the play zone switches its input. The zone listening to the source plays it, like a
  // favourite's recall — not the main zone, torn from its film (audit 2026-09-29, C33).
  it("plays an item in the zone listening to the source", async () => {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const driver = new YxcBrowseDriver(
      {
        getListInfo: () =>
          Promise.resolve(listResponse({ max_line: 1, list_info: [{ text: "Song", attribute: 0b100 }] })),
        setListControl: (type, index, zone) => {
          calls.push({ method: "setListControl", args: [type, index, zone] });
          return Promise.resolve({ response_code: 0 });
        },
      },
      ["net_radio"],
      url => url,
      input => (input === "net_radio" ? "zone2" : "main"),
    );
    driver.attach({ onWindow: () => undefined } as unknown as BrowseEngine);
    await driver.open("netRadio");
    await driver.select(1);
    expect(calls[0]).toEqual({ method: "setListControl", args: ["play", 0, "zone2"] });
  });

  it("pages by 8 within the menu bounds", async () => {
    const { driver, calls, respond } = setup(["net_radio"]);
    respond(listResponse({ max_line: 10 }));
    await driver.open("netRadio");
    calls.length = 0;
    await driver.pageDown();
    expect(calls[0].args).toEqual(["net_radio", 8, 8, "en"]);
    calls.length = 0;
    await driver.pageDown(); // 16 ≥ 10 → stays
    expect(calls[0].args).toEqual(["net_radio", 8, 8, "en"]);
    calls.length = 0;
    await driver.pageUp();
    expect(calls[0].args).toEqual(["net_radio", 0, 8, "en"]);
  });

  it("returns to the device root (menu_layer 0) — not one level short of it", async () => {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    // Each return moves one layer up: the fetches answer 2, then 1, then the root 0.
    let layer = 2;
    const driver = new YxcBrowseDriver(
      {
        getListInfo: (input, index) => {
          calls.push({ method: "getListInfo", args: [input, index] });
          return Promise.resolve(listResponse({ menu_layer: layer }));
        },
        setListControl: type => {
          calls.push({ method: "setListControl", args: [type] });
          layer -= 1;
          return Promise.resolve({ response_code: 0 });
        },
      },
      ["net_radio"],
    );
    driver.attach({ onWindow: (): void => {} } as unknown as BrowseEngine);
    await driver.open("netRadio");
    calls.length = 0;
    await driver.home();
    expect(calls.filter(call => call.method === "setListControl").map(call => call.args)).toEqual([
      ["return"],
      ["return"],
    ]);
  });

  // The window index belongs to the level on screen: after a page-down at the root, `home` kept the second page,
  // so the path walk never saw "Entry 1" (review 2026-10-05, A22).
  it("home shows the root's FIRST page, and a path walk finds an entry there after a page-down", async () => {
    const calls: Array<[string, unknown[]]> = [];
    const root = Array.from({ length: 10 }, (_, i) => ({ text: `Entry ${i + 1}`, attribute: 0b10 }));
    const sub = [{ text: "Radio Paradise", attribute: 0b100 }];
    let layer = 0;
    const driver = new YxcBrowseDriver(
      {
        getListInfo: (input, index, size = 8) => {
          calls.push(["getListInfo", [input, index, size]]);
          const list = layer === 0 ? root : sub;
          return Promise.resolve({
            response_code: 0,
            menu_layer: layer,
            menu_name: layer === 0 ? "NET RADIO" : "Entry 1",
            max_line: list.length,
            index,
            list_info: list.slice(index, index + size),
          });
        },
        setListControl: (type, index) => {
          calls.push(["setListControl", [type, index]]);
          layer = type === "select" ? 1 : type === "return" ? 0 : layer;
          return Promise.resolve({ response_code: 0 });
        },
      },
      ["net_radio"],
    );
    const warns: string[] = [];
    const log = { debug: () => undefined, info: () => undefined, warn: (line: string) => void warns.push(line) };
    const engine = new BrowseEngine(driver, {
      emit: () => undefined,
      log,
      problems: problemLog("living", log),
      delay: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 5))),
    });
    driver.attach(engine);
    await driver.open("netRadio");
    await driver.pageDown();
    await driver.home();
    expect(calls.filter(call => call[0] === "getListInfo").pop()?.[1][1]).toBe(0);

    calls.length = 0;
    void engine.handleWrite("player.browse.path", "Entry 1>Radio Paradise");
    await vi.waitFor(() => expect(calls).toContainEqual(["setListControl", ["play", 0]]));
    expect(warns).toEqual([]);
    expect(calls).toContainEqual(["setListControl", ["select", 0]]);
  });
});

// The second branch of each type guard in `fetch`. A MusicCast device that answers with a field
// missing or in another shape must still produce a usable window — branch coverage sat at 71.7%
// because every test fed a well-formed response.
describe("YxcBrowseDriver survives a mangled list response", () => {
  it("reads a neutral window when every field has the wrong type", async () => {
    const { driver, windows, respond } = setup(["net_radio"]);
    respond({
      response_code: 0,
      menu_name: 7,
      menu_layer: null,
      max_line: "many",
      list_info: [{ text: 42, attribute: "2" }, {}],
    });
    await driver.open("netRadio");
    expect(windows.at(-1)).toEqual({
      menuName: "",
      layer: 0,
      // No usable max_line, so the window says what it actually holds.
      totalItems: 2,
      currentLine: 1,
      rows: [
        { line: 1, text: "", kind: "unselectable" },
        { line: 2, text: "", kind: "unselectable" },
      ],
    });
  });

  it("reads an empty window when the list is not a list", async () => {
    const { driver, windows, respond } = setup(["net_radio"]);
    respond({ response_code: 0, menu_name: "Root", menu_layer: 0, list_info: "nothing here" });
    await driver.open("netRadio");
    expect(windows.at(-1)).toEqual({
      menuName: "Root",
      layer: 1,
      totalItems: 0,
      currentLine: 1,
      rows: [],
    });
  });

  it("ignores a thumbnail that is empty or not a string", async () => {
    const { driver, windows, respond } = setup(["net_radio"]);
    respond(
      listResponse({
        list_info: [
          { text: "No art", attribute: 0b100, thumbnail: "" },
          { text: "Bad art", attribute: 0b100, thumbnail: 5 },
        ],
      }),
    );
    await driver.open("netRadio");
    expect(windows.at(-1)?.rows).toEqual([
      { line: 1, text: "No art", kind: "item" },
      { line: 2, text: "Bad art", kind: "item" },
    ]);
  });
});

// YXC Basic Rev 1.10 §7.7: the list in the installation's language, and a search entry (b3) is not
// selectable — it needs a search text first (audit 2026-09-29, C48).
describe("YxcBrowseDriver language and search entries", () => {
  it("maps the system language onto the languages the device offers", () => {
    expect(yxcListLanguage("de")).toBe("de");
    expect(yxcListLanguage("zh-cn")).toBe("zh");
    expect(yxcListLanguage("pl")).toBe("en");
    expect(yxcListLanguage(undefined)).toBe("en");
  });

  it("asks in the given language and shows a search entry as not selectable", async () => {
    const calls: unknown[][] = [];
    const windows: BrowseWindow[] = [];
    const driver = new YxcBrowseDriver(
      {
        getListInfo: (...args) => {
          calls.push(args);
          return Promise.resolve(
            listResponse({
              max_line: 2,
              list_info: [
                { text: "Search", attribute: 0b1010 },
                { text: "Charts", attribute: 0b10 },
              ],
            }),
          );
        },
        setListControl: () => Promise.resolve({ response_code: 0 }),
      },
      ["rhapsody"],
      undefined,
      undefined,
      "de",
    );
    driver.attach({ onWindow: (w: BrowseWindow) => windows.push(w) } as unknown as BrowseEngine);
    await driver.open("rhapsody");
    expect(calls[0]).toEqual(["rhapsody", 0, 8, "de"]);
    expect(windows.at(-1)?.rows.map(row => row.kind)).toEqual(["unselectable", "folder"]);
  });
});
