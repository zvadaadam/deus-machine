/**
 * What the windows showing one terminal are sent: its output in batches, or, while it prints
 * faster than anyone reads, its whole screen now and then.
 */

import { terminalOutput, type TerminalOutput } from "@shared/api/terminal";
import { isFollowed, publish } from "./streams";

/** Output is sent at once, then gathered for this long (or this much) before more is sent. */
const BATCH_MS = 10;
const BATCH_CHARS = 64 * 1024;
/** More than this printed in one period, and the periods that follow send the screen instead. */
const PERIOD_MS = 500;
const PERIOD_CHARS = 512 * 1024;

type Timer = ReturnType<typeof setTimeout>;
type Screen = Extract<TerminalOutput, { type: "screen" }>;

export class TerminalFeed {
  private pending = "";
  private batch: Timer | undefined;
  private periodEnds = 0;
  /** Printed since this period began, sent or not. */
  private printed = 0;
  /** Set while output is not sent: the screen it leaves is sent when this fires. */
  private restating: Timer | undefined;

  constructor(
    private readonly id: string,
    /** The terminal as it stands, everything given to `print` included. */
    private readonly screen: () => Screen,
    /** Hears every batch, sent or not. */
    private readonly onBatch: (text: string) => void
  ) {}

  print(text: string): void {
    this.pending += text;
    if (!this.batch || this.pending.length >= BATCH_CHARS) this.flush();
  }

  /** A follower arrived: those already here get what is pending, then it gets the screen. */
  open(): Screen {
    this.flush();
    return this.screen();
  }

  resized(cols: number, rows: number): void {
    this.flush();
    this.send({ type: "size", cols, rows });
  }

  /** The screen changed in a way its output does not say: everyone gets it again. */
  redraw(): void {
    this.flush();
    this.send(this.screen());
  }

  close(): void {
    clearTimeout(this.batch);
    clearTimeout(this.restating);
  }

  private flush(): void {
    clearTimeout(this.batch);
    this.batch = undefined;
    if (!this.pending) return;
    const data = this.pending;
    this.pending = "";
    this.batch = setTimeout(() => this.flush(), BATCH_MS);
    this.onBatch(data);

    const now = Date.now();
    if (!this.restating && now >= this.periodEnds) this.beginPeriod(now + PERIOD_MS);
    this.printed += data.length;
    if (this.restating) return;
    if (this.printed <= PERIOD_CHARS) this.send({ type: "data", data });
    else this.restating = setTimeout(() => this.restate(), this.periodEnds - now);
  }

  /** Send the screen for all that was not sent, and go back to sending output once it calms. */
  private restate(): void {
    this.flush();
    const { printed } = this;
    this.restating = undefined;
    if (!printed) return;
    let wait = PERIOD_MS;
    // With nobody here it is not made: a window that comes gets one then.
    if (isFollowed(terminalOutput, { id: this.id })) {
      const screen = this.screen();
      this.send(screen);
      // A huge screen is sent less often, so that it costs no more than the output would.
      wait = Math.max(wait, (screen.data.length * PERIOD_MS) / PERIOD_CHARS);
    }
    this.beginPeriod(Date.now() + wait);
    if (printed > PERIOD_CHARS) this.restating = setTimeout(() => this.restate(), wait);
  }

  private beginPeriod(ends: number): void {
    this.periodEnds = ends;
    this.printed = 0;
  }

  private send(event: TerminalOutput): void {
    publish(terminalOutput, { id: this.id }, event);
  }
}
