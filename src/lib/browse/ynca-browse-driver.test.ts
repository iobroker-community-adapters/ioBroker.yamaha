import { errText } from "../err-text";
import { refusalReason } from "../write-refusal";
import type { YncaSendVerdict } from "../ynca/client-like";
import { YncaBrowseDriver } from "./ynca-browse-driver";
import type { BrowseEngine } from "./browse-engine";
import type { BrowseWindow } from "./types";

const instantDelay = (): Promise<void> => Promise.resolve();
const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

function setup(
  present: string[],
  onWindowThrows = false,
): {
  driver: YncaBrowseDriver;
  sent: Array<{ subunit: string; func: string; value: string }>;
  gets: Array<{ subunit: string; func: string }>;
  windows: BrowseWindow[];
  debugLines: string[];
} {
  const sent: Array<{ subunit: string; func: string; value: string }> = [];
  const gets: Array<{ subunit: string; func: string }> = [];
  const driver = new YncaBrowseDriver(
    {
      send: (subunit, func, value) => sent.push({ subunit, func, value }),
      get: (subunit, func) => gets.push({ subunit, func }),
    },
    new Set(present),
    instantDelay,
  );
  // The driver calls onWindow and, when rendering fails, reports through the engine's log —
  // the only logger it can reach (it is built before the adapter's callbacks exist).
  const windows: BrowseWindow[] = [];
  const debugLines: string[] = [];
  driver.attach({
    onWindow: (window: BrowseWindow) => {
      if (onWindowThrows) {
        throw new Error("states db unreachable");
      }
      windows.push(window);
    },
    log: { debug: (line: string) => debugLines.push(line), info: (): void => {}, warn: (): void => {} },
  } as unknown as BrowseEngine);
  return { driver, sent, gets, windows, debugLines };
}

/** One window as the receiver sends it: a burst of lines the driver renders once it settles. */
const BURST: ReadonlyArray<readonly [string, string]> = [
  ["LISTLAYER", "1"],
  ["LISTLAYERNAME", "NET RADIO"],
  ["CURRLINE", "1"],
  ["MAXLINE", "2"],
  ["LINE1TXT", "Radiobrowser"],
  ["LINE1ATRIB", "Container"],
  ["LINE2TXT", "Radio Paradise"],
  ["LINE2ATRIB", "Item"],
];

describe("YncaBrowseDriver", () => {
  it("offers only the browsable subunits the device reported", () => {
    const { driver } = setup(["NETRADIO", "USB", "SYS", "MAIN", "SPOTIFY"]);
    expect(driver.sources()).toEqual({ netRadio: "Net Radio", usb: "USB" });
  });

  it("opens a source by switching the input and reading LISTINFO", () => {
    const { driver, sent, gets } = setup(["NETRADIO"]);
    driver.open("netRadio");
    expect(sent).toEqual([{ subunit: "MAIN", func: "INP", value: "NET RADIO" }]);
    expect(gets).toEqual([{ subunit: "NETRADIO", func: "LISTINFO" }]);
  });

  it("puts the navigation commands on the wire and re-reads the window", () => {
    const { driver, sent, gets } = setup(["NETRADIO"]);
    driver.open("netRadio");
    sent.length = 0;
    gets.length = 0;
    driver.select(3);
    driver.pageDown();
    driver.pageUp();
    driver.back();
    driver.home();
    expect(sent).toEqual([
      { subunit: "NETRADIO", func: "LISTSEL", value: "Line_3" },
      { subunit: "NETRADIO", func: "LISTPAGE", value: "Down" },
      { subunit: "NETRADIO", func: "LISTPAGE", value: "Up" },
      { subunit: "NETRADIO", func: "LISTCURSOR", value: "Back" },
      { subunit: "NETRADIO", func: "LISTCURSOR", value: "Back to Home" },
    ]);
    expect(gets).toHaveLength(5);
  });

  it("assembles a LISTINFO burst into one window (RX-A810 shape)", async () => {
    const { driver, windows } = setup(["NETRADIO"]);
    driver.open("netRadio");
    for (const [func, value] of BURST) {
      driver.handleMessage({ subunit: "NETRADIO", func, value });
    }
    await flush();
    expect(windows).toHaveLength(1);
    expect(windows[0]).toEqual({
      menuName: "NET RADIO",
      layer: 1,
      totalItems: 2,
      currentLine: 1,
      rows: [
        { line: 1, text: "Radiobrowser", kind: "folder" },
        { line: 2, text: "Radio Paradise", kind: "item" },
      ],
    });
  });

  it("ignores lines of other subunits and non-list functions", async () => {
    const { driver, windows } = setup(["NETRADIO", "USB"]);
    driver.open("netRadio");
    driver.handleMessage({ subunit: "USB", func: "LINE1TXT", value: "elsewhere" });
    driver.handleMessage({ subunit: "NETRADIO", func: "PLAYBACKINFO", value: "Play" });
    await flush();
    expect(windows).toHaveLength(0);
  });
});

describe("YncaBrowseDriver window replacement", () => {
  it("a shorter next window does not keep the rows of the previous one", async () => {
    // Every reference device answers with all eight lines, empty ones included — so today
    // the assembly is overwritten wholesale. A firmware that sends only the filled lines
    // would otherwise leave the tail of the last window standing under a shorter menu.
    const windows: Array<{ rows: Array<{ line: number; text: string }> }> = [];
    const sent: Array<{ func: string; value: string }> = [];
    const driver = new YncaBrowseDriver(
      {
        send: (_s, func, value) => sent.push({ func, value }),
        get: () => {},
      },
      new Set(["NETRADIO"]),
      () => Promise.resolve(),
    );
    driver.attach({ onWindow: (w: { rows: Array<{ line: number; text: string }> }) => windows.push(w) } as never);
    driver.open("netRadio");
    for (const [n, text] of [
      [1, "One"],
      [2, "Two"],
      [3, "Three"],
    ] as Array<[number, string]>) {
      driver.handleMessage({ subunit: "NETRADIO", func: `LINE${n}TXT`, value: text });
    }
    await new Promise(resolve => setImmediate(resolve));
    expect(windows.at(-1)?.rows.map(r => r.text)).toEqual(["One", "Two", "Three"]);

    // Enter a folder that holds a single entry — and the device reports only that one line.
    driver.select(1);
    driver.handleMessage({ subunit: "NETRADIO", func: "LINE1TXT", value: "Only" });
    await new Promise(resolve => setImmediate(resolve));
    expect(windows.at(-1)?.rows.map(r => r.text)).toEqual(["Only"]);
  });
});

describe("YncaBrowseDriver remote pad (#613)", () => {
  it("sends every cursor key to MAIN, in the wire words of the official command list", () => {
    const { driver, sent } = setup(["NETRADIO"]);
    driver.open("netRadio");
    sent.length = 0;
    for (const value of driver.cursorValues ?? []) {
      driver.cursor(value);
    }
    expect(driver.cursorValues).toEqual(["up", "down", "left", "right", "select", "return", "home"]);
    expect(sent).toEqual([
      { subunit: "MAIN", func: "LISTCURSOR", value: "Up" },
      { subunit: "MAIN", func: "LISTCURSOR", value: "Down" },
      { subunit: "MAIN", func: "LISTCURSOR", value: "Left" },
      { subunit: "MAIN", func: "LISTCURSOR", value: "Right" },
      { subunit: "MAIN", func: "LISTCURSOR", value: "Sel" },
      { subunit: "MAIN", func: "LISTCURSOR", value: "Back" },
      { subunit: "MAIN", func: "LISTCURSOR", value: "Back to Home" },
    ]);
  });

  it("addresses MAIN and not the open source — that is where Left and Right exist", () => {
    // `@MAIN:LISTCURSOR` declares all seven keys; the source subunits declare only
    // Up/Down/Sel/Back/Back to Home. A pad on the source would have no Left — which is
    // exactly the key the reporter's receiver needs (#613).
    const { driver, sent } = setup(["NETRADIO"]);
    driver.open("netRadio");
    sent.length = 0;
    driver.cursor("left");
    expect(sent).toEqual([{ subunit: "MAIN", func: "LISTCURSOR", value: "Left" }]);
  });

  it("works with no menu open — the pad drives the on-screen menu, not a list", () => {
    const { driver, sent } = setup(["NETRADIO"]);
    driver.cursor("up");
    driver.menu("on_screen");
    expect(sent).toEqual([
      { subunit: "MAIN", func: "LISTCURSOR", value: "Up" },
      { subunit: "MAIN", func: "LISTMENU", value: "On Screen" },
    ]);
  });

  it("offers only the menu keys this protocol has, and sends nothing for the others", () => {
    const { driver, sent } = setup(["NETRADIO"]);
    expect(driver.menuValues).toEqual(["on_screen", "top_menu", "menu", "option", "display"]);
    driver.menu("home");
    driver.menu("home");
    driver.cursor("nonsense");
    expect(sent).toEqual([]);
  });

  it("sends nothing once the connection is closed", () => {
    const { driver, sent } = setup(["NETRADIO"]);
    driver.close();
    driver.cursor("up");
    expect(sent).toEqual([]);
  });

  // The engine judges a menu step by isOpen(): a step without an open menu is no press (D9 with GV-13).
  it("says no menu is open until a reported source opened one", () => {
    const { driver } = setup(["NETRADIO"]);
    expect(driver.isOpen()).toBe(false);
    driver.open("usb");
    expect(driver.isOpen()).toBe(false);
    driver.open("netRadio");
    expect(driver.isOpen()).toBe(true);
  });
});

describe("the 2015 generation's zone-wide pad (@MAIN:CURSOR / @MAIN:MENU, RX-A850 list)", () => {
  it("in the zone dialect the pad sends CURSOR/MENU with the 2015 words; the list dialect stays the default", () => {
    const { driver, sent } = setup(["NETRADIO"]);
    driver.cursor("return");
    expect(sent).toEqual([{ subunit: "MAIN", func: "LISTCURSOR", value: "Back" }]);
    sent.length = 0;
    driver.usePadDialect("zone");
    driver.cursor("return");
    driver.cursor("home");
    driver.cursor("select");
    driver.menu("display");
    driver.menu("top_menu");
    expect(sent).toEqual([
      { subunit: "MAIN", func: "CURSOR", value: "Return" },
      { subunit: "MAIN", func: "CURSOR", value: "Return to Home" },
      { subunit: "MAIN", func: "CURSOR", value: "Sel" },
      { subunit: "MAIN", func: "MENU", value: "Display" },
      { subunit: "MAIN", func: "MENU", value: "Top Menu" },
    ]);
  });

  // The official lists split by generation: 2012+ (SERVER) say Return / Return to Home on the list
  // and pad keys, 2010/11 (PC) say Back / Back to Home and have no Display key (audit 2026-09-24, B16).
  it("speaks the words of the device's generation", () => {
    const sent: Array<{ subunit: string; func: string; value: string }> = [];
    const client = {
      send: (subunit: string, func: string, value: string) => sent.push({ subunit, func, value }),
      get: (): void => {},
    };
    const returnGen = new YncaBrowseDriver(client, new Set(["SERVER"]), instantDelay, "list", {
      returnWords: true,
      display: true,
      pad: true,
    });
    returnGen.open("server");
    sent.length = 0;
    returnGen.back();
    returnGen.home();
    returnGen.cursor("return");
    expect(sent).toEqual([
      { subunit: "SERVER", func: "LISTCURSOR", value: "Return" },
      { subunit: "SERVER", func: "LISTCURSOR", value: "Return to Home" },
      { subunit: "MAIN", func: "LISTCURSOR", value: "Return" },
    ]);
    const backGen = new YncaBrowseDriver(client, new Set(["PC"]), instantDelay, "list", {
      returnWords: false,
      display: false,
      pad: true,
    });
    expect(backGen.menuValues).not.toContain("display");
  });

  // The six 2010 lists declare no pad on MAIN, and their sources know no `Back to Home` (audit 2026-09-29, B5).
  it("a 2010 receiver gets no pad, and reaches the menu root one Back per level", () => {
    const sent: Array<{ subunit: string; func: string; value: string }> = [];
    const client = {
      send: (subunit: string, func: string, value: string) => sent.push({ subunit, func, value }),
      get: (): void => {},
    };
    const first = new YncaBrowseDriver(client, new Set(["NETRADIO"]), instantDelay, "list", {
      returnWords: false,
      display: false,
      pad: false,
    });
    expect(first.cursorValues).toBeUndefined();
    expect(first.menuValues).toBeUndefined();
    first.cursor("up");
    first.menu("on_screen");
    expect(sent).toEqual([]);
    first.open("netRadio");
    first.handleMessage({ subunit: "NETRADIO", func: "LISTLAYER", value: "3" });
    sent.length = 0;
    first.home();
    expect(sent).toEqual([
      { subunit: "NETRADIO", func: "LISTCURSOR", value: "Back" },
      { subunit: "NETRADIO", func: "LISTCURSOR", value: "Back" },
    ]);
  });

  it("a device whose probe knows no pad function gets no pad either", () => {
    const client = { send: (): void => {}, get: (): void => {} };
    const none = new YncaBrowseDriver(client, new Set(["NETRADIO"]), instantDelay, "none", {
      returnWords: true,
      display: true,
      pad: true,
    });
    expect(none.cursorValues).toBeUndefined();
    expect(none.menuValues).toBeUndefined();
  });

  it("a refused key is sent once more in the dialect a probe switched to", () => {
    const { driver, sent } = setup(["NETRADIO"]);
    driver.usePadDialect("zone");
    driver.resend("LISTCURSOR", "Back to Home");
    expect(sent).toEqual([{ subunit: "MAIN", func: "CURSOR", value: "Return to Home" }]);
    sent.length = 0;
    driver.resend("LISTMENU", "Option");
    expect(sent).toEqual([{ subunit: "MAIN", func: "MENU", value: "Option" }]);
  });

  it("the menu keys are the five of both generations — Display included (RX-A3020 2012 list, RX-A850 2015 list)", () => {
    const { driver } = setup(["NETRADIO"]);
    expect(driver.menuValues).toEqual(["on_screen", "top_menu", "menu", "option", "display"]);
  });

  // The settle delay renders on a promise nobody holds, so a throw out of the engine would be an
  // unhandled rejection — and js-controller stops the instance for one. The pending flag has to
  // fall either way, or ONE failure would silence the window for the rest of the connection.
  it("a failing render is reported and does not silence the next burst", async () => {
    const { driver, debugLines } = setup(["NETRADIO"], true);
    driver.open("netRadio");
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    try {
      for (const [func, value] of BURST) {
        driver.handleMessage({ subunit: "NETRADIO", func, value });
      }
      await flush();
      // A second burst has to reach the engine again — proof the pending flag was cleared.
      for (const [func, value] of BURST) {
        driver.handleMessage({ subunit: "NETRADIO", func, value });
      }
      await flush();
    } finally {
      process.off("unhandledRejection", onRejection);
    }
    expect(rejections).toEqual([]);
    expect(debugLines.filter(line => line.includes("rendering the window failed"))).toHaveLength(2);
  });
});

// Fleet suite D9 (2026-10-22): a menu step counts as done only once the receiver took it — the engine confirms the
// button on that, never on a line the receiver refused or left unanswered.
describe("a menu step settles on the receiver's verdict", () => {
  function verdictSetup(verdict: "ok" | "restricted" | "unclear" | "skipped"): YncaBrowseDriver {
    return new YncaBrowseDriver(
      { send: () => Promise.resolve(verdict), get: (): void => {} },
      new Set(["NETRADIO"]),
      instantDelay,
    );
  }

  test("steps the receiver took settle", async () => {
    const driver = verdictSetup("ok");
    driver.open("netRadio");
    driver.pageDown();
    driver.back();
    await expect(driver.settled()).resolves.toBeUndefined();
  });

  test.each(["restricted", "unclear", "skipped"] as const)("a step that ended %s is no taken step", async verdict => {
    const driver = verdictSetup(verdict);
    driver.open("netRadio");
    await expect(driver.settled()).rejects.toThrow(`@MAIN:INP=NET RADIO not taken (${verdict})`);
    driver.pageUp();
    await expect(driver.settled()).rejects.toThrow(`@NETRADIO:LISTPAGE=Up not taken (${verdict})`);
    await expect(driver.settled()).resolves.toBeUndefined();
  });

  test("a client whose send rejects leaves an error, never an unhandled rejection", async () => {
    const driver = new YncaBrowseDriver(
      { send: () => Promise.reject(new Error("socket closed")), get: (): void => {} },
      new Set(["NETRADIO"]),
      instantDelay,
    );
    driver.open("netRadio");
    await expect(driver.settled()).rejects.toThrow("socket closed");
  });
});

// The pad's keys go straight to the wire: a refused one must reach the engine, or it leaves no trace (#615, #662).
describe("YncaBrowseDriver — the receiver's verdict on a pad key", () => {
  const driverSaying = (verdict: YncaSendVerdict, dialect: "list" | "zone" = "list"): YncaBrowseDriver =>
    new YncaBrowseDriver(
      { send: () => Promise.resolve(verdict), get: () => {} },
      new Set(["NETRADIO"]),
      instantDelay,
      dialect,
    );
  /**
   * @param verdict what the driver is asked for
   * @returns the error it ends with, undefined for a taken key
   */
  const errorOf = (verdict: Promise<void>): Promise<unknown> =>
    verdict.then(
      () => undefined,
      (e: unknown) => e,
    );

  it.each(["list", "zone"] as const)("a refused key rejects, a taken one does not (%s dialect)", async dialect => {
    for (const press of [(d: YncaBrowseDriver) => d.cursor("up"), (d: YncaBrowseDriver) => d.menu("on_screen")]) {
      const judged = (verdict: YncaSendVerdict): Promise<unknown> => {
        const driver = driverSaying(verdict, dialect);
        press(driver);
        return errorOf(driver.pressed());
      };
      expect(refusalReason(await judged("restricted"))).toBe("@RESTRICTED");
      expect(refusalReason(await judged("undefined"))).toBe("@UNDEFINED");
      expect(await judged("ok")).toBeUndefined();
      // Never went out: an error, but no refusal.
      const skipped = await judged("skipped");
      expect(skipped).toBeInstanceOf(Error);
      expect(refusalReason(skipped)).toBeUndefined();
    }
  });

  it.each(["list", "zone"] as const)("a key that sends nothing says so (%s dialect)", dialect => {
    const driver = driverSaying("ok", dialect);
    expect(driver.cursor("up")).toBeUndefined();
    expect(driver.menu("on_screen")).toBeUndefined();
    expect(driver.cursor("sideways")).toBe("unsent");
    expect(driver.menu("sideways")).toBe("unsent");
    driver.close();
    expect(driver.cursor("up")).toBe("unsent");
    expect(driver.menu("on_screen")).toBe("unsent");
  });

  it("a pad key's refusal is the pad's, not the next menu step's", async () => {
    const driver = driverSaying("restricted");
    driver.cursor("up");
    expect(errText(await errorOf(driver.pressed()))).toBe("@MAIN:LISTCURSOR=Up not taken (restricted)");
    expect(await errorOf(driver.settled())).toBeUndefined();
    // Taken once: the next key has its own verdict.
    expect(await errorOf(driver.pressed())).toBeUndefined();
  });
});
