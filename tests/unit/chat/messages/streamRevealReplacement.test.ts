import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeCodeSdkMessageTranslator } from "../../../../src/api/sdk/claudeCodeSdkMessageTranslator";
import { sealCaptureFrame } from "../../../../src/api/assistantCapture";
import { AssistantTurnBuilder } from "../../../../src/chat/turns/AssistantTurnBuilder";
import type { AssistantTurnSnapshot } from "../../../../src/chat/turns/AssistantTurnBuilder";
import {
  buildAssistantTurnRenderModel,
  planAssistantTurnRenderUpdate,
  type AssistantTurnRenderItem,
} from "../../../../src/chat/messages/assistantTurnRenderModel";
import { StreamReveal, continuedRevealStart } from "../../../../src/chat/messages/streamReveal";

/**
 * A provider that replaces a streamed prose item with a new one must not make the paced reveal
 * type the reply again. Measured in the app on Claude Code with thinking on (2026-12-12): the
 * new item started from nothing and 3,317 characters appeared at once when the turn ended.
 */

const FIXTURE = join(
  process.cwd(),
  "tests",
  "fixtures",
  "provider-capture",
  "claude-code",
  "sdk-0.3.207-cli-2.1.218-split-thinking-text.json",
);

interface Frame {
  type?: string;
  event?: { type?: string; delta?: { type?: string; text?: string } };
  message?: { content?: Array<{ type?: string; text?: string }> };
}

/**
 * The recorded frames with one property of the live protocol put back. The fixture was
 * sanitized by giving every text its own placeholder, so its completed text block no longer
 * equals its streamed deltas; live, a completed block is exactly its deltas joined. The frame
 * order, segment boundaries and block relabelling, which decide the replacement, are untouched.
 */
function framesWithLiveText(): Frame[] {
  const frames = (JSON.parse(readFileSync(FIXTURE, "utf8")) as { frames: Frame[] }).frames;
  const streamed = frames
    .filter((f) => f.type === "stream_event" && f.event?.delta?.type === "text_delta")
    .map((f) => f.event?.delta?.text ?? "")
    .join("");
  for (const frame of frames) {
    for (const block of frame.type === "assistant" ? (frame.message?.content ?? []) : []) {
      if (block.type === "text") block.text = streamed;
    }
  }
  return frames;
}

/** The capture through the production translator and builder, one snapshot per batch. */
function replaySplitThinkingText(): AssistantTurnSnapshot[] {
  const fixture = { frames: framesWithLiveText() };
  const translator = new ClaudeCodeSdkMessageTranslator({
    createSegmentId: (index) => `segment-${index}`,
    toolCorrelation: "provider_id",
  });
  let next = 0;
  const builder = new AssistantTurnBuilder({
    turnId: "turn-replace",
    createId: (kind) => `${kind}-${(next += 1)}`,
  });
  const snapshots: AssistantTurnSnapshot[] = [];
  for (const raw of fixture.frames) {
    const frame = translator.translateFrame(raw);
    if (!frame) continue;
    const commit = builder.applyCaptureBatch(sealCaptureFrame("turn-replace#1", frame), 0);
    if (!commit.duplicate) snapshots.push(commit.snapshot);
  }
  return snapshots;
}

const proseOf = (items: readonly AssistantTurnRenderItem[]) =>
  new Map(
    items.flatMap((item) => (item.type === "prose" ? [[item.id, item.text] as const] : [])),
  );

describe("a prose item replaced mid-stream (Claude Code, split thinking and text)", () => {
  it("is removed and replaced in one update, by text that begins with what it showed", () => {
    const models = replaySplitThinkingText().map((snapshot) =>
      buildAssistantTurnRenderModel(snapshot, {}),
    );
    const replacements: Array<{ removed: string; added: string }> = [];
    for (let i = 1; i < models.length; i++) {
      const before = proseOf(models[i - 1].items);
      const after = proseOf(models[i].items);
      const plan = planAssistantTurnRenderUpdate(models[i - 1].items, models[i].items);
      const removed = plan.removed.flatMap((id) => (before.has(id) ? [before.get(id) ?? ""] : []));
      const added = plan.added.flatMap((id) => (after.has(id) ? [after.get(id) ?? ""] : []));
      if (removed.length > 0 && added.length > 0) {
        replacements.push({ removed: removed[0], added: added[0] });
      }
    }

    // The capture does replace the streamed item: this is the case being guarded.
    expect(replacements).toHaveLength(1);
    const [{ removed, added }] = replacements;
    expect(removed.length).toBeGreaterThan(0);
    expect(added.startsWith(removed)).toBe(true);

    // So the replacement's reveal continues from everything the removed item showed.
    expect(continuedRevealStart([removed], added)).toBe(removed);
    const reveal = new StreamReveal(continuedRevealStart([removed], added));
    reveal.setTarget(added);
    expect(reveal.text).toBe(removed);
  });
});

describe("continuedRevealStart", () => {
  it("starts from nothing when nothing was removed", () => {
    expect(continuedRevealStart([], "The harbor lantern")).toBe("");
  });

  it("starts from nothing when no removed text begins the new text", () => {
    expect(continuedRevealStart(["A different note"], "The harbor lantern")).toBe("");
  });

  it("takes the longest removed text that begins the new text", () => {
    expect(
      continuedRevealStart(["The", "The harbor", "Something else"], "The harbor lantern"),
    ).toBe("The harbor");
  });
});

describe("a reveal that continues", () => {
  it("shows what was already shown at once, and paces only the rest", () => {
    const reveal = new StreamReveal("The harbor ");
    reveal.setTarget("The harbor lantern burned all night");
    expect(reveal.text).toBe("The harbor ");
    expect(reveal.caughtUp).toBe(false);
  });

  it("cuts back like any reveal when the text is rewritten rather than extended", () => {
    const reveal = new StreamReveal("The harbor ");
    reveal.setTarget("A storm came in");
    expect(reveal.text).toBe("");
  });
});
