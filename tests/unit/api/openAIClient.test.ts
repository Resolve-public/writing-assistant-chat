import { describe, test, expect, vi, beforeEach } from "vitest";

// Mock the streaming transport so we can drive onEvent/deltas deterministically
// without a real network call. OpenAIClient only pulls `streamFetch` from here.
vi.mock("../../../src/api/streamingTransport", () => ({
  streamFetch: vi.fn(),
}));

import { OpenAIClient } from "../../../src/api/OpenAIClient";
import { streamFetch } from "../../../src/api/streamingTransport";
import type { ChatRequest } from "../../../src/shared/chatRequest";
import type { SamplingParams } from "../../../src/shared/types";
import type { AssistantStreamEvent } from "../../../src/api/usageTypes";
import type { AssistantStreamRun } from "../../../src/api/assistantStreamRun";
import { detachedAttemptContext } from "../../../src/api/assistantStreamRuntime";
import { apiHttpErrorFromBody } from "../../../src/api/apiHttpError";

const mockStreamFetch = vi.mocked(streamFetch);

/** A single simulated SSE event, optionally carrying a text delta. */
interface FakeChunk {
  event?: unknown;
  delta?: string;
}

/**
 * Build a `streamFetch` stand-in that replays the given chunks: each chunk
 * fires `onEvent` (as the transport does for every parsed SSE payload) and
 * optionally yields a text delta (as the real extractor would).
 */
function streamImpl(chunks: FakeChunk[]): typeof streamFetch {
  return async function* (
    _url: string,
    _body: string,
    _signal?: AbortSignal,
    _headers?: Record<string, string>,
    _extractDelta?: unknown,
    onEvent?: (json: unknown, raw: string) => void,
  ): AsyncGenerator<string> {
    for (const chunk of chunks) {
      if (chunk.event !== undefined) {
        // The raw payload rides along as the real transport passes it: it is
        // what a capture frame key is derived from.
        onEvent?.(chunk.event, JSON.stringify(chunk.event));
      }
      if (chunk.delta !== undefined) yield chunk.delta;
    }
  } as typeof streamFetch;
}

function makeRequest(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    systemPrompt: "",
    documentContext: null,
    ragContext: null,
    messages: [{ role: "user", content: "hi" }],
    ...overrides,
  };
}

function makeParams(): SamplingParams {
  return {
    temperature: 0.7,
    maxTokens: null,
    topP: null,
    topK: null,
    minP: null,
    repeatPenalty: null,
    reasoning: null,
  };
}

/** Drain ordered events so terminal stream metadata resolves. */
/** Flattens the run's capture batches back to facts, in arrival order. */
async function drain(result: AssistantStreamRun): Promise<AssistantStreamEvent[]> {
  const events: AssistantStreamEvent[] = [];
  for await (const batch of result.events) events.push(...batch.facts);
  return events;
}

function proseOf(events: AssistantStreamEvent[]): string {
  return events
    .filter((event) => event.type === "prose_delta")
    .map((event) => event.type === "prose_delta" ? event.delta : "")
    .join("");
}

function toolCallsOf(events: AssistantStreamEvent[]) {
  const declarations = new Map<
    string,
    { id?: string; name: string; arguments: string }
  >();
  for (const event of events) {
    if (event.type === "tool_call_start") {
      declarations.set(event.declarationKey, {
        name: event.toolName ?? "",
        arguments: "",
      });
    } else if (event.type === "tool_call_delta") {
      const declaration = declarations.get(event.declarationKey);
      if (!declaration) continue;
      declaration.name += event.nameDelta ?? "";
      declaration.arguments += event.argumentsDelta ?? "";
    } else if (event.type === "tool_call_identity") {
      const declaration = declarations.get(event.declarationKey);
      if (declaration) declaration.id = event.toolCallId;
    }
  }
  return [...declarations.values()].map((declaration) => {
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(declaration.arguments) as Record<string, unknown>;
    } catch {
      args = {};
    }
    return {
      id: declaration.id,
      name: declaration.name,
      arguments: args,
    };
  });
}

describe("OpenAIClient.stream usage accounting", () => {
  beforeEach(() => {
    mockStreamFetch.mockReset();
  });

  test("requests usage accounting via stream_options.include_usage", async () => {
    mockStreamFetch.mockImplementation(streamImpl([]));
    const client = new OpenAIClient(() => "key", "https://api.openai.com/v1");

    const result = client.stream(makeRequest(), "gpt-4o", makeParams(), detachedAttemptContext("t"));
    await drain(result);

    const body = JSON.parse(mockStreamFetch.mock.calls[0][1] as string);
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  test("resolves usage from the terminal include_usage chunk", async () => {
    mockStreamFetch.mockImplementation(streamImpl([
      { event: { choices: [{ index: 0, delta: { content: "Hi" } }] }, delta: "Hi" },
      { event: { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] } },
      // Terminal accounting chunk: empty choices, populated usage.
      { event: { choices: [], usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } } },
    ]));
    const client = new OpenAIClient(() => "key", "https://api.openai.com/v1");

    const result = client.stream(makeRequest(), "gpt-4o", makeParams(), detachedAttemptContext("t"));
    const events = await drain(result);

    expect(proseOf(events)).toBe("Hi");
    expect(await result.usage).toEqual({ inputTokens: 12, outputTokens: 5 });
    expect(await result.stopReason).toBe("end_turn");
  });

  test("resolves usage null when the endpoint emits no usage chunk", async () => {
    // LM Studio (and any endpoint that ignores stream_options) sends no terminal
    // usage chunk; usage must stay null rather than fabricate zeros.
    mockStreamFetch.mockImplementation(streamImpl([
      { event: { choices: [{ index: 0, delta: { content: "Hi" } }] }, delta: "Hi" },
      { event: { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] } },
    ]));
    const client = new OpenAIClient(() => "key", "https://api.openai.com/v1");

    const result = client.stream(makeRequest(), "gpt-4o", makeParams(), detachedAttemptContext("t"));
    await drain(result);

    expect(await result.usage).toBeNull();
  });

  test("resolves tool calls and usage together on a tool-call stream", async () => {
    mockStreamFetch.mockImplementation(streamImpl([
      { event: { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "edit", arguments: "" } }] } }] } },
      { event: { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"a\":1}" } }] } }] } },
      { event: { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] } },
      { event: { choices: [], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } } },
    ]));
    const client = new OpenAIClient(() => "key", "https://api.openai.com/v1");
    const request = makeRequest({
      tools: [{
        name: "edit",
        description: "Edit the document.",
        parameters: { type: "object", properties: {}, required: [] },
      }],
    });

    const result = client.stream(request, "gpt-4o", makeParams(), detachedAttemptContext("t"));
    const events = await drain(result);

    expect(toolCallsOf(events)).toEqual([
      { id: "call_1", name: "edit", arguments: { a: 1 } },
    ]);
    expect(await result.usage).toEqual({ inputTokens: 20, outputTokens: 8 });
    expect(await result.stopReason).toBe("tool_use");
  });

  test("surfaces a malformed tool call with empty args instead of dropping it", async () => {
    // A model that streams broken JSON for its arguments must still produce a
    // tool call: surfaced with {} so the loop returns a self-correcting validation
    // error on the timeline step. Dropping it would silently vanish from the turn.
    mockStreamFetch.mockImplementation(streamImpl([
      { event: { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "edit", arguments: "{\"a\":" } }] } }] } },
      { event: { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] } },
    ]));
    const client = new OpenAIClient(() => "key", "https://api.openai.com/v1");
    const request = makeRequest({
      tools: [{
        name: "edit",
        description: "Edit the document.",
        parameters: { type: "object", properties: {}, required: [] },
      }],
    });

    const result = client.stream(request, "gpt-4o", makeParams(), detachedAttemptContext("t"));
    const events = await drain(result);

    expect(toolCallsOf(events)).toEqual([
      { id: "call_1", name: "edit", arguments: {} },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Payload fix plan (docs/work/plans/2026-12-09-chat-completions-payload-fix-plan.md)
// ---------------------------------------------------------------------------

/** o3's refusal of `parallel_tool_calls`, as run 4 `fixed:tools` recorded it (M7). */
const O3_PARALLEL_REJECTION = JSON.stringify({
  error: {
    message: "Unsupported parameter: 'parallel_tool_calls' is not supported with this model.",
    type: "invalid_request_error",
    param: "parallel_tool_calls",
    code: "unsupported_parameter",
  },
});

const READ_NOTE_TOOL = {
  name: "read_note",
  description: "Read a note.",
  parameters: { type: "object", properties: {} },
};

function toolRequest(): ChatRequest {
  return makeRequest({ tools: [READ_NOTE_TOOL] } as Partial<ChatRequest>);
}

/** A `streamFetch` stand-in that fails before any data, the way an HTTP error does. */
function failingStream(error: Error): typeof streamFetch {
  // eslint-disable-next-line require-yield
  return async function* (): AsyncGenerator<string> {
    throw error;
  } as typeof streamFetch;
}

const sentBodies = () =>
  mockStreamFetch.mock.calls.map((call) => JSON.parse(call[1] as string) as Record<string, unknown>);

describe("OpenAIClient request body follows the catalog", () => {
  beforeEach(() => mockStreamFetch.mockReset());

  test("reads the shipped catalog by default (M1: gpt-5 rejects temperature, gpt-4.1 takes it)", async () => {
    mockStreamFetch.mockImplementation(streamImpl([]));
    const client = new OpenAIClient(() => "key", "https://api.openai.com/v1");
    await drain(client.stream(makeRequest(), "gpt-5", makeParams(), detachedAttemptContext("t")));
    await drain(client.stream(makeRequest(), "gpt-4.1", makeParams(), detachedAttemptContext("t")));
    const [gpt5, gpt41] = sentBodies();
    expect(gpt5).not.toHaveProperty("temperature");
    expect(gpt41.temperature).toBe(0.7);
  });
});

describe("OpenAIClient parallel_tool_calls resend (P11)", () => {
  beforeEach(() => mockStreamFetch.mockReset());

  const noFacts = () => ({ sampling: false, reasoningEfforts: [] });

  test("stream: resends once without the field, then omits it for that model", async () => {
    mockStreamFetch
      .mockImplementationOnce(failingStream(apiHttpErrorFromBody(400, O3_PARALLEL_REJECTION)))
      .mockImplementation(streamImpl([]));
    const client = new OpenAIClient(() => "key", "https://api.openai.com/v1", noFacts);

    await drain(client.stream(toolRequest(), "o3", makeParams(), detachedAttemptContext("t")));
    await drain(client.stream(toolRequest(), "o3", makeParams(), detachedAttemptContext("t")));
    await drain(client.stream(toolRequest(), "gpt-5.1", makeParams(), detachedAttemptContext("t")));

    const bodies = sentBodies();
    expect(bodies).toHaveLength(4);
    expect(bodies[0].parallel_tool_calls).toBe(false);
    expect(bodies[1]).not.toHaveProperty("parallel_tool_calls");
    expect(bodies[2]).not.toHaveProperty("parallel_tool_calls");
    expect(bodies[3].parallel_tool_calls).toBe(false);
  });

  test("stream: any other 400 is not resent", async () => {
    const other = JSON.stringify({
      error: { message: "no", param: "temperature", code: "unsupported_value" },
    });
    mockStreamFetch.mockImplementation(failingStream(apiHttpErrorFromBody(400, other)));
    const client = new OpenAIClient(() => "key", "https://api.openai.com/v1", noFacts);
    await expect(
      drain(client.stream(toolRequest(), "o3", makeParams(), detachedAttemptContext("t"))),
    ).rejects.toThrow("HTTP 400");
    expect(mockStreamFetch).toHaveBeenCalledTimes(1);
  });

  test("complete: resends once without the field", async () => {
    const ok = JSON.stringify({ choices: [{ message: { content: "Harbour" }, finish_reason: "stop" }] });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(O3_PARALLEL_REJECTION, { status: 400 }))
      .mockResolvedValueOnce(new Response(ok, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = new OpenAIClient(() => "key", "https://api.openai.com/v1", noFacts);
      const result = await client.complete(toolRequest(), "o3", makeParams());
      expect(result.text).toBe("Harbour");
      const bodies = fetchMock.mock.calls.map(
        (call) => JSON.parse((call[1] as RequestInit).body as string) as Record<string, unknown>,
      );
      expect(bodies).toHaveLength(2);
      expect(bodies[0].parallel_tool_calls).toBe(false);
      expect(bodies[1]).not.toHaveProperty("parallel_tool_calls");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("OpenAIClient decorates errors at both call sites (P8)", () => {
  beforeEach(() => mockStreamFetch.mockReset());

  const NOT_ON_CHAT = JSON.stringify({
    error: {
      type: "invalid_request_error",
      code: null,
      param: "model",
      message:
        "This model is not supported in the v1/chat/completions endpoint. Use the v1/responses " +
        "endpoint instead.",
    },
  });

  test("stream", async () => {
    mockStreamFetch.mockImplementation(failingStream(apiHttpErrorFromBody(404, NOT_ON_CHAT)));
    const client = new OpenAIClient(() => "key", "https://api.openai.com/v1");
    await expect(
      drain(client.stream(makeRequest(), "gpt-5.3-codex", makeParams(), detachedAttemptContext("t"))),
    ).rejects.toThrow("Pick another model");
  });

  test("complete", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(NOT_ON_CHAT, { status: 404 })));
    try {
      const client = new OpenAIClient(() => "key", "https://api.openai.com/v1");
      await expect(client.complete(makeRequest(), "gpt-5.3-codex", makeParams())).rejects.toThrow(
        "Pick another model",
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
