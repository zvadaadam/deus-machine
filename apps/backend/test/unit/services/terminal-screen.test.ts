/**
 * A window that attaches to a terminal in the middle of anything ends up with the screen of one
 * that was there from the start, and what a program asks is answered once. It runs on both engines
 * the backend runs on (`bun run test:backend` and `bun run test:bun`).
 */
import headless from "@xterm/headless";
import { TERMINAL_SCROLLBACK } from "@shared/terminal";
import { describe, expect, it } from "vitest";
import { TerminalScreen, type Core } from "../../../src/services/terminal-screen";

const SIZE = { cols: 40, rows: 10 };
const COLORS = {
  ansi: Array.from({ length: 16 }, (_, index) => `#0000${index.toString(16).padStart(2, "0")}`),
  foreground: "#aabbcc",
  background: "#112233",
  cursor: "#445566",
};
const bytes = (text: string) => new TextEncoder().encode(text);

function open(size = SIZE) {
  const answers: string[] = [];
  const screen = new TerminalScreen(
    size,
    () => COLORS,
    (text) => answers.push(text)
  );
  return { screen, answers, print: (text: string) => screen.write(bytes(text)) };
}

/** A window's terminal. `DIRTY` is what one shows that was attached before its socket dropped. */
const DIRTY =
  "old\x1b[?1049h\x1b[?25lold screen\x1b[3;5r\x1b[?6h\x1b[?1003h\x1b[?1006h\x1b(0\x1b[4h\x1b[41mx";
function openWindow(size = SIZE) {
  const term = new headless.Terminal({
    ...size,
    scrollback: TERMINAL_SCROLLBACK,
    cursorBlink: true,
    allowProposedApi: true,
    logLevel: "off",
  });
  const core = (term as unknown as { _core: Core })._core;
  return { term, core, draw: (text: string) => core.writeSync(text) };
}

/** All a person sees, and all that decides how the program is typed to. */
function look({ term, core }: ReturnType<typeof openWindow>) {
  const { active, normal } = term.buffer;
  const lines = (active === normal ? [normal] : [normal, active]).map((buffer) =>
    Array.from({ length: buffer.length }, (_, y) => {
      const line = buffer.getLine(y)!;
      return Array.from({ length: line.length }, (_, x) => {
        const cell = line.getCell(x)!;
        const style = [
          cell.getFgColorMode() + cell.getFgColor(),
          cell.getBgColorMode() + cell.getBgColor(),
          cell.isBold(),
          cell.isItalic(),
          Boolean(cell.isUnderline()),
          cell.isInverse(),
        ];
        return `${cell.getChars() || " "}${style.some(Boolean) ? style.join() : ""}`;
      }).join("");
    })
  );
  return {
    lines,
    // Past the last column it is drawn on it.
    cursor: [
      Math.min(active.cursorX, term.cols - 1),
      active.cursorY,
      core.coreService.isCursorHidden,
    ],
    style: [term.options.cursorStyle, term.options.cursorBlink],
    modes: term.modes,
    mouse: core.coreMouseService.activeEncoding,
  };
}

/** Every kind of state a program can leave a terminal in, each used again after it was set. */
const PROGRAM = [
  "plain \x1b[1;31mbold red\x1b[0m \x1b[4;38;5;208munder\x1b[24;48;2;10;20;30mback\x1b[0m\r\n",
  "wide 你好 e\u0301 👩‍💻 \x1b[7minverse\x1b[0m\ttab\r\n",
  "a line that is longer than the terminal is wide, so that it wraps\r\n",
  "\x1b[42mgreen to the end\x1b[K\x1b[0m\r\n",
  "\x1b]0;a title\x07\x1b]8;;https://example.test\x1b\\link\x1b]8;;\x1b\\ no link\r\n",
  "\x1b(0lqqqk\x1b(B box \x1b)0\x0ex\x0f\r\n",
  "\x1b[?2004h\x1b[?1h\x1b=\x1b[5 q",
  // The alternate screen, as an editor uses it.
  "\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H\x1b[44mheader\x1b[K\x1b[0m\x1b[10;1Hfooter",
  "\x1b[2;9r\x1b[9;1Hbottom\r\nscrolled\r\nagain\x1b[2;1H\x1bMabove",
  "\x1b[4;3H\x1b7\x1b[6;1Haway\x1b8back",
  "\x1b[?6h\x1b[1;1Horigin\x1b[?6l\x1b[r\x1b[3;1H\x1b[4hinsert\x1b[4l\x1b[2P\x1b[1L\x1b[3X",
  "\x1b[?1002h\x1b[?1006h\x1b[?7l\x1b[7;35Hno wrapping here\x1b[?7h",
  "\x1b[?1002l\x1b[?1006l\x1b[?25h\x1b[?1049l",
  "after\r\n\x1b[2 q\x1b[?1l\x1b>\x1b[?2004l",
  Array.from({ length: 12 }, (_, line) => `line ${line}\r\n`).join(""),
  "prompt $ ",
].join("");

/**
 * Every byte of the program a window can come in at. Not between a letter and its accent, nor
 * inside a joined emoji: a terminal joins a mark only to what was printed just before it, so one
 * that comes in exactly there draws the mark in a cell of its own.
 */
const ENTRIES = Array.from(PROGRAM).reduce(
  ({ at, entries }, character) => {
    const next = Array.from(bytes(character), (_, index) => at + index);
    if (/[\u0301\u200d]/.test(character)) next.length = 0;
    return { at: at + bytes(character).length, entries: [...entries, ...next] };
  },
  { at: 0, entries: [] as number[] }
).entries;

/** What `typeof` says of each field, named one by one: a field added to `Core` is asked for here. */
type Kinds<T> = {
  [K in keyof T]: T[K] extends (...args: never[]) => unknown
    ? "function"
    : T[K] extends string
      ? "string"
      : T[K] extends number
        ? "number"
        : T[K] extends boolean
          ? "boolean"
          : T[K] extends unknown[]
            ? "object"
            : Kinds<T[K]>;
};

it("xterm still has every field the screen reads that xterm does not offer", () => {
  const kinds: Kinds<Core> = {
    writeSync: "function",
    buffer: {
      x: "number",
      y: "number",
      ybase: "number",
      savedX: "number",
      savedY: "number",
      scrollTop: "number",
      scrollBottom: "number",
    },
    coreService: { isCursorHidden: "boolean" },
    coreMouseService: { activeEncoding: "string" },
    _charsetService: { glevel: "number", _charsets: "object" },
    _inputHandler: {
      onColor: "function",
      _curAttrData: { fg: "number", extended: { urlId: "number" } },
    },
    _oscLinkService: { getLinkData: "function" },
  };
  const found = (value: unknown, kind: unknown): unknown =>
    typeof kind === "string"
      ? typeof value
      : Object.fromEntries(
          Object.entries(kind as object).map(([field, inner]) => [
            field,
            found((value as Record<string, unknown> | undefined)?.[field], inner),
          ])
        );
  expect(found(openWindow().core, kinds)).toEqual(kinds);
});

describe("a window that attaches", () => {
  const program = bytes(PROGRAM);

  it("ends up with the screen of one that was there from the start, wherever it comes in", () => {
    const always = openWindow();
    always.draw(PROGRAM);
    const expected = look(always);
    for (const cut of ENTRIES) {
      const { screen } = open();
      screen.write(program.slice(0, cut));
      const late = openWindow();
      late.draw(DIRTY);
      late.draw(screen.restate());
      late.draw(screen.write(program.slice(cut)));
      expect({ cut, ...look(late) }).toEqual({ cut, ...expected });
    }
  });

  it("shows at once what the others show", () => {
    for (const cut of ENTRIES) {
      const { screen } = open();
      const early = openWindow();
      early.draw(screen.write(program.slice(0, cut)));
      const late = openWindow();
      late.draw(DIRTY);
      late.draw(screen.restate());
      expect({ cut, ...look(late) }).toEqual({ cut, ...look(early) });
    }
  });

  it.each([
    ["as a link is", "", false],
    ["because the program underlined it too", "\x1b[4m", true],
  ])("in the middle of a link, has the rest of it underlined %s", (_, before, after) => {
    const { print, screen } = open();
    print(`${before}\x1b]8;;https://example.test\x1b\\li`);
    const { term, core, draw } = openWindow();
    draw(screen.restate());
    const { urlId } = core._inputHandler._curAttrData.extended;
    expect(core._oscLinkService.getLinkData(urlId)?.uri).toBe("https://example.test");
    draw(print("nk\x1b]8;;\x1b\\ on"));
    const cell = (x: number) => term.buffer.active.getLine(0)!.getCell(x)!;
    expect(cell(3).getChars()).toBe("k");
    expect(cell(3).isUnderline()).toBeTruthy();
    expect(Boolean(cell(5).isUnderline())).toBe(after);
  });

  it("is never sent part of a character or of a sequence", () => {
    const text =
      "é你👩\x1b[31mred\x1b]0;title\x1b\\\x1bP$q q\x1b\\\x1b(0q\x1b(Bend" +
      // The one-character spellings, and controls that a terminal obeys inside a sequence.
      "\x9b32mred\x9d0;title\x07\x90$q q\x9c\x1b[3\b3\x7fmred";
    const all = bytes(text);
    for (let cut = 0; cut <= all.length; cut++) {
      const { screen } = open();
      const sent = [screen.write(all.slice(0, cut)), screen.write(all.slice(cut))];
      expect(sent.join("")).toBe(text);
      expect(sent[0]).not.toContain("\ufffd");
      const window = openWindow();
      window.draw(sent[0]);
      // Were a sequence open, it would swallow this. In the line-drawing set it is "≠".
      window.draw("|");
      expect(window.term.buffer.active.getLine(0)!.translateToString(true)).toMatch(/[|≠]$/);
    }
  });

  it("has the last thousand lines", () => {
    const { print, screen } = open();
    print(Array.from({ length: 1_500 }, (_, line) => `line ${line}\r\n`).join(""));
    const { term, draw } = openWindow();
    draw(screen.restate());
    expect(term.buffer.active.length).toBe(TERMINAL_SCROLLBACK + SIZE.rows);
    expect(term.buffer.active.getLine(0)!.translateToString(true)).toBe("line 491");
  });

  it("follows a change of size", () => {
    const { print, screen } = open();
    print("one\r\ntwo\r\n\x1b[?1049h\x1b[Hfull");
    screen.resize(60, 20);
    print("\x1b[20;55Hcorner");
    const window = openWindow({ cols: 60, rows: 20 });
    window.draw(screen.restate());
    expect(window.term.buffer.active.getLine(19)!.translateToString(true).trim()).toBe("corner");
    window.draw(print("\x1b[?1049l"));
    expect(window.term.buffer.active.getLine(1)!.translateToString(true)).toBe("two");
  });
});

describe("a sequence longer than any a terminal shows", () => {
  const picture = "0123456789".repeat(20_000);

  it.each([
    ["a picture", `\x1bPq${picture}\x1b\\`],
    ["one that is cancelled", `\x1bPq${picture}\x18`],
    ["a clipboard", `\x1b]52;c;${picture}\x07`],
    ["a clipboard, spelled shorter", `\x9d52;c;${picture}\x07`],
    ["a number", `\x1b[${picture}m`],
  ])("%s passes unread, and what follows is drawn", (_, sequence) => {
    const { print, screen } = open();
    const all = `before ${sequence}after`;
    let sent = "";
    for (let at = 0; at < all.length; at += 10_000) sent += print(all.slice(at, at + 10_000));
    expect(sent.length).toBeLessThan(100_000);
    for (const text of [sent, screen.restate()]) {
      const { term, draw } = openWindow();
      draw(text);
      expect(term.buffer.active.getLine(0)!.translateToString(true)).toBe("before after");
    }
  });

  // Its two-character end arrives in two parts, on either side of the longest that is held back.
  it.each(["\x1b]52;c;", "\x1bPq"])("ends where it does in xterm, cut in its end (%j)", (start) => {
    const held = 64 * 1024 - start.length;
    for (const length of [held - 2, held - 1, held, held + 1, held + 40_000]) {
      const chunks = [`before ${start}${"z".repeat(length)}\x1b`, "\\after ", "\x1b[1mbold"];
      const { print, screen } = open();
      const [uncut, live, late] = [openWindow(), openWindow(), openWindow()];
      for (const chunk of chunks) {
        uncut.draw(chunk);
        live.draw(print(chunk));
      }
      late.draw(screen.restate());
      for (const window of [live, late])
        expect(window.term.buffer.active.getLine(0)!.translateToString(true)).toBe(
          uncut.term.buffer.active.getLine(0)!.translateToString(true)
        );
    }
  });

  it("does not swallow our own words when its program ends", () => {
    const { print, screen } = open();
    print("before \x1bPq0123");
    expect(screen.print("ended")).toMatch(/ended$/);
    expect(screen.restate()).toContain("before ended");
  });
});

it("our own words are readable, however the program was drawing when it ended", () => {
  const { print, screen } = open();
  const window = openWindow();
  window.draw(print("a \x1b[8;31;7m\x1b(0\x1b[3;5r\x1b[?25l"));
  window.draw(screen.print("\r\nqqq"));
  const late = openWindow();
  late.draw(screen.restate());
  for (const { term, core } of [window, late]) {
    const line = term.buffer.active.getLine(1)!;
    expect(line.translateToString(true)).toBe("qqq");
    expect(line.getCell(0)!.isAttributeDefault()).toBe(true);
    expect(core.coreService.isCursorHidden).toBe(false);
  }
});

describe("a screen too large to send", () => {
  it("loses the lines above it", () => {
    const { print, screen } = open({ cols: 500, rows: 200 });
    let color = 0;
    const cell = () =>
      `\x1b[38;2;${++color % 256};${(color >> 8) % 256};1;48;2;1;2;${color % 251}mx`;
    for (let line = 0; line < 800; line++) print(Array.from({ length: 500 }, cell).join(""));
    const text = screen.restate();
    expect(text.length).toBeLessThan(8 * 1024 * 1024);
    const { term, draw } = openWindow({ cols: 500, rows: 200 });
    draw(text);
    expect(term.buffer.active.length).toBe(200);
    expect(term.buffer.active.getLine(0)!.translateToString(true)).toBe("x".repeat(500));
  }, 20_000);

  it("says so when even the visible lines are", () => {
    const { print, screen } = open();
    for (let part = 0; part < 90; part++) print(`${part ? "" : "e"}${"\u0301".repeat(100_000)}`);
    expect(screen.restate()).toBe("\x1bcThis screen is too large to show.\r\n");
  }, 20_000);
});

describe("what a program asks of its terminal", () => {
  it.each([
    ["what it is", "\x1b[c", "\x1b[?1;2c"],
    ["its version", "\x1b[>c", "\x1b[>0;276;0c"],
    ["whether it is there", "\x1b[5n", "\x1b[0n"],
    ["where the cursor is", "\x1b[3;4H\x1b[6n", "\x1b[3;4R"],
    ["where the cursor is, the private way", "\x1b[3;4H\x1b[?6n", "\x1b[?3;4R"],
    ["a private mode", "\x1b[?25$p", "\x1b[?25;1$y"],
    ["a mode", "\x1b[4$p", "\x1b[4;2$y"],
    ["how the cursor looks", "\x1bP$q q\x1b\\", "\x1bP1$r1 q\x1b\\"],
    ["its text colour", "\x1b]10;?\x07", "\x1b]10;rgb:aaaa/bbbb/cccc\x1b\\"],
    ["its background", "\x1b]11;?\x1b\\", "\x1b]11;rgb:1111/2222/3333\x1b\\"],
    ["its cursor's colour", "\x1b]12;?\x07", "\x1b]12;rgb:4444/5555/6666\x1b\\"],
    ["one of the sixteen colours", "\x1b]4;9;?\x07", "\x1b]4;9;rgb:0000/0000/0909\x1b\\"],
    ["a colour of the cube", "\x1b]4;196;?\x07", "\x1b]4;196;rgb:ffff/0000/0000\x1b\\"],
    ["a grey", "\x1b]4;250;?\x07", "\x1b]4;250;rgb:bcbc/bcbc/bcbc\x1b\\"],
    ["a colour it set", "\x1b]11;#ff0000\x07\x1b]11;?\x07", "\x1b]11;rgb:ffff/0000/0000\x1b\\"],
    [
      "a colour it gave back",
      "\x1b]11;#f00\x07\x1b]111\x07\x1b]11;?\x07",
      "\x1b]11;rgb:1111/2222/3333\x1b\\",
    ],
  ])("%s: one answer", (_, question, answer) => {
    const { print, answers } = open();
    print(question);
    expect(answers).toEqual([answer]);
  });

  it.each([
    ["its size", "\x1b[18t"],
    ["its name", "\x1b[>q"],
    ["its termcap", "\x1bP+q544e\x1b\\"],
    ["the kitty keyboard", "\x1b[?u"],
    ["its light or dark theme", "\x1b[?996n"],
  ])("%s: silence", (_, question) => {
    const { print, answers } = open();
    print(question);
    expect(answers).toEqual([]);
  });

  it("is not asked again by a window that attaches", () => {
    const { print, screen, answers } = open();
    print("\x1b[c\x1b[6n\x1b]11;?\x07");
    answers.length = 0;
    const { term, draw } = openWindow();
    term.onData((data) => answers.push(data));
    draw(screen.restate());
    expect(answers).toEqual([]);
  });

  it("restates the colours the program set, and only those", () => {
    const { print, screen } = open();
    print("\x1b]4;1;#ff0000;2;#00ff00\x07\x1b]104;2\x07\x1b]10;#0000ff\x07");
    expect(screen.restate()).toContain(
      "\x1b]104\x07\x1b]110\x07\x1b]111\x07\x1b]112\x07" +
        "\x1b]4;1;rgb:ffff/0000/0000\x07\x1b]10;rgb:0000/0000/ffff\x07"
    );
    print("\x1b]104\x07\x1b]110\x07");
    expect(screen.restate()).not.toContain("rgb:");
  });
});
