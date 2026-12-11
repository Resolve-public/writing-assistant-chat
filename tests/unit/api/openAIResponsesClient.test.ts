import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// The transport is replaced by a replay of recorded streams that behaves like the real
// `streamFetch`: each payload goes to `onEvent` first, then the delta extractor decides
// whether to yield. A translator that throws from `onEvent` fails the stream, as it would.
vi.mock("../../../src/api/streamingTransport", () => ({
  streamFetch: vi.fn(),
}));

import reasoningThenCall from "../../fixtures/openai-responses/reasoning-then-call.json";
import twoReasoningThenAnswer from "../../fixtures/openai-responses/two-reasoning-then-answer.json";
import outOfCredit from "../../fixtures/openai-responses/out-of-credit.json";
import {
  OpenAIResponsesClient,
  apiKeyResponsesProfile,
} from "../../../src/api/OpenAIResponsesClient";
import { OpenAIClient } from "../../../src/api/OpenAIClient";
import { streamFetch } from "../../../src/api/streamingTransport";
import { detachedAttemptContext } from "../../../src/api/assistantStreamRuntime";
import { ApiHttpError } from "../../../src/api/apiHttpError";
import { isRetryable } from "../../../src/api/retry";
import { createChatClient } from "../../../src/providers/registry";
import { runToolLoop } from "../../../src/chat/actions/toolLoop";
import type { AssistantStreamRun } from "../../../src/api/assistantStreamRun";
import type { ChatRequest } from "../../../src/shared/chatRequest";
import type { ProviderSettingsMap, SamplingParams } from "../../../src/shared/types";
import type { CredentialStore } from "../../../src/providers/credentials";

const mockStreamFetch = vi.mocked(streamFetch);
type Fixture = Array<Record<string, unknown>>;

function replay(fixture: Fixture): typeof streamFetch {
  return async function* (
    _url: string,
    _body: string,
    _signal?: AbortSignal,
    _headers?: Record<string, string>,
    extractDelta?: (json: unknown) => string | null,
    onEvent?: (json: unknown, raw: string) => void,
  ): AsyncGenerator<string> {
    for (const payload of fixture) {
      onEvent?.(payload, JSON.stringify(payload));
      const delta = extractDelta?.(payload);
      if (delta) yield delta;
    }
  } as typeof streamFetch;
}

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

const READ_NOTE = {
  name: "read_note",
  description: "Read a note.",
  parameters: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
};

function request(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    systemPrompt: "You are a writing assistant.",
    documentContext: null,
    ragContext: null,
    messages: [{ role: "user", content: "Read Harbour Lights" }],
    ...overrides,
  };
}

async function drain(run: AssistantStreamRun) {
  const facts = [];
  for await (const batch of run.events) facts.push(...batch.facts);
  return facts;
}

const sentBody = (call = 0) =>
  JSON.parse(mockStreamFetch.mock.calls[call][1] as string) as Record<string, unknown>;

const FACTS = { sampling: false, reasoningEfforts: ["none", "low", "medium", "high"] } as const;

describe("OpenAIResponsesClient.stream", () => {
  beforeEach(() => mockStreamFetch.mockReset());

  test("posts the Responses body to /responses with a per-call credential", async () => {
    mockStreamFetch.mockImplementation(replay(twoReasoningThenAnswer as Fixture));
    let key = "sk-first";
    const client = new OpenAIResponsesClient(
      apiKeyResponsesProfile(() => key, "https://api.openai.com/v1", () => ({
        ...FACTS,
        reasoningEfforts: [...FACTS.reasoningEfforts],
      })),
    );
    await drain(
      client.stream(
        request({ tools: [READ_NOTE] as never, promptCacheKey: "conversation-1" }),
        "gpt-6.1-terra",
        params({ reasoning: "high" }),
        detachedAttemptContext("a"),
      ),
    );
    key = "sk-second";
    await drain(
      client.stream(request(), "gpt-6.1-terra", params(), detachedAttemptContext("b")),
    );

    const [url, , , headers] = mockStreamFetch.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect((headers as Record<string, string>).Authorization).toBe("Bearer sk-first");
    expect(
      (mockStreamFetch.mock.calls[1][3] as Record<string, string>).Authorization,
    ).toBe("Bearer sk-second");
    expect(sentBody()).toMatchObject({
      model: "gpt-6.1-terra",
      store: false,
      stream: true,
      prompt_cache_key: "conversation-1",
      reasoning: { effort: "high" },
      parallel_tool_calls: false,
      input: [
        { role: "developer", content: "You are a writing assistant." },
        { role: "user", content: [{ type: "input_text", text: "Read Harbour Lights" }] },
      ],
    });
    expect((sentBody().tools as Array<{ type: string }>)[0].type).toBe("namespace");
  });

  test("streams a reasoning tool round: the call, usage and the OpenAI capsule", async () => {
    mockStreamFetch.mockImplementation(replay(reasoningThenCall as Fixture));
    const client = new OpenAIResponsesClient(apiKeyResponsesProfile(() => "key", "https://api.openai.com/v1"));
    const run = client.stream(request(), "gpt-5.6-terra", params(), detachedAttemptContext("a"));
    const facts = await drain(run);

    expect(facts.some((fact) => fact.type === "tool_call_start")).toBe(true);
    expect(await run.stopReason).toBe("tool_use");
    expect((await run.usage)?.outputTokens).toBeGreaterThan(0);
    expect(await run.replayCapsule).toMatchObject({
      provider: "openai",
      reasoningItems: [{ position: 0 }],
      itemRefs: [{ position: 1, type: "function_call" }],
    });
  });

  test("an in-stream credit refusal fails the run with the billing remedy, unretryable", async () => {
    mockStreamFetch.mockImplementation(replay(outOfCredit as Fixture));
    const client = new OpenAIResponsesClient(apiKeyResponsesProfile(() => "key", "https://api.openai.com/v1"));
    const thrown = await drain(
      client.stream(request(), "gpt-5.4", params(), detachedAttemptContext("a")),
    ).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(ApiHttpError);
    expect((thrown as Error).message).toContain("platform.openai.com/settings/organization/billing");
    expect(isRetryable(thrown)).toBe(false);
  });
});

describe("OpenAIResponsesClient.complete drains the stream (R10)", () => {
  beforeEach(() => mockStreamFetch.mockReset());

  test("returns the answer text, usage and stop reason", async () => {
    mockStreamFetch.mockImplementation(replay(twoReasoningThenAnswer as Fixture));
    const client = new OpenAIResponsesClient(apiKeyResponsesProfile(() => "key", "https://api.openai.com/v1"));
    const result = await client.complete(request(), "gpt-6.1-terra", params());
    const final = (twoReasoningThenAnswer as Fixture).find(
      (event) => event.type === "response.completed",
    ) as { response: { output: Array<{ content?: Array<{ text: string }> }> } };
    expect(result.text).toBe(final.response.output[2].content?.map((part) => part.text).join(""));
    expect(result.stopReason).toBe("end_turn");
    expect(result.usage?.outputTokens).toBeGreaterThan(0);
    expect(result.toolCalls ?? null).toBeNull();
  });

  test("returns a tool call with parsed arguments", async () => {
    mockStreamFetch.mockImplementation(replay(reasoningThenCall as Fixture));
    const client = new OpenAIResponsesClient(apiKeyResponsesProfile(() => "key", "https://api.openai.com/v1"));
    const result = await client.complete(request(), "gpt-5.6-terra", params());
    expect(result.stopReason).toBe("tool_use");
    expect(result.toolCalls).toEqual([
      {
        id: "call_fixture_1",
        name: "read_note",
        arguments: expect.objectContaining({ title: expect.any(String) }) as unknown,
      },
    ]);
  });

  test("rejects with the decorated error", async () => {
    mockStreamFetch.mockImplementation(replay(outOfCredit as Fixture));
    const client = new OpenAIResponsesClient(apiKeyResponsesProfile(() => "key", "https://api.openai.com/v1"));
    await expect(client.complete(request(), "gpt-5.4", params())).rejects.toThrow(
      "platform.openai.com/settings/organization/billing",
    );
  });
});

describe("createChatClient routes openai by base URL (Q1)", () => {
  const credentials = { resolve: () => "key" } as unknown as CredentialStore;
  const settingsWith = (baseUrl: string) =>
    ({ openai: { enabled: true, baseUrl } }) as unknown as ProviderSettingsMap;
  afterEach(() => vi.restoreAllMocks());

  test("the default OpenAI address speaks Responses", () => {
    for (const url of [
      "https://api.openai.com/v1",
      "https://api.openai.com/v1/",
      "HTTPS://API.OPENAI.COM/v1",
    ]) {
      expect(createChatClient("openai", settingsWith(url), credentials)).toBeInstanceOf(
        OpenAIResponsesClient,
      );
    }
  });

  test("any other address keeps Chat Completions", () => {
    for (const url of ["https://gateway.example.com/v1", "http://localhost:8080/v1"]) {
      const client = createChatClient("openai", settingsWith(url), credentials);
      expect(client).toBeInstanceOf(OpenAIClient);
      expect(client).not.toBeInstanceOf(OpenAIResponsesClient);
    }
  });
});

// Plan Stage 3 item 5: through the real tool loop, the second round's request carries the first
// round's output exactly as OpenAI returned it (reasoning verbatim, item ids), then the tool's
// result. This is the path that keeps a reasoning model's reasoning across a tool loop.
describe("OpenAIResponsesClient in the tool loop", () => {
  beforeEach(() => mockStreamFetch.mockReset());

  test("round two replays round one's reasoning and call ids, then the result", async () => {
    mockStreamFetch
      .mockImplementationOnce(replay(reasoningThenCall as Fixture))
      .mockImplementationOnce(replay(twoReasoningThenAnswer as Fixture));
    const client = new OpenAIResponsesClient(
      apiKeyResponsesProfile(() => "key", "https://api.openai.com/v1"),
    );

    await runToolLoop(
      client,
      request({ tools: [READ_NOTE] as never }),
      "gpt-5.6-terra",
      "openai",
      params(),
      new AbortController().signal,
      { onDelta: vi.fn(), onNewRound: vi.fn(), onStepRecorded: vi.fn() },
      5,
      true,
    );

    expect(mockStreamFetch).toHaveBeenCalledTimes(2);
    const round1Output = (reasoningThenCall as Fixture).find(
      (event) => event.type === "response.completed",
    ) as { response: { output: Array<Record<string, unknown>> } };
    const [reasoning, call] = round1Output.response.output;
    const input = sentBody(1).input as Array<Record<string, unknown>>;
    const at = input.findIndex((item) => item.type === "reasoning");
    expect(input[at]).toEqual(reasoning);
    expect(input[at + 1]).toEqual({
      type: "function_call",
      id: call.id,
      status: "completed",
      call_id: call.call_id,
      name: call.name,
      namespace: call.namespace,
      arguments: call.arguments,
    });
    expect(input[at + 2]).toMatchObject({ type: "function_call_output", call_id: call.call_id });
  });
});

