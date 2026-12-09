import { describe, expect, it } from "vitest";
import { buildResponsesInput } from "../../../src/api/buildResponsesInput";
import { buildResponsesPayload } from "../../../src/api/buildResponsesPayload";
import {
  RESPONSES_TOOL_NAMESPACE,
  formatResponsesTools,
} from "../../../src/tools/formatters/responses";
import type { OpenAIRequestFacts } from "../../../src/providers/catalog";
import type { ChatRequest, ChatTurn } from "../../../src/shared/chatRequest";
import type { OpenAIReplayCapsule, SamplingParams } from "../../../src/shared/types";
import type { CanonicalToolDefinition } from "../../../src/tools/types";

/**
 * The Responses request (docs/work/plans/2026-12-09-openai-responses-client-plan.md, R2 to
 * R5). Item shapes follow what the 2026-12-09 capture run recorded OpenAI returning
 * (run-6-responses-capture.json beside the probe records); values are invented.
 */

const READ_NOTE: CanonicalToolDefinition = {
  name: "read_note",
  description: "Read a note.",
  parameters: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
} as CanonicalToolDefinition;
const LIST_NOTES: CanonicalToolDefinition = {
  name: "list_notes",
  description: "List notes.",
  parameters: { type: "object", properties: {}, required: [] },
} as CanonicalToolDefinition;

function request(messages: ChatTurn[], overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    systemPrompt: "You are a writing assistant.",
    documentContext: null,
    ragContext: null,
    messages,
    ...overrides,
  };
}

const REASONING = {
  type: "reasoning" as const,
  id: "rs_fixture",
  encrypted_content: "gAAAA-fixture",
  summary: [],
  content: [],
};

/** A turn whose response was: reasoning, prose before the call, the call. */
function capturedToolTurn(capsule?: OpenAIReplayCapsule): ChatTurn {
  return {
    role: "assistant",
    content: null,
    assistantContent: [
      { type: "prose", text: "Reading the note." },
      {
        type: "tool_call",
        toolCallId: "call_fixture",
        toolName: "read_note",
        toolArguments: '{"title":"Harbour Lights"}',
        toolArgs: { title: "Harbour Lights" },
      },
    ],
    ...(capsule ? { providerReplayCapsule: capsule } : {}),
  };
}

const CAPSULE: OpenAIReplayCapsule = {
  provider: "openai",
  version: 1,
  model: "gpt-6.1-terra",
  reasoningItems: [{ position: 0, item: REASONING }],
  itemRefs: [
    { position: 1, type: "message", id: "msg_fixture", phase: "commentary" },
    { position: 2, type: "function_call", id: "fc_fixture", callId: "call_fixture" },
  ],
};

const TOOL_RESULT: ChatTurn = {
  role: "tool",
  content: "Harbour Lights: a keeper waits.",
  toolCallId: "call_fixture",
};

describe("formatResponsesTools (R3)", () => {
  it("wraps the superset in one namespace, order kept, functions flat", () => {
    const [namespace] = formatResponsesTools([READ_NOTE, LIST_NOTES]);
    expect(namespace).toMatchObject({ type: "namespace", name: RESPONSES_TOOL_NAMESPACE });
    expect((namespace as { tools: unknown[] }).tools).toEqual([
      {
        type: "function",
        name: "read_note",
        description: "Read a note.",
        parameters: READ_NOTE.parameters,
      },
      {
        type: "function",
        name: "list_notes",
        description: "List notes.",
        parameters: LIST_NOTES.parameters,
      },
    ]);
  });

  it("is byte-identical across calls (prompt cache)", () => {
    expect(JSON.stringify(formatResponsesTools([READ_NOTE, LIST_NOTES]))).toBe(
      JSON.stringify(formatResponsesTools([READ_NOTE, LIST_NOTES])),
    );
  });

  it("formats nothing for no tools", () => {
    expect(formatResponsesTools([])).toEqual([]);
  });
});

describe("buildResponsesInput (R4, R5)", () => {
  it("opens with the system prompt as a developer message (decision 21)", () => {
    const input = buildResponsesInput(request([{ role: "user", content: "Hello" }]));
    expect(input[0]).toEqual({ role: "developer", content: "You are a writing assistant." });
    expect(input[1]).toEqual({ role: "user", content: [{ type: "input_text", text: "Hello" }] });
  });

  it("restores a captured turn exactly as returned: reasoning, ids, phase, order", () => {
    const input = buildResponsesInput(
      request([{ role: "user", content: "Read it" }, capturedToolTurn(CAPSULE), TOOL_RESULT]),
    );
    expect(input.slice(2)).toEqual([
      REASONING,
      {
        type: "message",
        id: "msg_fixture",
        role: "assistant",
        status: "completed",
        content: [
          { type: "output_text", text: "Reading the note.", annotations: [], logprobs: [] },
        ],
        phase: "commentary",
      },
      {
        type: "function_call",
        id: "fc_fixture",
        status: "completed",
        call_id: "call_fixture",
        name: "read_note",
        namespace: RESPONSES_TOOL_NAMESPACE,
        arguments: '{"title":"Harbour Lights"}',
      },
      { type: "function_call_output", call_id: "call_fixture", output: "Harbour Lights: a keeper waits." },
    ]);
  });

  it("rebuilds a turn with no capsule plainly: no reasoning, no ids", () => {
    const input = buildResponsesInput(
      request([{ role: "user", content: "Read it" }, capturedToolTurn(), TOOL_RESULT]),
    );
    expect(input.slice(2)).toEqual([
      { role: "assistant", content: "Reading the note." },
      {
        type: "function_call",
        call_id: "call_fixture",
        name: "read_note",
        namespace: RESPONSES_TOOL_NAMESPACE,
        arguments: '{"title":"Harbour Lights"}',
      },
      { type: "function_call_output", call_id: "call_fixture", output: "Harbour Lights: a keeper waits." },
    ]);
  });

  it("falls back to the plain rebuild when the capsule does not match the turn", () => {
    const mismatched: OpenAIReplayCapsule = {
      ...CAPSULE,
      itemRefs: [
        { position: 1, type: "message", id: "msg_fixture", phase: "commentary" },
        { position: 2, type: "function_call", id: "fc_fixture", callId: "call_other" },
      ],
    };
    const plain = buildResponsesInput(request([capturedToolTurn(), TOOL_RESULT]));
    const input = buildResponsesInput(request([capturedToolTurn(mismatched), TOOL_RESULT]));
    expect(input).toEqual(plain);
  });

  it("ignores another provider's capsule", () => {
    const anthropic: ChatTurn = {
      ...capturedToolTurn(),
      providerReplayCapsule: {
        provider: "anthropic",
        version: 1,
        thinkingBlocks: [{ type: "thinking", thinking: "plan", signature: "sig" }],
      },
    };
    expect(buildResponsesInput(request([anthropic, TOOL_RESULT]))).toEqual(
      buildResponsesInput(request([capturedToolTurn(), TOOL_RESULT])),
    );
  });

  it("restores a final answer message, and each capsule only on its own turn", () => {
    const answer: ChatTurn = {
      role: "assistant",
      content: "A ship that never arrives.",
      assistantContent: [{ type: "prose", text: "A ship that never arrives." }],
      providerReplayCapsule: {
        provider: "openai",
        version: 1,
        model: "gpt-6.1-terra",
        reasoningItems: [{ position: 0, item: { ...REASONING, id: "rs_second" } }],
        itemRefs: [{ position: 1, type: "message", id: "msg_answer", phase: "final_answer" }],
      },
    };
    const input = buildResponsesInput(
      request([
        { role: "user", content: "Read it" },
        capturedToolTurn(CAPSULE),
        TOOL_RESULT,
        answer,
        { role: "user", content: "Title?" },
      ]),
    );
    const reasoningIds = input.filter((item) => item.type === "reasoning").map((item) => item.id);
    expect(reasoningIds).toEqual(["rs_fixture", "rs_second"]);
    expect(input.at(-2)).toMatchObject({
      type: "message",
      id: "msg_answer",
      phase: "final_answer",
      content: [{ type: "output_text", text: "A ship that never arrives." }],
    });
    expect(input.at(-1)).toEqual({ role: "user", content: [{ type: "input_text", text: "Title?" }] });
  });

  it("rebuilds the in-loop shape (toolCalls, unparsed arguments) plainly with the call's JSON", () => {
    const legacy: ChatTurn = {
      role: "assistant",
      content: "Reading.",
      toolCalls: [{ id: "call_fixture", name: "read_note", arguments: { title: "Harbour Lights" } }],
      providerReplayCapsule: CAPSULE,
    };
    const input = buildResponsesInput(request([legacy, TOOL_RESULT]));
    expect(input.slice(1, 4)).toEqual([
      REASONING,
      {
        type: "message",
        id: "msg_fixture",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Reading.", annotations: [], logprobs: [] }],
        phase: "commentary",
      },
      {
        type: "function_call",
        id: "fc_fixture",
        status: "completed",
        call_id: "call_fixture",
        name: "read_note",
        namespace: RESPONSES_TOOL_NAMESPACE,
        arguments: '{"title":"Harbour Lights"}',
      },
    ]);
  });

  it("sends user images and note text as input parts", () => {
    const input = buildResponsesInput(
      request([
        {
          role: "user",
          content: "Look",
          attachments: [{ type: "image", mimeType: "image/png", data: "AAAA", fileName: "a.png" }],
        } as ChatTurn,
      ]),
    );
    expect(input[1]).toEqual({
      role: "user",
      content: [
        { type: "input_text", text: "Look" },
        { type: "input_image", image_url: "data:image/png;base64,AAAA" },
      ],
    });
  });

  it("puts the live context tail on the last user message", () => {
    const input = buildResponsesInput(
      request([{ role: "user", content: "Help" }], {
        ragContext: [{ path: "Notes/Harbour.md", content: "A keeper.", score: 0.9 }] as never,
      }),
    );
    // Appended into the same text, by the shared builder, as on Chat Completions.
    const parts = (input[1] as { content: Array<{ type: string; text: string }> }).content;
    expect(parts).toHaveLength(1);
    expect(parts[0].type).toBe("input_text");
    expect(parts[0].text.startsWith("Help")).toBe(true);
    expect(parts[0].text).toContain("A keeper.");
  });
});

/** Catalog facts as the 2026-12-09 feed gives them (payload fix plan, M13). */
const FACTS = {
  "gpt-4.1": { sampling: true, reasoningEfforts: [] },
  "gpt-5": { sampling: false, reasoningEfforts: ["minimal", "low", "medium", "high"] },
  "gpt-5.6-sol": {
    sampling: false,
    reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
  },
  "gpt-6-astra": { sampling: false, reasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
} satisfies Record<string, OpenAIRequestFacts>;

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

const INPUT = [{ role: "user", content: "Hi" }];

function body(
  facts: OpenAIRequestFacts | null,
  overrides: Partial<SamplingParams> = {},
  options: Parameters<typeof buildResponsesPayload>[4] = {},
): Record<string, unknown> {
  return JSON.parse(
    buildResponsesPayload("m", INPUT, params(overrides), facts, options),
  ) as Record<string, unknown>;
}

describe("buildResponsesPayload (R2)", () => {
  it("is stateless and streaming, with the input as given (G1)", () => {
    const json = body(FACTS["gpt-5"]);
    expect(json).toMatchObject({ model: "m", store: false, stream: true, input: INPUT });
  });

  it("sets prompt_cache_key when given (G10)", () => {
    expect(body(null, {}, { promptCacheKey: "conv-1" }).prompt_cache_key).toBe("conv-1");
    expect(body(null)).not.toHaveProperty("prompt_cache_key");
  });

  it("sends reasoning.effort only with a listed value; max is sent on Responses (G3)", () => {
    expect(body(FACTS["gpt-5.6-sol"], { reasoning: "max" }).reasoning).toEqual({ effort: "max" });
    expect(body(FACTS["gpt-5.6-sol"], { reasoning: "off" }).reasoning).toEqual({ effort: "none" });
    expect(body(FACTS["gpt-5.6-sol"], { reasoning: "on" }).reasoning).toEqual({ effort: "medium" });
    expect(body(FACTS["gpt-6-astra"], { reasoning: "off" })).not.toHaveProperty("reasoning");
    expect(body(FACTS["gpt-5"], { reasoning: "xhigh" })).not.toHaveProperty("reasoning");
    expect(body(FACTS["gpt-4.1"], { reasoning: "low" })).not.toHaveProperty("reasoning");
  });

  it("background calls take the lowest listed effort", () => {
    expect(body(FACTS["gpt-5"], { lowestEffort: true }).reasoning).toEqual({ effort: "minimal" });
    expect(body(FACTS["gpt-6-astra"], { lowestEffort: true }).reasoning).toEqual({ effort: "low" });
    expect(body(FACTS["gpt-4.1"], { lowestEffort: true })).not.toHaveProperty("reasoning");
  });

  it("samples only where the catalog says so, and never beside an effort (G2, S4)", () => {
    expect(body(FACTS["gpt-4.1"], { topP: 0.9 })).toMatchObject({ temperature: 0.7, top_p: 0.9 });
    expect(body(FACTS["gpt-5"])).not.toHaveProperty("temperature");
    const both: OpenAIRequestFacts = { sampling: true, reasoningEfforts: ["none", "low"] };
    expect(body(both, { reasoning: "low" })).not.toHaveProperty("temperature");
    expect(body(both, { reasoning: "off" }).temperature).toBe(0.7);
  });

  it("caps output with max_output_tokens (G1, G6)", () => {
    expect(body(FACTS["gpt-5"], { maxTokens: 512 }).max_output_tokens).toBe(512);
    expect(body(FACTS["gpt-5"])).not.toHaveProperty("max_output_tokens");
  });

  it("sends the namespaced tools with parallel_tool_calls false, nothing without tools", () => {
    const tools = formatResponsesTools([READ_NOTE]);
    const json = body(FACTS["gpt-5"], {}, { tools });
    expect(json.tools).toEqual(tools);
    expect(json.parallel_tool_calls).toBe(false);
    expect(body(FACTS["gpt-5"], {}, { tools: [] })).not.toHaveProperty("tools");
    expect(body(FACTS["gpt-5"])).not.toHaveProperty("parallel_tool_calls");
  });

  it("gives a model the catalog does not describe the standard body (G1)", () => {
    const json = body(null, { reasoning: "high", topP: 0.9, maxTokens: 256 }, {
      tools: formatResponsesTools([READ_NOTE]),
    });
    expect(Object.keys(json).sort()).toEqual([
      "input",
      "max_output_tokens",
      "model",
      "parallel_tool_calls",
      "store",
      "stream",
      "tools",
    ]);
  });
});
