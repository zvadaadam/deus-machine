/**
 * One terminal as it stands: a headless xterm fed everything the program prints. It restates
 * itself as text for a window that attaches, and answers what the program asks of a terminal.
 *
 * Answered here, once, however many windows show the terminal (they stay silent, see
 * `leaveAnswersToBackend` in the web app's `features/terminal/lib/attach.ts`): device attributes
 * (CSI c, CSI > c), status and cursor position (CSI n, CSI ? n), modes (CSI $ p, CSI ? $ p),
 * settings (DCS $ q), and colours (OSC 4, 10, 11, 12) from the window that last showed it.
 * Answered by nobody: window sizes (CSI t), the terminal's version (CSI > q), its termcap
 * (DCS + q) and the kitty keyboard (CSI ? u). A program takes silence as "not supported".
 *
 * Known limits. What xterm and its serializer do not say, a window that attaches does not get:
 * - tab stops the program moved, and the colours it saved together with the cursor;
 * - the line break still to come when the program stopped at the right edge with a scroll region or
 *   origin mode (CSI ? 6 h) on, and the cursor it had saved when it stopped there with neither;
 * - the cursor it saved above a region it set later, in origin mode;
 * - the address of a finished link (OSC 8), which it shows underlined;
 * - bold, where bold text directly follows dim text.
 * What arrives in two parts with a window attaching in between can differ there: an accent takes a
 * cell of its own, and of ESC, a control character and the rest of a sequence the rest is shown as
 * text. A sequence that sets one colour and asks for another (OSC 4, 10, 11) sets it only for
 * windows that attach later.
 */

import serialize from "@xterm/addon-serialize";
import headless from "@xterm/headless";
import type { TerminalColors } from "@shared/api/terminal";
import { TERMINAL_SCROLLBACK } from "@shared/terminal";

/**
 * The longest restatement, in characters. As JSON it is at most 25 MB, under the relay's 32 MB
 * frame. A thousand ordinary lines take about 0.1 MB; only a very wide terminal whose every cell
 * has its own colours reaches this.
 */
const SCREEN_MAX = 8 * 1024 * 1024;

/** The longest escape sequence held back while the rest of it is on its way. */
const TAIL_MAX = 64 * 1024;

/**
 * The kinds of escape sequence, up to where their end is missing. Beside each, a short one that
 * ends where it does, to stand for one too long to hold back.
 */
/* eslint-disable no-control-regex -- escape sequences are made of them */
const UNFINISHED: [RegExp, string][] = [
  [/\x1b[\0-\x17\x19\x1c-/\x7f]*/, "\x1b"],
  [/(?:\x1b\[|\x9b)[\0-\x17\x19\x1c-?\x7f]*/, "\x1b["],
  [/(?:\x1b\]|\x9d)[^\x07\x18\x1a\x1b\x80-\x9f]*\x1b?/, "\x1b]x"],
  [/(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x18\x1a\x1b\x80-\x9f]*\x1b?/, "\x1b_"],
];
/* eslint-enable no-control-regex */
const TAIL = new RegExp(`(?:${UNFINISHED.map(([{ source }]) => `(${source})`).join("|")})$`);

/** In a font's line-drawing set, "q" is a horizontal line. */
type Charset = Record<string, string> | undefined;
type Rgb = [number, number, number];
/** xterm's index of a colour: 0 to 255, then the text, the background and the cursor. */
type ColorEvent = { type: 0 | 1 | 2; index?: number; color?: Rgb };

/**
 * What a restatement needs and xterm does not offer: writing in this tick, so that what was sent
 * to the windows is always in the screen the next one gets, and the state its serializer leaves
 * out. `terminal-screen.test.ts` fails on both runtimes when an upgrade moves any of it.
 */
export interface Core {
  writeSync(data: string): void;
  buffer: {
    x: number;
    y: number;
    ybase: number;
    savedX: number;
    savedY: number;
    scrollTop: number;
    scrollBottom: number;
  };
  coreService: { isCursorHidden: boolean };
  coreMouseService: { activeEncoding: string };
  _charsetService: { glevel: number; _charsets: Charset[] };
  _inputHandler: {
    onColor(listener: (events: ColorEvent[]) => void): void;
    /** What the next character is drawn with. */
    _curAttrData: { fg: number; extended: { urlId: number } };
  };
  _oscLinkService: { getLinkData(urlId: number): { uri: string } | undefined };
}

/** The bit of `fg` that says a program underlined, as a link does without it. */
const UNDERLINED = 0x10000000;

export class TerminalScreen {
  private readonly term: headless.Terminal;
  private readonly serializer = new serialize.SerializeAddon();
  private readonly core: Core;
  private readonly decoder = new TextDecoder();
  /** The start of a sequence whose end has not arrived: neither drawn nor sent yet. */
  private tail = "";
  /** Colours the program set for itself. */
  private readonly ownColors = new Map<number, Rgb>();

  constructor(
    size: { cols: number; rows: number },
    /** What this terminal is drawn with; read when a program asks. */
    private readonly colors: () => TerminalColors,
    private readonly answer: (text: string) => void
  ) {
    this.term = new headless.Terminal({
      ...size,
      scrollback: TERMINAL_SCROLLBACK,
      // A program can ask how the cursor looks: this is how a window draws it.
      cursorBlink: true,
      allowProposedApi: true,
      // `writeSync` warns that it is not for general use.
      logLevel: "off",
    });
    this.term.loadAddon(this.serializer);
    this.core = (this.term as unknown as { _core: Core })._core;
    this.term.onData(answer);
    this.core._inputHandler.onColor((events) => events.forEach((event) => this.onColor(event)));
  }

  get cols(): number {
    return this.term.cols;
  }

  get rows(): number {
    return this.term.rows;
  }

  /**
   * Take what the program printed. Returns what a window should print now: whole characters and
   * whole sequences, so that a window never attaches in the middle of one.
   */
  write(bytes: Uint8Array): string {
    const text = this.tail + this.decoder.decode(bytes, { stream: true });
    const tail = TAIL.exec(text);
    this.tail = tail?.[0] ?? "";
    // Longer than anything a terminal shows (a picture in a format xterm does not draw): what came
    // of it is dropped, but for the first half of its end, and the rest passes unread.
    if (tail && this.tail.length > TAIL_MAX)
      this.tail =
        UNFINISHED[tail.slice(1).findIndex(Boolean)][1] +
        (this.tail.endsWith("\x1b") ? "\x1b" : "");
    return this.draw(tail ? text.slice(0, tail.index) : text);
  }

  /**
   * Print words of our own, after the program has ended: what it left unfinished never ends, and
   * a soft reset (DECSTR) undoes how it was drawing.
   */
  print(text: string): string {
    this.tail = "";
    return this.draw(`\x1b[!p${text}`);
  }

  private draw(text: string): string {
    if (text) this.core.writeSync(text);
    return text;
  }

  resize(cols: number, rows: number): void {
    this.term.resize(cols, rows);
  }

  /** The terminal as text that redraws it in any terminal of the same size. */
  restate(): string {
    let content = this.serializer.serialize();
    if (content.length > SCREEN_MAX) content = this.serializer.serialize({ scrollback: 0 });
    // Cells can hold any number of combining marks.
    if (content.length > SCREEN_MAX) return "\x1bcThis screen is too large to show.\r\n";
    // Switching to the alternate screen fills it with the current background.
    content = content.replace("\x1b[?1049h", "\x1b[0m\x1b[?1049h");
    return `\x1bc${this.restateColors()}${content}${this.restateState()}`;
  }

  /** What the serializer leaves out. */
  private restateState(): string {
    const { buffer, coreService, coreMouseService, _charsetService: charsets } = this.core;
    const { x, y, ybase, savedX, savedY, scrollTop, scrollBottom } = buffer;
    const { originMode } = this.term.modes;
    const cursorTo = (row: number, col: number) =>
      `\x1b[${row + 1 - (originMode ? scrollTop : 0)};${col + 1}H`;
    const { cursorStyle = "block", cursorBlink } = this.term.options;
    const isLines = (charset: Charset) => charset?.q === "─";
    const hasRegion = scrollTop !== 0 || scrollBottom !== this.term.rows - 1;
    let state = hasRegion ? `\x1b[${scrollTop + 1};${scrollBottom + 1}r` : "";
    // Past the last column the cursor waits to wrap, and any move loses that. So it stays where the
    // content left it, and a cursor the program had saved is given up.
    if (x < this.term.cols || hasRegion || originMode) {
      if (savedX || savedY) state += `${cursorTo(Math.max(savedY - ybase, 0), savedX)}\x1b7`;
      state += cursorTo(y, Math.min(x, this.term.cols - 1));
    }
    if (coreMouseService.activeEncoding === "SGR") state += "\x1b[?1006h";
    if (coreMouseService.activeEncoding === "SGR_PIXELS") state += "\x1b[?1016h";
    state += `\x1b[${{ block: 1, underline: 3, bar: 5 }[cursorStyle] + (cursorBlink ? 0 : 1)} q`;
    if (isLines(charsets._charsets[0])) state += "\x1b(0";
    if (isLines(charsets._charsets[1])) state += "\x1b)0";
    if (charsets.glevel === 1) state += "\x0e";
    // The content ends in the middle of a link, which it underlined for want of a better word.
    const { fg, extended } = this.core._inputHandler._curAttrData;
    const link = this.core._oscLinkService.getLinkData(extended.urlId);
    if (link) state += `${fg & UNDERLINED ? "" : "\x1b[24m"}\x1b]8;;${link.uri}\x1b\\`;
    // Said either way: a reset does not show a hidden cursor again.
    return `${state}\x1b[?25${coreService.isCursorHidden ? "l" : "h"}`;
  }

  private restateColors(): string {
    let own = "\x1b]104\x07\x1b]110\x07\x1b]111\x07\x1b]112\x07";
    for (const [index, color] of this.ownColors) own += `\x1b]${osc(index)};${spec(color)}\x07`;
    return own;
  }

  private onColor({ type, index, color }: ColorEvent): void {
    if (type === 1) this.ownColors.set(index!, color!);
    else if (type === 0)
      this.answer(
        `\x1b]${osc(index!)};${spec(this.ownColors.get(index!) ?? this.shown(index!))}\x1b\\`
      );
    else if (index !== undefined) this.ownColors.delete(index);
    else for (const own of [...this.ownColors.keys()]) if (own < 256) this.ownColors.delete(own);
  }

  /** A colour as the window draws it: its sixteen, then the 6×6×6 cube and the greys every terminal has. */
  private shown(index: number): Rgb {
    const { ansi, foreground, background, cursor } = this.colors();
    if (index >= 256) return rgb([foreground, background, cursor][index - 256]);
    if (index < 16) return rgb(ansi[index]);
    if (index >= 232) return Array(3).fill(8 + (index - 232) * 10) as Rgb;
    const cube = index - 16;
    const level = (step: number) => (step ? 55 + step * 40 : 0);
    return [level(Math.floor(cube / 36)), level(Math.floor(cube / 6) % 6), level(cube % 6)];
  }

  dispose(): void {
    this.term.dispose();
  }
}

/** The start of the sequence that sets or asks for a colour. */
const osc = (index: number) => (index < 256 ? `4;${index}` : String(index - 256 + 10));

const rgb = (hex: string) =>
  [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as Rgb;

/** X11's spelling of a colour, 16 bits a channel. */
const spec = (color: Rgb) =>
  `rgb:${color.map((channel) => channel.toString(16).padStart(2, "0").repeat(2)).join("/")}`;
