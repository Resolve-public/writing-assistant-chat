/**
 * Paces streamed prose so it appears at a steady speed instead of in the clumps the
 * network delivers.
 *
 * Providers deliver text in bursts: several updates within a couple of milliseconds,
 * then a pause of tens of milliseconds. Showing each burst as it lands makes the
 * text jump. This holds what has arrived and releases it a little per frame, at a
 * speed proportional to how far behind the display is, so the display trails the
 * stream by about {@link TRAIL_MS} at any arrival rate and never falls further
 * behind. The speed eases toward its target, which absorbs the burst rhythm.
 *
 * Pure and time-driven: the caller supplies elapsed time, so this owns no timer.
 */

/** How far the shown text trails the arrived text at a steady arrival rate, in ms. */
export const TRAIL_MS = 120;
/** How quickly the reveal speed follows a change in the backlog, in ms. */
const SPEED_EASE_MS = 80;
/** A reveal that stops inside a word finishes the word when it ends within this many characters. */
const WORD_REACH = 12;
/** A longer gap between frames (a hidden window, a stall) counts as this much time. */
export const MAX_FRAME_MS = 50;

export class StreamReveal {
  private target = "";
  private shown = 0;
  private speed = 0;
  private budget = 0;

  /** @param alreadyShown text already on screen, which the reveal continues from. */
  constructor(alreadyShown = "") {
    this.target = alreadyShown;
    this.shown = alreadyShown.length;
  }

  /** The text to show now. */
  get text(): string {
    return this.target.slice(0, this.shown);
  }

  /** Whether everything that has arrived is shown. */
  get caughtUp(): boolean {
    return this.shown >= this.target.length;
  }

  /**
   * Take the full text that has arrived so far. Text normally only grows; if it was
   * rewritten instead, the shown part is cut back to what the two still share.
   */
  setTarget(text: string): void {
    const shownText = this.text;
    if (!text.startsWith(shownText)) {
      this.shown = backOffSurrogate(text, commonPrefixLength(shownText, text));
    }
    this.target = text;
  }

  /** Move the reveal forward by the elapsed time. Returns whether the shown text changed. */
  advance(elapsedMs: number): boolean {
    const backlog = this.target.length - this.shown;
    if (backlog <= 0) {
      this.speed = 0;
      this.budget = 0;
      return false;
    }
    const elapsed = Math.min(Math.max(elapsedMs, 0), MAX_FRAME_MS);
    const wanted = backlog / TRAIL_MS;
    this.speed =
      this.speed === 0
        ? wanted
        : this.speed + (wanted - this.speed) * Math.min(1, elapsed / SPEED_EASE_MS);
    this.budget += this.speed * elapsed;
    const step = Math.floor(this.budget);
    if (step < 1) return false;
    const next = this.cutPoint(Math.min(this.target.length, this.shown + step));
    this.budget -= next - this.shown;
    this.shown = next;
    return true;
  }

  /** Where to stop near `end`: never inside a surrogate pair, and preferably not inside a word. */
  private cutPoint(end: number): number {
    if (end >= this.target.length) return this.target.length;
    if (isWordChar(this.target[end - 1]) && isWordChar(this.target[end])) {
      const limit = Math.min(this.target.length, end + WORD_REACH);
      for (let i = end; i < limit; i++) {
        if (!isWordChar(this.target[i])) return i;
      }
      if (limit === this.target.length) return limit;
    }
    return isLowSurrogate(this.target.charCodeAt(end)) ? end + 1 : end;
  }
}

/**
 * Where a new prose item's reveal starts when an item removed in the same update was showing
 * text it begins with: the longest such shown text, or "" to start from nothing.
 *
 * A provider can replace a streamed prose item with a new one carrying the same text. Claude
 * Code does when a completed fragment relabels the text block behind a thinking block (the
 * RFC-0011 incident fixture `split-thinking-text`). Without this the new item would type the
 * whole reply again from the start.
 */
export function continuedRevealStart(removedShown: readonly string[], text: string): string {
  let best = "";
  for (const shown of removedShown) {
    if (shown.length > best.length && text.startsWith(shown)) best = shown;
  }
  return best;
}

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && !/\s/u.test(char);
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function backOffSurrogate(text: string, index: number): number {
  return index > 0 && isLowSurrogate(text.charCodeAt(index)) ? index - 1 : index;
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}
