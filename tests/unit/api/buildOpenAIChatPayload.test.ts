import { describe, test, expect } from "vitest";
import {
  buildOpenAIChatPayload,
  chatReasoningEfforts,
} from "../../../src/api/buildOpenAIChatPayload";
import type { OpenAIRequestFacts } from "../../../src/providers/catalog";
import type { Message, SamplingParams } from "../../../src/shared/types";

/**
 * Every case cites the measurement it rests on: the M rows of
 * docs/work/plans/2026-12-09-chat-completions-payload-fix-plan.md, section 0, whose
 * records are docs/work/rfcs/references/openai-responses-api/probe-2026-12-09/ (run 4 is
 * Chat Completions, run 5 its effort sweep). The facts below are the catalog entries the
 * 2026-12-09 feed gives these models (M13).
 */
const FACTS = {
  /** gpt-4.1 / 4o families: sampling, no effort list. */
  "gpt-4.1": { sampling: true, reasoningEfforts: [] },
  /** gpt-5: no sampling, `minimal` at the bottom. */
  "gpt-5": { sampling: false, reasoningEfforts: ["minimal", "low", "medium", "high"] },
  /** gpt-5.1: no sampling per the feed, `none` accepted. */
  "gpt-5.1": { sampling: false, reasoningEfforts: ["none", "low", "medium", "high"] },
  /** gpt-5.6-sol: `none` to `max` on Responses. */
  "gpt-5.6-sol": {
    sampling: false,
    reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
  },
  /** gpt-6-astra: no `none`. */
  "gpt-6-astra": { sampling: false, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
} satisfies Record<string, OpenAIRequestFacts>;

const MESSAGES: Message[] = [
  { role: "system", content: "You are helpful." },
  { role: "user", content: "Name the lighthouse in Harbour Lights." },
];

const TOOLS = [{
  type: "function" as const,
  function: { name: "read_note", description: "Read a note.", parameters: {} },
}];

function params(overrides: Partial<SamplingParams> = {}): SamplingParams {
  return {
    temperature: 0.7,
    maxTokens: null,
    topP: null,
    topK: null,
    minP: null,
    repeatPenalty: null,
    reasoning: null,
    ...overrides,
  };
}

function body(
  facts: OpenAIRequestFacts | null,
  overrides: Partial<SamplingParams> = {},
  options: { stream?: boolean; tools?: typeof TOOLS; omitParallelToolCalls?: boolean } = {},
): Record<string, unknown> {
  return JSON.parse(
    buildOpenAIChatPayload("m", MESSAGES, params(overrides), facts, {
      stream: options.stream ?? true,
      tools: options.tools,
      omitParallelToolCalls: options.omitParallelToolCalls,
    }),
  ) as Record<string, unknown>;
}

describe("buildOpenAIChatPayload", () => {
  test("carries model, messages and stream", () => {
    const json = body(FACTS["gpt-4.1"]);
    expect(json.model).toBe("m");
    expect(json.messages).toEqual(MESSAGES);
    expect(json.stream).toBe(true);
  });

  describe("sampling follows the catalog flag (M1, P7)", () => {
    test("a model without sampling gets no temperature or top_p (M1: rejects 0.7)", () => {
      const json = body(FACTS["gpt-5"], { topP: 0.9 });
      expect(json).not.toHaveProperty("temperature");
      expect(json).not.toHaveProperty("top_p");
    });

    test("a sampling model gets the profile's temperature and top_p (M1: 4.1 accepts)", () => {
      const json = body(FACTS["gpt-4.1"], { topP: 0.9 });
      expect(json.temperature).toBe(0.7);
      expect(json.top_p).toBe(0.9);
    });

    test("a sampling model loses sampling once an effort is sent (M12)", () => {
      const both: OpenAIRequestFacts = { sampling: true, reasoningEfforts: ["none", "low"] };
      const low = body(both, { reasoning: "low" });
      expect(low.reasoning_effort).toBe("low");
      expect(low).not.toHaveProperty("temperature");
      const off = body(both, { reasoning: "off" });
      expect(off.reasoning_effort).toBe("none");
      expect(off.temperature).toBe(0.7);
    });
  });

  test("never sends a top-level reasoning field (M2)", () => {
    for (const facts of Object.values(FACTS)) {
      expect(body(facts, { reasoning: "high" })).not.toHaveProperty("reasoning");
    }
  });

  test("caps output with max_completion_tokens, never max_tokens (M3, P6)", () => {
    for (const facts of [...Object.values(FACTS), null]) {
      const json = body(facts, { maxTokens: 512 });
      expect(json.max_completion_tokens).toBe(512);
      expect(json).not.toHaveProperty("max_tokens");
    }
    expect(body(FACTS["gpt-5"])).not.toHaveProperty("max_completion_tokens");
  });

  test("never sends LM Studio's sampling extras", () => {
    const json = body(FACTS["gpt-4.1"], { topK: 40, minP: 0.05, repeatPenalty: 1.1 });
    expect(json).not.toHaveProperty("top_k");
    expect(json).not.toHaveProperty("min_p");
    expect(json).not.toHaveProperty("repeat_penalty");
  });

  describe("reasoning_effort only where the model accepts it (M4, P2)", () => {
    test("off is none where accepted (run 5 effort:none)", () => {
      expect(body(FACTS["gpt-5.1"], { reasoning: "off" }).reasoning_effort).toBe("none");
    });

    test("off sends nothing where none is not accepted (run 5: 6-astra rejects none)", () => {
      expect(body(FACTS["gpt-6-astra"], { reasoning: "off" })).not.toHaveProperty(
        "reasoning_effort",
      );
    });

    test("on is medium", () => {
      expect(body(FACTS["gpt-5.1"], { reasoning: "on" }).reasoning_effort).toBe("medium");
    });

    test("xhigh where listed, nothing where not", () => {
      expect(body(FACTS["gpt-5.6-sol"], { reasoning: "xhigh" }).reasoning_effort).toBe("xhigh");
      expect(body(FACTS["gpt-5.1"], { reasoning: "xhigh" })).not.toHaveProperty(
        "reasoning_effort",
      );
    });

    test("max is never sent on Chat Completions, even where the list has it (M4)", () => {
      expect(body(FACTS["gpt-5.6-sol"], { reasoning: "max" })).not.toHaveProperty(
        "reasoning_effort",
      );
    });

    test("a model with no effort list gets none (M4: 4.1 and 4o reject reasoning_effort)", () => {
      expect(body(FACTS["gpt-4.1"], { reasoning: "low" })).not.toHaveProperty(
        "reasoning_effort",
      );
    });
  });

  describe("background calls send the lowest accepted effort (Q3)", () => {
    test("none, minimal or the lowest listed value", () => {
      expect(body(FACTS["gpt-5.1"], { lowestEffort: true }).reasoning_effort).toBe("none");
      expect(body(FACTS["gpt-5"], { lowestEffort: true }).reasoning_effort).toBe("minimal");
      expect(body(FACTS["gpt-6-astra"], { lowestEffort: true }).reasoning_effort).toBe("low");
    });

    test("nothing for a model with no list, or no catalog entry", () => {
      expect(body(FACTS["gpt-4.1"], { lowestEffort: true })).not.toHaveProperty(
        "reasoning_effort",
      );
      expect(body(null, { lowestEffort: true })).not.toHaveProperty("reasoning_effort");
    });
  });

  describe("tools", () => {
    test("send parallel_tool_calls false with tools (M7, M8)", () => {
      const json = body(FACTS["gpt-5.1"], {}, { tools: TOOLS });
      expect(json.tools).toEqual(TOOLS);
      expect(json.parallel_tool_calls).toBe(false);
    });

    test("omit parallel_tool_calls for a model that rejected it this session (P11)", () => {
      const json = body(FACTS["gpt-5.1"], {}, { tools: TOOLS, omitParallelToolCalls: true });
      expect(json.tools).toEqual(TOOLS);
      expect(json).not.toHaveProperty("parallel_tool_calls");
    });

    test("no tools, no tool fields", () => {
      const json = body(FACTS["gpt-5.1"], {}, { tools: [] });
      expect(json).not.toHaveProperty("tools");
      expect(json).not.toHaveProperty("parallel_tool_calls");
    });
  });

  test("usage accounting on a stream only", () => {
    expect(body(FACTS["gpt-5.1"]).stream_options).toEqual({ include_usage: true });
    expect(body(FACTS["gpt-5.1"], {}, { stream: false })).not.toHaveProperty("stream_options");
  });

  test("a model the catalog does not describe gets the standard body (P4, M8)", () => {
    const json = body(null, { reasoning: "high", topP: 0.9, maxTokens: 256 }, { tools: TOOLS });
    expect(Object.keys(json).sort()).toEqual([
      "max_completion_tokens",
      "messages",
      "model",
      "parallel_tool_calls",
      "stream",
      "stream_options",
      "tools",
    ]);
    expect(json.parallel_tool_calls).toBe(false);
  });
});

describe("chatReasoningEfforts", () => {
  test("is the catalog list without max (M4)", () => {
    expect(chatReasoningEfforts(FACTS["gpt-5.6-sol"])).toEqual([
      "none", "low", "medium", "high", "xhigh",
    ]);
    expect(chatReasoningEfforts(FACTS["gpt-4.1"])).toEqual([]);
    expect(chatReasoningEfforts(null)).toEqual([]);
  });
});
