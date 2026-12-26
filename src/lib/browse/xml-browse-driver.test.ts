import { problemLog } from "../problem-log";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { XmlBrowseDriver, declaredPadKeys, parseXmlListInfo, type XmlZoneWidePad } from "./xml-browse-driver";
import { MENU_WIRE, RETURN_CURSOR_WIRE } from "./types";
import { descriptorPuts, zonePad } from "../xml/protocol";
import type { BrowseEngine } from "./browse-engine";
import type { BrowseWindow } from "./types";

const instantDelay = (): Promise<void> => Promise.resolve();

/**
 * A List_Info response body in the shape rxv reads (Menu_Status/Layer/Name + Current_List).
 *
 * @param options Menu status fields of the response
 * @param options.busy Whether the receiver reports the list as busy
 * @param options.layer Menu layer number
 * @param options.name Menu name
 * @param options.lines [text, attribute] pairs for Line_1..n
 */
function listBody(options: { busy?: boolean; layer?: number; name?: string; lines?: Array<[string, string]> }): string {
  const lines = (options.lines ?? [])
    .map(
      ([text, attribute], i) => `<Line_${i + 1}><Txt>${text}</Txt><Attribute>${attribute}</Attribute></Line_${i + 1}>`,
    )
    .join("");
  return (
    `<YAMAHA_AV rsp="GET" RC="0"><NET_RADIO><List_Info>` +
    `<Menu_Status>${options.busy ? "Busy" : "Ready"}</Menu_Status>` +
    `<Menu_Layer>${options.layer ?? 1}</Menu_Layer>` +
    `<Menu_Name>${options.name ?? "NET RADIO"}</Menu_Name>` +
    `<Current_List>${lines}</Current_List>` +
    `<Cursor_Position><Current_Line>1</Current_Line><Max_Line>${options.lines?.length ?? 0}</Max_Line></Cursor_Position>` +
    `</List_Info></NET_RADIO></YAMAHA_AV>`
  );
}

describe("parseXmlListInfo", () => {
  it("parses status, layer, name, cursor and the typed lines", () => {
    const info = parseXmlListInfo(
      listBody({
        layer: 2,
        name: "Bookmarks",
        lines: [
          ["Radio Paradise", "Item"],
          ["Countries", "Container"],
          ["— header —", "Unselectable"],
        ],
      }),
    );
    expect(info.ready).toBe(true);
    expect(info.layer).toBe(2);
    expect(info.menuName).toBe("Bookmarks");
    expect(info.totalItems).toBe(3);
    expect(info.rows).toEqual([
      { line: 1, text: "Radio Paradise", kind: "item" },
      { line: 2, text: "Countries", kind: "folder" },
      { line: 3, text: "— header —", kind: "unselectable" },
    ]);
  });

  it("reports a busy menu as not ready", () => {
    expect(parseXmlListInfo(listBody({ busy: true })).ready).toBe(false);
  });
});

function setup(bodies: string[]): {
  driver: XmlBrowseDriver;
  calls: Array<{ method: string; element: string; inner: string }>;
  windows: BrowseWindow[];
} {
  const calls: Array<{ method: string; element: string; inner: string }> = [];
  const driver = new XmlBrowseDriver(
    {
      send: (element, inner) => {
        calls.push({ method: "send", element, inner });
        return Promise.resolve();
      },
      getXml: (element, inner) => {
        calls.push({ method: "getXml", element, inner });
        return Promise.resolve(bodies.length > 1 ? (bodies.shift() as string) : bodies[0]);
      },
    },
    new Set(["NET_RADIO", "SERVER"]),
    instantDelay,
  );
  const windows: BrowseWindow[] = [];
  driver.attach({ onWindow: (window: BrowseWindow) => windows.push(window) } as unknown as BrowseEngine);
  return { driver, calls, windows };
}

describe("XmlBrowseDriver", () => {
  it("offers only the probed sources", () => {
    const { driver } = setup([listBody({})]);
    expect(driver.sources()).toEqual({ netRadio: "Net Radio", server: "Media server" });
  });

  it("opens a source by switching the input and reading its List_Info", async () => {
    const { driver, calls, windows } = setup([listBody({ lines: [["Bookmarks", "Container"]] })]);
    await driver.open("netRadio");
    expect(calls[0]).toEqual({
      method: "send",
      element: "Main_Zone",
      inner: "<Input><Input_Sel>NET RADIO</Input_Sel></Input>",
    });
    expect(calls[1]).toEqual({ method: "getXml", element: "NET_RADIO", inner: "<List_Info>GetParam</List_Info>" });
    expect(windows).toHaveLength(1);
    expect(windows[0].rows[0]).toEqual({ line: 1, text: "Bookmarks", kind: "folder" });
  });

  it("polls while the menu is busy and renders once it is ready", async () => {
    const { driver, windows } = setup([listBody({ busy: true }), listBody({ lines: [["Ready now", "Item"]] })]);
    await driver.open("netRadio");
    expect(windows).toHaveLength(1);
    expect(windows[0].rows[0].text).toBe("Ready now");
  });

  it("selects a line via Direct_Sel and navigates via Cursor", async () => {
    const { driver, calls } = setup([listBody({ lines: [["x", "Item"]] })]);
    await driver.open("netRadio");
    calls.length = 0;
    await driver.select(1);
    await driver.back();
    await driver.home();
    const sends = calls.filter(call => call.method === "send").map(call => call.inner);
    expect(sends).toEqual([
      "<List_Control><Direct_Sel>Line_1</Direct_Sel></List_Control>",
      "<List_Control><Cursor>Return</Cursor></List_Control>",
      "<List_Control><Cursor>Return to Home</Cursor></List_Control>",
    ]);
  });
});

describe("XmlBrowseDriver back and the cursor pad (#613)", () => {
  function refusalSetup(refuse: Set<string>): {
    driver: XmlBrowseDriver;
    sent: string[];
  } {
    const sent: string[] = [];
    const driver = new XmlBrowseDriver(
      {
        send: (_element, inner) => {
          sent.push(inner);
          if ([...refuse].some(fragment => inner.includes(fragment))) {
            // What XmlClient.send now throws when the device answers RC!=0 / HTTP 400.
            return Promise.reject(new Error("device refused (RC=2)"));
          }
          return Promise.resolve();
        },
        getXml: () => Promise.resolve(listBody({})),
      },
      new Set(["NET_RADIO"]),
      instantDelay,
    );
    driver.attach({ onWindow: (): void => {} } as unknown as BrowseEngine);
    return { driver, sent };
  }

  it("keeps sending Return even after a device refused it — no learned substitute", async () => {
    // A refusal is not proof that the model lacks the step, and one model's answer must
    // never change the word for every other model (krobi 2026-09-03). The refusal surfaces
    // (the engine logs it); the user's way back on such a device is the cursor pad below.
    const { driver, sent } = refusalSetup(new Set(["<Cursor>Return</Cursor>"]));
    await driver.open("netRadio");
    sent.length = 0;
    await expect(driver.back()).rejects.toThrow("device refused");
    expect(sent).toEqual(["<List_Control><Cursor>Return</Cursor></List_Control>"]);
    sent.length = 0;
    await expect(driver.back()).rejects.toThrow("device refused");
    expect(sent).toEqual(["<List_Control><Cursor>Return</Cursor></List_Control>"]);
  });

  it("a modern device keeps using Return", async () => {
    const { driver, sent } = refusalSetup(new Set());
    await driver.open("netRadio");
    sent.length = 0;
    await driver.back();
    expect(sent).toEqual(["<List_Control><Cursor>Return</Cursor></List_Control>"]);
  });

  it("the cursor pad reaches every key this protocol declares, in the shared vocabulary", async () => {
    const { driver, sent } = refusalSetup(new Set());
    await driver.open("netRadio");
    sent.length = 0;
    for (const value of driver.cursorValues) {
      await driver.cursor(value);
    }
    expect(driver.cursorValues).toEqual(["up", "down", "left", "right", "select", "return", "home"]);
    expect(sent).toEqual([
      "<List_Control><Cursor>Up</Cursor></List_Control>",
      "<List_Control><Cursor>Down</Cursor></List_Control>",
      "<List_Control><Cursor>Left</Cursor></List_Control>",
      "<List_Control><Cursor>Right</Cursor></List_Control>",
      "<List_Control><Cursor>Sel</Cursor></List_Control>",
      "<List_Control><Cursor>Return</Cursor></List_Control>",
      "<List_Control><Cursor>Return to Home</Cursor></List_Control>",
    ]);
  });

  it("a word this protocol does not have never reaches the wire", async () => {
    const { driver, sent } = refusalSetup(new Set());
    await driver.open("netRadio");
    sent.length = 0;
    await driver.cursor("on_screen");
    expect(sent).toEqual([]);
  });

  it("a failing window READ is not mistaken for a refused Return", async () => {
    // The command went out fine, only the follow-up read failed (timeout, brief network
    // hiccup) — the next back still sends the same word.
    const sent: string[] = [];
    let readable = true;
    const driver = new XmlBrowseDriver(
      {
        send: (_element, inner) => {
          sent.push(inner);
          return Promise.resolve();
        },
        getXml: () => (readable ? Promise.resolve(listBody({})) : Promise.reject(new Error("socket hang up"))),
      },
      new Set(["NET_RADIO"]),
      instantDelay,
    );
    driver.attach({ onWindow: (): void => {} } as unknown as BrowseEngine);
    await driver.open("netRadio");
    sent.length = 0;
    readable = false;
    await expect(driver.back()).rejects.toThrow("socket hang up");
    expect(sent).toEqual(["<List_Control><Cursor>Return</Cursor></List_Control>"]);
    readable = true;
    sent.length = 0;
    await driver.back();
    expect(sent).toEqual(["<List_Control><Cursor>Return</Cursor></List_Control>"]);
  });
});

describe("XmlBrowseDriver — a cursor press with no open menu says so (audit 2026-09-06)", () => {
  it("warns instead of returning in silence", () => {
    // The pad is offered on this generation because List_Control declares the full cross, but
    // the command is addressed to the source whose menu is open. With none open the press used
    // to vanish without a word: the user saw a complete pad that did nothing.
    const warnings: string[] = [];
    const calls: string[] = [];
    const driver = new XmlBrowseDriver(
      {
        send: (element, inner) => {
          calls.push(`${element}:${inner}`);
          return Promise.resolve();
        },
        getXml: () => Promise.resolve(""),
      },
      new Set(["NET_RADIO"]),
      instantDelay,
      { problems: { report: (_key, text) => void warnings.push(text), recovered: () => {} } },
    );

    expect(driver.cursor("left")).toBe("unsent");
    // Neither is a word the pad has no key for, nor a menu key where no menu is declared.
    expect(driver.cursor("sideways")).toBe("unsent");
    expect(driver.menu("option")).toBe("unsent");

    expect(calls).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("player.browse.source");
  });

  it("says it once, until a key reached an open menu", async () => {
    const warned: string[] = [];
    const log = { debug: () => {}, info: () => {}, warn: (line: string) => void warned.push(line) };
    const problems = problemLog("living", log);
    const driver = new XmlBrowseDriver(
      { send: () => Promise.resolve(), getXml: () => Promise.resolve(listBody({})) },
      new Set(["NET_RADIO"]),
      instantDelay,
      { problems },
    );
    driver.attach({ onWindow: () => {} } as unknown as BrowseEngine);
    await driver.cursor("left");
    // The press is answered as sent, which ends a problem of the datapoint itself — not this one.
    problems.recovered("remote.cursor", "accepted");
    await driver.cursor("up");
    expect(warned).toHaveLength(1);
  });
});

describe("XmlBrowseDriver with the zone-wide pad desc.xml declares (coverage audit 2026-09-09)", () => {
  function zoneWideSetup(zoneWide: XmlZoneWidePad): {
    driver: XmlBrowseDriver;
    sent: Array<{ element: string; inner: string }>;
  } {
    const sent: Array<{ element: string; inner: string }> = [];
    const driver = new XmlBrowseDriver(
      {
        send: (element, inner) => {
          sent.push({ element, inner });
          return Promise.resolve();
        },
        getXml: () => Promise.resolve(listBody({})),
      },
      new Set(["NET_RADIO"]),
      instantDelay,
      { zoneWide },
    );
    driver.attach({ onWindow: (): void => {} } as unknown as BrowseEngine);
    return { driver, sent };
  }

  const CURSOR = { path: "Cursor_Control,Cursor", keys: ["up", "down", "left", "right", "select", "return", "home"] };
  const MENU = { path: "Cursor_Control,Menu_Control", keys: ["on_screen", "top_menu", "menu", "option", "display"] };

  it("sends the cursor to the main zone's Cursor_Control, menu open or not, and offers the menu keys", async () => {
    const { driver, sent } = zoneWideSetup({ cursor: CURSOR, menu: MENU });
    expect(driver.menuValues).toEqual(["on_screen", "top_menu", "menu", "option", "display"]);
    await driver.cursor("up");
    await driver.menu?.("top_menu");
    expect(sent).toEqual([
      { element: "Main_Zone", inner: "<Cursor_Control><Cursor>Up</Cursor></Cursor_Control>" },
      { element: "Main_Zone", inner: "<Cursor_Control><Menu_Control>Top Menu</Menu_Control></Cursor_Control>" },
    ]);
  });

  it("without the declaration the pad stays bound to the open menu and offers no menu key", async () => {
    const { driver, sent } = zoneWideSetup({});
    expect(driver.menuValues).toBeUndefined();
    await driver.cursor("up"); // no menu open → nowhere to send
    expect(sent).toEqual([]);
  });

  // Decision C3 (review 2026-10-05): the RX-V473 declares its pad under `List_Control` — the cross with Return and
  // Return to Home, and only On Screen, Option and Display as menu keys. desc.xml decides: that path, those keys.
  it("the RX-V473's declared List_Control pad: its path, exactly its keys, menu open or not", async () => {
    const pad = zonePad(
      descriptorPuts(readFileSync(join(__dirname, "../xml/__fixtures__/desc-rx-v473.xml"), "utf8")),
      "Main_Zone",
    );
    const { driver, sent } = zoneWideSetup({
      cursor: declaredPadKeys(RETURN_CURSOR_WIRE, pad.cursor),
      menu: declaredPadKeys(MENU_WIRE, pad.menu),
    });
    expect(driver.cursorValues).toEqual(["up", "down", "left", "right", "select", "return", "home"]);
    expect(driver.menuValues).toEqual(["on_screen", "option", "display"]);
    await driver.cursor("home");
    await driver.menu?.("on_screen");
    await driver.menu?.("top_menu"); // not declared — nothing goes out
    expect(sent).toEqual([
      { element: "Main_Zone", inner: "<List_Control><Cursor>Return to Home</Cursor></List_Control>" },
      { element: "Main_Zone", inner: "<List_Control><Menu_Control>On Screen</Menu_Control></List_Control>" },
    ]);
  });
});

// The second branch of every type guard at the protocol boundary: what happens when a device
// leaves a field out or sends it in another shape. Branch coverage sat at 62.8% because only
// well-formed answers were ever parsed — a receiver that answers differently is the whole point
// of having the guards.
describe("parseXmlListInfo survives a mangled answer", () => {
  test.each([
    ["an empty body", ""],
    ["a body with no list fields at all", '<YAMAHA_AV rsp="GET" RC="0"><NET_RADIO></NET_RADIO></YAMAHA_AV>'],
    ["a non-numeric layer and max line", "<Menu_Layer>top</Menu_Layer><Max_Line>many</Max_Line>"],
  ])("falls back to the neutral window for %s", (_label, xml) => {
    expect(parseXmlListInfo(xml)).toEqual({
      ready: true,
      menuName: "",
      layer: 0,
      currentLine: 1,
      totalItems: 0,
      rows: [],
    });
  });

  test("keeps the lines that carry text and drops the empty ones", () => {
    const xml =
      "<Menu_Name>NET RADIO</Menu_Name><Menu_Layer>2</Menu_Layer><Current_Line>1</Current_Line>" +
      "<Max_Line>2</Max_Line>" +
      "<Line_1><Txt>Bookmarks</Txt><Attribute>Container</Attribute></Line_1>" +
      "<Line_2><Txt></Txt><Attribute>Unselectable</Attribute></Line_2>" +
      "<Line_3><Txt>Odd</Txt><Attribute>Something the device invented</Attribute></Line_3>";
    const parsed = parseXmlListInfo(xml);
    // An empty line is a padding slot, not a row; an attribute we do not know is a plain item.
    expect(parsed.rows).toEqual([
      { line: 1, text: "Bookmarks", kind: "folder" },
      { line: 3, text: "Odd", kind: "item" },
    ]);
  });
});

// Paging had no test at all, and neither had the guards that keep every command quiet while no
// source is open — the path a user takes when the menu is closed.
describe("XmlBrowseDriver paging and its guards", () => {
  /** A 20-item list: the window shows eight lines, the cursor block reports the real total. */
  const twentyItems = listBody({ lines: Array.from({ length: 20 }, (_, i) => [`Item ${i + 1}`, "Item"]) });

  it("jumps a page forward from the current line", async () => {
    const { driver, calls } = setup([twentyItems]);
    await driver.open("netRadio");
    calls.length = 0;
    await driver.pageDown();
    expect(calls.filter(call => call.method === "send").map(call => call.inner)).toEqual([
      "<List_Control><Jump_Line>9</Jump_Line></List_Control>",
    ]);
  });

  it("stops at the first line instead of jumping before the list", async () => {
    const { driver, calls } = setup([twentyItems]);
    await driver.open("netRadio");
    calls.length = 0;
    await driver.pageUp();
    expect(calls.filter(call => call.method === "send").map(call => call.inner)).toEqual([
      "<List_Control><Jump_Line>1</Jump_Line></List_Control>",
    ]);
  });

  it("sends nothing while no source is open", async () => {
    const { driver, calls, windows } = setup([twentyItems]);
    await driver.open("bluetooth"); // not among the probed sources
    await driver.select(1);
    await driver.back();
    await driver.pageDown();
    expect(calls).toEqual([]);
    expect(windows).toEqual([]);
  });

  // The engine judges a menu step by isOpen(): a step without an open menu is no press (D9 with GV-13).
  it("says no menu is open until a probed source opened one", async () => {
    const { driver } = setup([twentyItems]);
    expect(driver.isOpen()).toBe(false);
    await driver.open("bluetooth");
    expect(driver.isOpen()).toBe(false);
    await driver.open("netRadio");
    expect(driver.isOpen()).toBe(true);
  });

  // 20 × 1 s, as rxv waits — 10 × 0.5 s gave up while a catalog level was still coming, in silence (D11).
  it("gives up after 20 busy polls a second apart, says so, and renders no half-built window", async () => {
    const calls: Array<{ method: string; element: string; inner: string }> = [];
    const waited: number[] = [];
    const warnings: string[] = [];
    const driver = new XmlBrowseDriver(
      {
        send: (element, inner) => {
          calls.push({ method: "send", element, inner });
          return Promise.resolve();
        },
        getXml: (element, inner) => {
          calls.push({ method: "getXml", element, inner });
          return Promise.resolve(listBody({ busy: true }));
        },
      },
      new Set(["NET_RADIO"]),
      ms => {
        waited.push(ms);
        return Promise.resolve();
      },
      { problems: { report: (_key, text) => void warnings.push(text), recovered: () => {} } },
    );
    const windows: BrowseWindow[] = [];
    driver.attach({ onWindow: (window: BrowseWindow) => windows.push(window) } as unknown as BrowseEngine);
    await driver.open("netRadio");
    expect(windows).toEqual([]);
    expect(calls.filter(call => call.method === "getXml")).toHaveLength(20);
    expect(waited.every(ms => ms === 1000)).toBe(true);
    expect(warnings).toEqual(["menu of netRadio still busy after 20 s — window not refreshed"]);
  });
});

// The 2008 generation (RX-V3900 desc.xml): `NET_USB,List_Info_2` and `iPod,List_Info_2` — Menu_Layer,
// Menu_Name, Current_List lines with `Container` True/Play/False, Cursor_Position; no Menu_Status. List
// control: Direct_Sel `Line_N`, Cursor Up/Down/Left/Right/Sel, Page Up/Down. No captured answer exists —
// the body below is built from the declaration (audit 2026-09-24, D5).
describe("XmlBrowseDriver on the 2008 generation (List_Info_2)", () => {
  /**
   * A List_Info_2 answer in the declared shape.
   *
   * @param layer the menu layer
   * @param lines [text, container] per line
   * @returns the body
   */
  function list2(layer: number, lines: Array<[string, string]>): string {
    const current = lines
      .map(
        ([text, container], i) =>
          `<Line_${i + 1}><Txt>${text}</Txt><Container>${container}</Container></Line_${i + 1}>`,
      )
      .join("");
    return (
      `<YAMAHA_AV rsp="GET" RC="0"><NET_USB><List_Info_2><Menu_Layer>${layer}</Menu_Layer><Menu_Name>USB</Menu_Name>` +
      `<Current_List>${current}</Current_List><Cursor_Position><Current_Line>1</Current_Line><Max_Line>${lines.length}</Max_Line></Cursor_Position>` +
      `</List_Info_2></NET_USB></YAMAHA_AV>`
    );
  }

  function legacySetup(bodies: string[]): {
    driver: XmlBrowseDriver;
    calls: Array<{ method: string; element: string; inner: string }>;
    windows: BrowseWindow[];
  } {
    const calls: Array<{ method: string; element: string; inner: string }> = [];
    const driver = new XmlBrowseDriver(
      {
        send: (element, inner) => {
          calls.push({ method: "send", element, inner });
          return Promise.resolve();
        },
        getXml: (element, inner) => {
          calls.push({ method: "getXml", element, inner });
          return Promise.resolve(bodies.length > 1 ? (bodies.shift() as string) : bodies[0]);
        },
      },
      new Set(["NET_USB/NET RADIO", "NET_USB/PC/MCX", "NET_USB/USB", "iPod"]),
      instantDelay,
    );
    const windows: BrowseWindow[] = [];
    driver.attach({ onWindow: (window: BrowseWindow) => windows.push(window) } as unknown as BrowseEngine);
    return { driver, calls, windows };
  }

  it("reads the Container rows: True a folder, Play playable, False a line that stays", () => {
    const info = parseXmlListInfo(
      list2(2, [
        ["Rock", "True"],
        ["Song", "Play"],
        ["Info", "False"],
      ]),
    );
    expect(info).toEqual({
      ready: true,
      menuName: "USB",
      layer: 2,
      currentLine: 1,
      totalItems: 3,
      rows: [
        { line: 1, text: "Rock", kind: "folder" },
        { line: 2, text: "Song", kind: "item" },
        { line: 3, text: "Info", kind: "unselectable" },
      ],
    });
  });

  it("offers the three network inputs and the iPod; a source is opened by its input on the shared NET_USB menu", async () => {
    const { driver, calls } = legacySetup([list2(1, [["Folder", "True"]])]);
    expect(driver.sources()).toEqual({ netRadio: "Net Radio", server: "Media server", usb: "USB", ipod: "iPod" });
    await driver.open("server");
    expect(calls).toEqual([
      { method: "send", element: "Main_Zone", inner: "<Input><Input_Sel>PC/MCX</Input_Sel></Input>" },
      { method: "getXml", element: "NET_USB", inner: "<List_Info_2>GetParam</List_Info_2>" },
    ]);
  });

  it("pages with Page, steps back with Left, and knows the five declared cursor keys", async () => {
    const { driver, calls } = legacySetup([list2(2, [["Song", "Play"]])]);
    await driver.open("usb");
    calls.length = 0;
    await driver.pageDown();
    await driver.pageUp();
    await driver.back();
    expect(calls.filter(c => c.method === "send").map(c => c.inner)).toEqual([
      "<List_Control><Page>Down</Page></List_Control>",
      "<List_Control><Page>Up</Page></List_Control>",
      "<List_Control><Cursor>Left</Cursor></List_Control>",
    ]);
    expect(driver.cursorValues).toEqual(["up", "down", "left", "right", "select"]);
    calls.length = 0;
    await driver.cursor("return");
    await driver.cursor("home");
    expect(calls).toEqual([]);
  });

  it("reaches the menu root by stepping back until the first level", async () => {
    const { driver, calls, windows } = legacySetup([
      list2(3, [["Deep", "True"]]),
      list2(3, [["Deep", "True"]]),
      list2(2, [["Mid", "True"]]),
      list2(1, [["Top", "True"]]),
    ]);
    await driver.open("usb");
    calls.length = 0;
    await driver.home();
    expect(calls.filter(c => c.method === "send").map(c => c.inner)).toEqual([
      "<List_Control><Cursor>Left</Cursor></List_Control>",
      "<List_Control><Cursor>Left</Cursor></List_Control>",
    ]);
    expect(windows.at(-1)?.layer).toBe(1);
  });

  it("an empty window after the switch is answered with the declared page key, then read again", async () => {
    const { driver, calls, windows } = legacySetup([list2(1, []), list2(1, [["Folder", "True"]])]);
    await driver.open("usb");
    expect(calls.filter(c => c.method === "send").map(c => c.inner)).toEqual([
      "<Input><Input_Sel>USB</Input_Sel></Input>",
      "<List_Control><Page>Up</Page></List_Control>",
    ]);
    expect(windows).toHaveLength(1);
    expect(windows[0].rows[0].text).toBe("Folder");
  });
});

describe("XmlBrowseDriver — an empty window right after a source switch is not the menu yet (forum 85413)", () => {
  // The reporter's receiver left the lines empty after a source switch until pageUp — on the first
  // page a Jump_Line 1 plus a read. rxv re-reads after an input switch the same way (net_radio).
  it("sends Jump_Line 1 and reads again until the lines come", async () => {
    const { driver, calls, windows } = setup([
      listBody({}),
      listBody({}),
      listBody({ lines: [["Bookmarks", "Container"]] }),
    ]);
    await driver.open("netRadio");
    expect(calls.filter(c => c.method === "send").map(c => c.inner)).toEqual([
      "<Input><Input_Sel>NET RADIO</Input_Sel></Input>",
      "<List_Control><Jump_Line>1</Jump_Line></List_Control>",
    ]);
    expect(calls.filter(c => c.method === "getXml")).toHaveLength(3);
    // One window, the filled one — the empty ones are never painted over the lines.
    expect(windows).toHaveLength(1);
    expect(windows[0].rows[0].text).toBe("Bookmarks");
  });

  it("a window with lines at once stays one read, with no list command", async () => {
    const { driver, calls } = setup([listBody({ lines: [["Bookmarks", "Container"]] })]);
    await driver.open("netRadio");
    expect(calls.filter(c => c.method === "send")).toHaveLength(1);
    expect(calls.filter(c => c.method === "getXml")).toHaveLength(1);
  });

  it("a menu that stays empty is shown empty after twenty more reads, once a second", async () => {
    const waits: number[] = [];
    const calls: Array<{ method: string; inner: string }> = [];
    const driver = new XmlBrowseDriver(
      {
        send: (_element, inner) => {
          calls.push({ method: "send", inner });
          return Promise.resolve();
        },
        getXml: (_element, inner) => {
          calls.push({ method: "getXml", inner });
          return Promise.resolve(listBody({}));
        },
      },
      new Set(["NET_RADIO"]),
      ms => {
        waits.push(ms);
        return Promise.resolve();
      },
    );
    const windows: BrowseWindow[] = [];
    driver.attach({ onWindow: (window: BrowseWindow) => windows.push(window) } as unknown as BrowseEngine);
    await driver.open("netRadio");
    // The first read, then twenty after the Jump_Line — with a one-second pause between two of them.
    expect(calls.filter(c => c.method === "getXml")).toHaveLength(21);
    expect(waits).toEqual(Array(19).fill(1000));
    expect(windows).toHaveLength(1);
    expect(windows[0].rows).toEqual([]);
  });

  it("a menu still busy after the Jump_Line leaves the empty first window", async () => {
    const busy = listBody({ busy: true });
    const { driver, windows } = setup([listBody({}), ...Array<string>(30).fill(busy)]);
    await driver.open("netRadio");
    expect(windows).toHaveLength(1);
    expect(windows[0].rows).toEqual([]);
  });
});
