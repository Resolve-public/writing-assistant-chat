import { describe, expect, it } from "vitest";
import reasoningThenCall from "../../fixtures/openai-responses/reasoning-then-call.json";
import twoReasoningThenAnswer from "../../fixtures/openai-responses/two-reasoning-then-answer.json";
import cutOffByCap from "../../fixtures/openai-responses/cut-off-by-cap.json";
import plainMessage from "../../fixtures/openai-responses/plain-message.json";
import withKeepalive from "../../fixtures/openai-responses/with-keepalive.json";
import outOfCredit from "../../fixtures/openai-responses/out-of-credit.json";
import {
  OpenAIResponsesStreamTranslator,
  responsesStreamPacer,
} from "../../../src/api/openAIResponsesStreamTranslator";
import { ApiHttpError } from "../../../src/api/apiHttpError";
import { isRetryable } from "../../../src/api/retry";
import { validateProviderReplayCapsule } from "../../../src/chat/turns/assistantTurnValidation";
import type { AssistantStreamEvent } from "../../../src/api/usageTypes";
import type { OpenAIReplayCapsule } from "../../../src/shared/types";

/**
 * Driven only by recorded streams (tests/fixtures/openai-responses/, see its README), per the
 * Responses client plan's test discipline: no hand-written event sequences except the error
 * shapes, which run 1 recorded as event types and an error body only.
 */
type Fixture = Array<Record<string, unknown>>;

function run(fixture: Fixture) {
  const translator = new OpenAIResponsesStreamTranslator({ segmentId: "segment-1" });
  const events: AssistantStreamEvent[] = [];
  for (const payload of fixture) events.push(...translator.translate(payload));
  events.push(...translator.finishEvents());
  return { events, metadata: translator.metadata(), key: translator.providerMessageKey() };
}

/** The output array the stream's terminal event carries, the ground truth. */
function finalOutput(fixture: Fixture): Array<Record<string, unknown>> {
  const terminal = fixture.find((event) =>
    ["response.completed", "response.incomplete"].includes(event.type as string),
  ) as { response: { output: Array<Record<string, unknown>> } };
  return terminal.response.output;
}

const prose = (events: AssistantStreamEvent[]) =>
  events.flatMap((event) => (event.type === "prose_delta" ? [event.delta] : [])).join("");

const messageText = (item: Record<string, unknown>) =>
  (item.content as Array<{ text: string }>).map((part) => part.text).join("");

describe("OpenAIResponsesStreamTranslator", () => {
  it("reasoning then a call: one call with its provider id, arguments whole, reasoning kept", () => {
    const { events, metadata, key } = run(reasoningThenCall as Fixture);
    const output = finalOutput(reasoningThenCall as Fixture);
    const call = output[1] as { call_id: string; name: string; arguments: string; id: string };

    expect(key).toBe("resp_fixture_1");
    expect(events[0]).toEqual({
      type: "segment_start",
      segmentId: "segment-1",
      providerMessageId: "resp_fixture_1",
    });
    const start = events.find((event) => event.type === "tool_call_start");
    expect(start).toMatchObject({ toolName: call.name });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "tool_call_identity",
        toolCallId: call.call_id,
        correlation: "provider_id",
      }),
    );
    const args = events
      .flatMap((event) => (event.type === "tool_call_delta" ? [event.argumentsDelta ?? ""] : []))
      .join("");
    expect(args).toBe(call.arguments);
    expect(prose(events)).toBe("");
    expect(events.slice(-2)).toEqual([
      { type: "segment_end", segmentId: "segment-1" },
      { type: "turn_end", status: "completed" },
    ]);

    expect(metadata.stopReason).toBe("tool_use");
    expect(metadata.usage?.inputTokens).toBeGreaterThan(0);
    expect(metadata.usage?.outputTokens).toBeGreaterThan(0);
    const capsule = metadata.replayCapsule as OpenAIReplayCapsule;
    expect(capsule).toEqual({
      provider: "openai",
      version: 1,
      model: "gpt-5.6-terra",
      reasoningItems: [{ position: 0, item: output[0] }],
      itemRefs: [{ position: 1, type: "function_call", id: call.id, callId: call.call_id }],
    });
    expect(validateProviderReplayCapsule(capsule).ok).toBe(true);
    expect(metadata.replayEvidence.tier).toBe("structural");
  });

  it("two reasoning items then the answer: prose, positions, phase", () => {
    const { events, metadata } = run(twoReasoningThenAnswer as Fixture);
    const output = finalOutput(twoReasoningThenAnswer as Fixture);
    expect(prose(events)).toBe(messageText(output[2]));
    expect(metadata.stopReason).toBe("end_turn");
    const capsule = metadata.replayCapsule as OpenAIReplayCapsule;
    expect(capsule.reasoningItems.map((entry) => entry.position)).toEqual([0, 1]);
    expect(capsule.reasoningItems.map((entry) => entry.item)).toEqual([output[0], output[1]]);
    expect(capsule.itemRefs).toEqual([
      { position: 2, type: "message", id: output[2].id, phase: "final_answer" },
    ]);
  });

  it("a reply cut off by the cap stops for max_tokens", () => {
    const { events, metadata } = run(cutOffByCap as Fixture);
    const output = finalOutput(cutOffByCap as Fixture);
    expect(metadata.stopReason).toBe("max_tokens");
    expect(prose(events)).toBe(messageText(output[output.length - 1]));
  });

  it("a non-reasoning model's message: a capsule of item ids only, no phase", () => {
    const { events, metadata } = run(plainMessage as Fixture);
    const output = finalOutput(plainMessage as Fixture);
    expect(prose(events)).toBe(messageText(output[0]));
    expect(metadata.replayCapsule).toEqual({
      provider: "openai",
      version: 1,
      model: expect.stringContaining("gpt-4.1") as unknown as string,
      reasoningItems: [],
      itemRefs: [{ position: 0, type: "message", id: output[0].id }],
    });
  });

  // OpenAI's worked example (prompt-caching.md, lines 636 to 650): of 12,000 input tokens,
  // 4,000 are cached reads and 7,000 cache writes, so 1,000 are ordinary input. The plugin's
  // context total adds the three back up, so they must not overlap.
  it("splits cached reads and writes out of input_tokens", () => {
    const fixture = structuredClone(plainMessage as Fixture);
    const completed = fixture.find((event) => event.type === "response.completed") as {
      response: { usage: Record<string, unknown> };
    };
    completed.response.usage = {
      input_tokens: 12000,
      output_tokens: 50,
      input_tokens_details: {
        cached_tokens: 4000,
        cache_write_tokens: 7000,
        cache_write_tokens_details: { ttl_30m_tokens: 3000, ttl_12h_tokens: 4000 },
      },
    };
    expect(run(fixture).metadata.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 50,
      cacheReadInputTokens: 4000,
      cacheCreationInputTokens: 7000,
    });
  });

  it("ignores keepalive events", () => {
    const { events, metadata } = run(withKeepalive as Fixture);
    const output = finalOutput(withKeepalive as Fixture);
    expect(prose(events)).toBe(messageText(output[output.length - 1]));
    expect(metadata.replayEvidence.tier).toBe("structural");
  });

  it("raises the in-stream credit refusal as an ApiHttpError with its code (G7)", () => {
    const translator = new OpenAIResponsesStreamTranslator({ segmentId: "segment-1" });
    let thrown: unknown = null;
    for (const payload of outOfCredit as Fixture) {
      try {
        translator.translate(payload);
      } catch (error) {
        thrown = error;
        break;
      }
    }
    expect(thrown).toBeInstanceOf(ApiHttpError);
    expect(thrown).toMatchObject({
      status: 200,
      code: "credit_balance_exhausted",
      type: "insufficient_quota",
    });
    expect((thrown as Error).message).toContain("no credits remaining");
    expect(isRetryable(thrown)).toBe(false);
  });

  it("reads the documented flat error event, and response.failed on its own", () => {
    const flat = new OpenAIResponsesStreamTranslator({ segmentId: "segment-1" });
    expect(() =>
      flat.translate({ type: "error", code: "server_error", message: "Upstream fault", param: null }),
    ).toThrow(ApiHttpError);

    const failed = new OpenAIResponsesStreamTranslator({ segmentId: "segment-1" });
    let thrown: unknown = null;
    try {
      failed.translate({
        type: "response.failed",
        response: { id: "resp_x", error: { code: "rate_limit_exceeded", message: "Slow down" } },
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: "rate_limit_exceeded" });
  });

  it("marks a payload that is not an object as degraded capture", () => {
    const translator = new OpenAIResponsesStreamTranslator({ segmentId: "segment-1" });
    translator.translate("not json");
    for (const payload of plainMessage as Fixture) translator.translate(payload);
    translator.finishEvents();
    expect(translator.metadata().replayEvidence.capabilities.captureOrder).toBe("segment");
  });
});

describe("responsesStreamPacer", () => {
  // The transport hands a batch on only when this returns text, so every event that carries
  // output paces the stream; lifecycle events do not, which keeps a failure before any output
  // retryable (the attempt has not committed).
  it("paces on output events, not on lifecycle or keepalive events", () => {
    expect(responsesStreamPacer({ type: "response.output_text.delta", delta: "Hi" })).toBeTruthy();
    expect(
      responsesStreamPacer({ type: "response.function_call_arguments.delta", delta: "{" }),
    ).toBeTruthy();
    expect(responsesStreamPacer({ type: "response.output_item.added" })).toBeTruthy();
    expect(responsesStreamPacer({ type: "response.output_item.done" })).toBeTruthy();
    expect(responsesStreamPacer({ type: "response.created" })).toBeNull();
    expect(responsesStreamPacer({ type: "response.in_progress" })).toBeNull();
    expect(responsesStreamPacer({ type: "keepalive" })).toBeNull();
  });
});
