import { describe, expect, it } from "vitest";
import { MAX_FRAME_MS, StreamReveal, TRAIL_MS } from "../../../../src/chat/messages/streamReveal";

const FRAME_MS = 1000 / 60;

function words(count: number): string {
  const pool = ["lantern", "harbor", "ash", "quiet", "river", "of", "a", "stone", "glass"];
  return Array.from({ length: count }, (_, i) => pool[i % pool.length]).join(" ");
}

/** Arrival in clumps, as measured live: a few updates close together, then a pause. */
function clumpedArrivals(text: string, charsPerUpdate: number, perClump: number, pauseMs: number) {
  const arrivals: { at: number; length: number }[] = [];
  let at = 0;
  let length = 0;
  let inClump = 0;
  while (length < text.length) {
    length = Math.min(text.length, length + charsPerUpdate);
    arrivals.push({ at, length });
    inClump += 1;
    if (inClump === perClump) {
      inClump = 0;
      at += pauseMs;
    } else {
      at += 1.6;
    }
  }
  return arrivals;
}

/** Drive a reveal frame by frame against timed arrivals; returns the characters shown per frame. */
function simulate(text: string, arrivals: { at: number; length: number }[], frames: number) {
  const reveal = new StreamReveal();
  const shownPerFrame: number[] = [];
  const lagPerFrame: number[] = [];
  let next = 0;
  for (let frame = 1; frame <= frames; frame++) {
    const now = frame * FRAME_MS;
    while (next < arrivals.length && arrivals[next].at <= now) {
      reveal.setTarget(text.slice(0, arrivals[next].length));
      next += 1;
    }
    const before = reveal.text.length;
    reveal.advance(FRAME_MS);
    shownPerFrame.push(reveal.text.length - before);
    const arrived = next === 0 ? 0 : arrivals[next - 1].length;
    lagPerFrame.push(arrived - reveal.text.length);
  }
  return { reveal, shownPerFrame, lagPerFrame };
}

describe("StreamReveal", () => {
  it("spreads one large burst over several frames instead of showing it at once", () => {
    const reveal = new StreamReveal();
    const text = words(80);
    reveal.setTarget(text);

    const steps: number[] = [];
    while (!reveal.caughtUp && steps.length < 200) {
      const before = reveal.text.length;
      reveal.advance(FRAME_MS);
      steps.push(reveal.text.length - before);
    }

    expect(reveal.text).toBe(text);
    expect(steps.length).toBeGreaterThan(5);
    expect(Math.max(...steps)).toBeLessThan(text.length / 4);
    expect(steps.length * FRAME_MS).toBeLessThan(1500);
  });

  it("evens out clumped arrival into a steady reveal that trails by a bounded lag", () => {
    const text = words(400);
    // The measured pattern: five updates of about 18 characters 1.6 ms apart, then about 50 ms.
    const arrivals = clumpedArrivals(text, 18, 5, 50);
    const frames = Math.floor(arrivals[arrivals.length - 1].at / FRAME_MS);
    const { shownPerFrame, lagPerFrame } = simulate(text, arrivals, frames);

    // Shown immediately, the arrival would put whole clumps on some frames and nothing on
    // others. Paced, after a short warm-up, every frame shows something, and no frame shows
    // much more than the average.
    const steady = shownPerFrame.slice(20);
    const mean = steady.reduce((a, b) => a + b, 0) / steady.length;
    expect(Math.min(...steady)).toBeGreaterThan(0);
    expect(Math.max(...steady)).toBeLessThan(mean * 2.5);

    const arrivalRate = text.length / arrivals[arrivals.length - 1].at;
    expect(Math.max(...lagPerFrame.slice(20))).toBeLessThan(arrivalRate * TRAIL_MS * 2.5);
  });

  it("keeps the speed even when large clumps arrive far apart", () => {
    const text = words(400);
    // Larger, sparser clumps: ten updates of 30 characters, then 120 ms of nothing. Speed
    // set straight from the backlog surges after each clump and sags before the next.
    const arrivals = clumpedArrivals(text, 30, 10, 120);
    const frames = Math.floor(arrivals[arrivals.length - 1].at / FRAME_MS);
    const { shownPerFrame } = simulate(text, arrivals, frames);

    const steady = shownPerFrame.slice(20);
    const mean = steady.reduce((a, b) => a + b, 0) / steady.length;
    const spread = Math.sqrt(steady.reduce((a, b) => a + (b - mean) ** 2, 0) / steady.length);
    expect(spread / mean).toBeLessThan(0.2);
  });

  it("catches up once arrival stops, and then reports no change", () => {
    const text = words(300);
    const reveal = new StreamReveal();
    reveal.setTarget(text);
    let elapsed = 0;
    while (!reveal.caughtUp && elapsed < 5000) {
      reveal.advance(FRAME_MS);
      elapsed += FRAME_MS;
    }
    expect(reveal.text).toBe(text);
    expect(elapsed).toBeLessThan(1500);
    expect(reveal.advance(FRAME_MS)).toBe(false);
  });

  it("stops between words when the words are short", () => {
    const text = words(120);
    const reveal = new StreamReveal();
    reveal.setTarget(text);
    while (!reveal.caughtUp) {
      reveal.advance(FRAME_MS);
      const shown = reveal.text;
      if (shown.length > 0 && shown.length < text.length) {
        const insideWord = text[shown.length - 1] !== " " && text[shown.length] !== " ";
        expect(insideWord, `stopped inside a word at ${shown.length}`).toBe(false);
      }
    }
  });

  it("never splits a surrogate pair", () => {
    // U+1D400 is outside the basic plane, so each one is two UTF-16 code units.
    const text = "\u{1D400}".repeat(200);
    const reveal = new StreamReveal();
    reveal.setTarget(text);
    while (!reveal.caughtUp) {
      reveal.advance(FRAME_MS);
      expect(reveal.text.length % 2).toBe(0);
    }
  });

  it("cuts back to the shared start when the text is rewritten rather than extended", () => {
    const reveal = new StreamReveal();
    reveal.setTarget("The harbor lantern burned all night");
    for (let i = 0; i < 60; i++) reveal.advance(FRAME_MS);
    expect(reveal.text).toBe("The harbor lantern burned all night");

    reveal.setTarget("The harbor stayed dark");
    expect("The harbor stayed dark".startsWith(reveal.text)).toBe(true);
    expect(reveal.text).toBe("The harbor ");
  });

  it("treats a long gap between frames as one frame, so a stall does not dump the backlog", () => {
    const text = words(200);
    const stalled = new StreamReveal();
    const capped = new StreamReveal();
    for (const reveal of [stalled, capped]) {
      reveal.setTarget(text);
      reveal.advance(FRAME_MS);
    }
    stalled.advance(10_000);
    capped.advance(MAX_FRAME_MS);
    expect(stalled.text).toBe(capped.text);
    expect(stalled.caughtUp).toBe(false);
  });
});
