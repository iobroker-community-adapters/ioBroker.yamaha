/**
 * Shared contracts for the media-menu browsing surface (`player.browse.*`, issue #613).
 * One transport-neutral engine drives the states; each transport contributes a thin
 * {@link BrowseDriver} over its own list protocol (YNCA LISTINFO/LISTSEL, YXC
 * netusb getListInfo/setListControl, XML List_Info/List_Control). The surface mirrors
 * the device's own menu: an 8-line window, select-by-line, page/back/home, plus a
 * path auto-walk for scripts — the predecessor adapter's proven VIS workflow.
 */

/**
 * The lines of one menu window — eight on every protocol (YNCA `LINE1…LINE8`, XML `Line_1…Line_8`, and the window
 * MusicCast is asked for). The pages of a list are aligned to it: MusicCast takes a list index only in multiples of
 * eight (YXC Basic, `getListInfo`).
 */
export const BROWSE_LINES = 8;

/** The kind of a menu row, as the device reports it. */
export type BrowseRowKind = "folder" | "item" | "unplayable" | "unselectable";

/** One visible menu row. */
export interface BrowseRow {
  /** The row's line number within the window (1–8). */
  line: number;
  /** The row's raw text (no symbol prefix). */
  text: string;
  /** Whether the row is a folder, a playable item, or not selectable. */
  kind: BrowseRowKind;
  /** Cover/thumbnail URL, where the protocol carries one (YXC only). */
  thumbnail?: string;
  /**
   * A folder that can also be played as a whole (an album, a playlist — MusicCast attribute bits
   * b1 Select AND b2 Play); `player.browse.playLine` plays it, `selectLine` opens it.
   */
  playable?: boolean;
}

/** A snapshot of the device's current menu window. */
export interface BrowseWindow {
  /** The menu title (the current folder's name). */
  menuName: string;
  /** The menu depth (1 = root). */
  layer: number;
  /** Total entries in the current menu. */
  totalItems: number;
  /**
   * The device's cursor position within the whole list (1-based) — that is what the
   * official YNCA command list defines CURRLINE as ("absolute position number of current
   * cursor position"), and the XML `Current_Line` matches it. It is NOT necessarily the
   * window's first line: after stepping back out of a submenu the cursor sits on the row
   * that was entered. The YXC driver has a real window index and reports that. Either way it
   * lies on the page the window shows, which is all the engine reads from it.
   */
  currentLine: number;
  /** The visible rows (up to {@link BROWSE_LINES}). */
  rows: BrowseRow[];
}

/**
 * What pressing a pad key came to: `unsent` when nothing went out (no menu open, connection closed, no such key) — said
 * at once, so the press is never taken for one the device accepted.
 */
export type KeyPress = Promise<void> | void | "unsent";

/**
 * The per-transport list operations behind the engine. Every method may be async;
 * the driver reports fresh windows through the engine's `onWindow` (pull transports
 * fetch after each operation, YNCA also receives unsolicited auto-feedback).
 */
export interface BrowseDriver {
  /** The selectable sources as state-value → display-label entries. */
  sources(): Record<string, string>;
  /** Open a source's menu (the device keeps the session position). */
  open(source: string): Promise<void> | void;
  /** Select a visible line (1–8) — a folder opens, a playable item starts. */
  select(line: number): Promise<void> | void;
  /** Show the previous 8 lines. */
  pageUp(): Promise<void> | void;
  /** Show the next 8 lines. */
  pageDown(): Promise<void> | void;
  /** Go one menu level back. */
  back(): Promise<void> | void;
  /**
   * Whether a source's menu is open — opened through {@link open}; before that every step sends nothing. A driver
   * without it is taken as open.
   */
  isOpen?(): boolean;
  /**
   * The device's verdict on every step sent since the last call, for a driver whose steps go out without waiting for it
   * (YNCA): rejects when the device did not take one. A driver whose steps settle with their verdict has none.
   */
  settled?(): Promise<void>;
  /**
   * Play a folder line as a whole instead of opening it — only where the protocol can
   * (MusicCast); its presence creates `player.browse.playLine`.
   */
  playContainer?(line: number): Promise<void> | void;
  /** Return to the menu root. */
  home(): Promise<void> | void;
  /**
   * The cursor-pad values this transport supports, from {@link CURSOR_VALUES} — absent
   * where the protocol has no cursor pad. The device tree offers exactly this subset, so a
   * word that appears in the dropdown always works on that device.
   */
  cursorValues?: readonly string[];
  /**
   * The device's verdict on the pad key just pressed, for a driver whose keys go out unjudged — asked right behind the
   * press; rejects when the device did not take it.
   */
  pressed?(): Promise<void>;
  /**
   * Press a cursor key.
   *
   * @param value one of {@link cursorValues}
   * @returns `unsent` when nothing went out
   */
  cursor?(value: string): KeyPress;
  /** The menu keys this transport supports, from {@link MENU_VALUES} — absent where it has none. */
  menuValues?: readonly string[];
  /**
   * Press a menu key.
   *
   * @param value one of {@link menuValues}
   * @returns `unsent` when nothing went out
   */
  menu?(value: string): KeyPress;
}

/**
 * The on-screen remote, in ONE vocabulary for all three protocols.
 *
 * The words are MusicCast's, because that is the set `remote.cursor`/`remote.menu` have carried
 * since v1.x — a script that presses `select` today must keep working. YNCA and XML spell the
 * same keys differently on the wire (`Sel`, `Back to Home`, `Return to Home`); each driver
 * translates, so the datapoint means the same thing on a 2009 receiver and on a 2024 one.
 *
 * A transport publishes only the words it really has: the YNCA source subunits know no
 * Left/Right, and XML has menu keys only where desc.xml declares the zone-wide `Menu_Control`. A missing word is left
 * out of that device's dropdown rather than mapped onto something that merely looks similar.
 */
export const CURSOR_VALUES = ["up", "down", "left", "right", "select", "return", "home"] as const;

/** One cursor word — the type behind every transport's wire table. */
export type CursorValue = (typeof CURSOR_VALUES)[number];

/** The menu keys, same vocabulary rule as {@link CURSOR_VALUES}. */
export const MENU_VALUES = ["on_screen", "top_menu", "menu", "option", "display", "home"] as const;

/** One menu key — the type behind every transport's wire table. */
export type MenuValue = (typeof MENU_VALUES)[number];

/**
 * A transport's translation table: the words it really has, mapped to its own wire spelling.
 * `Partial` because no transport has to carry the whole vocabulary — no menu table has `home` (it is a
 * cursor key), the 2010/2011 YNCA lists have no `display`, MusicCast has no `home` on the cursor. What the type DOES enforce is that a table can only contain words from the vocabulary
 * above: until 2026-09-06 the three transports each kept a private literal list and
 * {@link CURSOR_VALUES} was read by nobody, so the lists had already drifted apart without
 * anything noticing (audit 2026-09-06).
 */
export type WireTable<K extends string> = Partial<Record<K, string>>;

/**
 * The pad's cursor keys on the wire of the 2012+ YNCA lists (`LISTCURSOR` of HTR-7065,
 * RX-A720/820/1020/2020/3020, RX-V673/773 and the source subunits; `CURSOR` of the RX-A850) and of
 * desc.xml (`List_Control` and `Cursor_Control,Cursor`, 7 of the 10 captured descriptors): `Sel`,
 * `Return`, `Return to Home`. ONE table — it stood three times in the drivers (audit 2026-09-29, A33).
 */
export const RETURN_CURSOR_WIRE: WireTable<CursorValue> = {
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  select: "Sel",
  return: "Return",
  home: "Return to Home",
};

/**
 * The menu keys on the wire of YNCA (`LISTMENU`/`MENU`) and desc.xml (`Cursor_Control,Menu_Control`):
 * no `home` — that is a cursor key. The 2010/2011 YNCA lists have no `Display`; the driver drops it there.
 */
export const MENU_WIRE: WireTable<MenuValue> = {
  on_screen: "On Screen",
  top_menu: "Top Menu",
  menu: "Menu",
  option: "Option",
  display: "Display",
};

/**
 * The wire spelling a transport has for one written word, or undefined when it has none.
 * Takes a plain string because that is what arrives from a state write — the lookup is the
 * validation.
 *
 * @param table the transport's wire table
 * @param value the vocabulary word that was written
 * @returns the transport's wire spelling, or undefined
 */
export function wireFor<K extends string>(table: WireTable<K>, value: string): string | undefined {
  // Own keys only: `toString` put `function toString()…` on the wire (review 2026-10-05, A35).
  return Object.hasOwn(table, value) ? (table as Record<string, string | undefined>)[value] : undefined;
}

/**
 * How the two text protocols name a row's kind. YNCA (`LINE1ATRIB`) and XML
 * (`Current_List` attribute) use the SAME four words — one table for both, so a new
 * attribute value is added once instead of in two drivers that then drift apart.
 */
export const ROW_KIND_BY_ATTRIBUTE: Readonly<Record<string, BrowseRowKind>> = {
  Container: "folder",
  Item: "item",
  "Unplayable Item": "unplayable",
  Unselectable: "unselectable",
};
