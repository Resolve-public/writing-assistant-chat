import { beforeEach, describe, expect, test, vi } from "vitest";

// The transport replays recorded Responses streams, as in openAIResponsesClient.test.ts. The
// plan profile sends through Node (`streamNode`): its admitted replies carry no CORS header.
vi.mock("../../../src/api/streamingTransport", () => ({
  streamFetch: vi.fn(),
  streamNode: vi.fn(),
}));
vi.mock("../../../src/api/httpTransport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/api/httpTransport")>()),
  requestJson: vi.fn(),
}));

import reasoningThenCall from "../../fixtures/openai-responses/reasoning-then-call.json";
import twoReasoningThenAnswer from "../../fixtures/openai-responses/two-reasoning-then-answer.json";
import {
  OpenAIResponsesClient,
  chatGptPlanResponsesProfile,
} from "../../../src/api/OpenAIResponsesClient";
import { streamFetch, streamNode } from "../../../src/api/streamingTransport";
import { requestJson } from "../../../src/api/httpTransport";
import { detachedAttemptContext } from "../../../src/api/assistantStreamRuntime";
import { apiHttpErrorFromBody } from "../../../src/api/apiHttpError";
import { isRetryable } from "../../../src/api/retry";
import { createChatClient } from "../../../src/providers/registry";
import { runToolLoop } from "../../../src/chat/actions/toolLoop";
import { SecretStorageCredentialStore } from "../../../src/providers/credentials";
import type { ChatGptSession } from "../../../src/providers/credentials";
import type { AssistantStreamRun } from "../../../src/api/assistantStreamRun";
import type { ChatRequest } from "../../../src/shared/chatRequest";
import type { ProviderSettingsMap, SamplingParams } from "../../../src/shared/types";

const mockTransport = vi.mocked(streamNode);
const rendererFetch = vi.mocked(streamFetch);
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

function refuse(status: number, body: unknown): typeof streamFetch {
  // eslint-disable-next-line require-yield
  return async function* (): AsyncGenerator<string> {
    throw apiHttpErrorFromBody(status, JSON.stringify(body));
  } as typeof streamFetch;
}

/** A session as the client sees it, counting what the client asks of it. */
function session(overrides: Partial<ChatGptSession> = {}) {
  const calls = { bearer: 0, removed: 0 };
  let issued = 0;
  const value: ChatGptSession = {
    credentialState: () => "ok",
    bearer: async () => {
      calls.bearer += 1;
      issued += 1;
      return `plan-access-${issued}`;
    },
    requestFacts: () => ({ sampling: false, reasoningEfforts: ["low", "medium", "high", "max"] }),
    markAccessRemoved: async () => {
      calls.removed += 1;
    },
    ...overrides,
  };
  return { value, calls };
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
  JSON.parse(mockTransport.mock.calls[call][1] as string) as Record<string, unknown>;
const sentHeaders = (call = 0) => mockTransport.mock.calls[call][3] as Record<string, string>;

describe("the ChatGPT plan profile (C9)", () => {
  beforeEach(() => mockTransport.mockReset());

  test("authorizes with the account's bearer and sends no sampling or output cap", async () => {
    mockTransport.mockImplementation(replay(twoReasoningThenAnswer as Fixture));
    const { value } = session();
    const client = new OpenAIResponsesClient(chatGptPlanResponsesProfile(value));
    await drain(
      client.stream(
        request({ promptCacheKey: "conversation-1" }),
        "gpt-6.1-terra",
        params({ maxTokens: 512, topP: 0.9, reasoning: "max" }),
        detachedAttemptContext("a"),
      ),
    );

    expect(mockTransport.mock.calls[0][0]).toBe("https://api.openai.com/v1/responses");
    expect(rendererFetch).not.toHaveBeenCalled();
    expect(sentHeaders().Authorization).toBe("Bearer plan-access-1");
    const body = sentBody();
    expect(body).toMatchObject({
      model: "gpt-6.1-terra",
      store: false,
      stream: true,
      prompt_cache_key: "conversation-1",
      reasoning: { effort: "max" },
    });
    expect(body).not.toHaveProperty("max_output_tokens");
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("top_p");
  });

  test("asks for a bearer per request, so a refreshed token is used", async () => {
    mockTransport.mockImplementation(replay(twoReasoningThenAnswer as Fixture));
    const { value } = session();
    const client = new OpenAIResponsesClient(chatGptPlanResponsesProfile(value));
    await drain(client.stream(request(), "gpt-6.1-terra", params(), detachedAttemptContext("a")));
    await drain(client.stream(request(), "gpt-6.1-terra", params(), detachedAttemptContext("b")));
    expect(sentHeaders(0).Authorization).toBe("Bearer plan-access-1");
    expect(sentHeaders(1).Authorization).toBe("Bearer plan-access-2");
  });

  test("tags its replay capsule chatgpt, so it replays only to this provider", async () => {
    mockTransport.mockImplementation(replay(reasoningThenCall as Fixture));
    const client = new OpenAIResponsesClient(chatGptPlanResponsesProfile(session().value));
    const run = client.stream(request(), "gpt-6.1-terra", params(), detachedAttemptContext("a"));
    await drain(run);
    expect(await run.replayCapsule).toMatchObject({ provider: "chatgpt", version: 1 });
  });

  test("a failed bearer fails the stream with its message, before the transport", async () => {
    const { value } = session({
      bearer: () => Promise.reject(new Error("Not signed in to ChatGPT.")),
    });
    const client = new OpenAIResponsesClient(chatGptPlanResponsesProfile(value));
    const run = client.stream(request(), "gpt-6.1-terra", params(), detachedAttemptContext("a"));
    await expect(drain(run)).rejects.toThrow("Not signed in to ChatGPT.");
    expect(mockTransport).not.toHaveBeenCalled();
  });

  test("a refused token (P13) marks access removed and says to sign in again", async () => {
    mockTransport.mockImplementation(
      refuse(401, { error: { message: "Token revoked", code: "token_revoked" } }),
    );
    const { value, calls } = session();
    const client = new OpenAIResponsesClient(chatGptPlanResponsesProfile(value));
    const run = client.stream(request(), "gpt-6.1-terra", params(), detachedAttemptContext("a"));
    const error = await drain(run).then(
      () => null,
      (caught: unknown) => caught as Error,
    );
    expect(error?.message).toContain("Sign in with ChatGPT again");
    expect(calls.removed).toBe(1);
    expect(isRetryable(error)).toBe(false);
  });

  test("a usage limit links to usage, removes nothing, and is not retried (N6)", async () => {
    mockTransport.mockImplementation(
      refuse(429, {
        error: { message: "Limit", code: "subscription_sharing_usage_limit_exceeded" },
      }),
    );
    const { value, calls } = session();
    const client = new OpenAIResponsesClient(chatGptPlanResponsesProfile(value));
    const run = client.stream(request(), "gpt-6.1-terra", params(), detachedAttemptContext("a"));
    const error = await drain(run).then(
      () => null,
      (caught: unknown) => caught as Error,
    );
    expect(error?.message).toContain("https://chatgpt.com/settings/usage");
    expect(calls.removed).toBe(0);
    expect(isRetryable(error)).toBe(false);
  });

  test("lists models through the plan's { models } parser", async () => {
    vi.mocked(requestJson).mockResolvedValueOnce({
      models: [
        { slug: "gpt-6.1-terra", display_name: "GPT-6.1 Terra", visibility: "list" },
        { slug: "codex-auto-review", display_name: "Codex Auto Review", visibility: "hide" },
      ],
    });
    const client = new OpenAIResponsesClient(chatGptPlanResponsesProfile(session().value));
    expect(await client.listModels()).toEqual([{ id: "gpt-6.1-terra", name: "GPT-6.1 Terra" }]);
    // The fourth argument bypasses CORS: the model list goes through Node too.
    expect(vi.mocked(requestJson).mock.calls[0][3]).toBe(true);
    expect(vi.mocked(requestJson).mock.calls[0][6]).toEqual({
      Authorization: "Bearer plan-access-1",
    });
  });
});

describe("the ChatGPT plan provider in the tool loop", () => {
  beforeEach(() => mockTransport.mockReset());

  test("two rounds through createChatClient: a bearer each round, round one replayed", async () => {
    mockTransport
      .mockImplementationOnce(replay(reasoningThenCall as Fixture))
      .mockImplementationOnce(replay(twoReasoningThenAnswer as Fixture));
    const { value, calls } = session();
    const store = new SecretStorageCredentialStore(
      { getSecret: () => null, setSecret: () => undefined, listSecrets: () => [] },
      () => ({}) as ProviderSettingsMap,
      undefined,
      value,
    );
    const client = createChatClient("chatgpt", {} as ProviderSettingsMap, store);

    await runToolLoop(
      client,
      request({ tools: [READ_NOTE] as never }),
      "gpt-6.1-terra",
      "chatgpt",
      params({ maxTokens: 1024 }),
      new AbortController().signal,
      { onDelta: vi.fn(), onNewRound: vi.fn(), onStepRecorded: vi.fn() },
      5,
      true,
    );

    expect(mockTransport).toHaveBeenCalledTimes(2);
    expect(calls.bearer).toBe(2);
    expect(sentBody(0)).not.toHaveProperty("max_output_tokens");
    expect(sentBody(1)).not.toHaveProperty("max_output_tokens");
    const round1Output = (reasoningThenCall as Fixture).find(
      (event) => event.type === "response.completed",
    ) as { response: { output: Array<Record<string, unknown>> } };
    const [reasoning, call] = round1Output.response.output;
    const input = sentBody(1).input as Array<Record<string, unknown>>;
    const at = input.findIndex((item) => item.type === "reasoning");
    expect(input[at]).toEqual(reasoning);
    expect(input[at + 1]).toMatchObject({ type: "function_call", call_id: call.call_id });
    expect(input[at + 2]).toMatchObject({ type: "function_call_output", call_id: call.call_id });
  });
});
