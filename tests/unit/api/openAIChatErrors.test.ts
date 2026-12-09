import { describe, expect, it } from "vitest";
import { decorateOpenAIChatError } from "../../../src/api/OpenAIClient";
import { ApiHttpError, apiHttpErrorFromBody } from "../../../src/api/apiHttpError";
import { isRetryable } from "../../../src/api/retry";

/**
 * Error bodies as OpenAI sent them: run 4 of
 * docs/work/rfcs/references/openai-responses-api/probe-2026-12-09/ for the first three; the
 * quota body is the documented Chat Completions shape, NOT OBSERVED (payload fix plan M9).
 */
const errorBody = (error: Record<string, unknown>) => JSON.stringify({ error });

/** gpt-5.6-sol, `fixed:tools` (M6: refuses tools while reasoning, accepts `none`). */
const TOOLS_WITH_REASONING = apiHttpErrorFromBody(400, errorBody({
  type: "invalid_request_error",
  code: null,
  param: "reasoning_effort",
  message:
    "Function tools with reasoning_effort are not supported for gpt-5.6-sol in " +
    "/v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort " +
    "to 'none'.",
}));

/** gpt-5.3-codex, every probe (M5: not served on Chat Completions). */
const NOT_ON_CHAT = apiHttpErrorFromBody(404, errorBody({
  type: "invalid_request_error",
  code: null,
  param: "model",
  message:
    "This model is not supported in the v1/chat/completions endpoint. Use the v1/responses " +
    "endpoint instead.",
}));

/** gpt-5, `shipped` (M1). Not one P8 decorates. */
const TEMPERATURE = apiHttpErrorFromBody(400, errorBody({
  type: "invalid_request_error",
  code: "unsupported_value",
  param: "temperature",
  message:
    "Unsupported value: 'temperature' does not support 0.7 with this model. Only the default " +
    "(1) value is supported.",
}));

const OUT_OF_CREDIT = apiHttpErrorFromBody(429, errorBody({
  type: "insufficient_quota",
  code: "insufficient_quota",
  param: null,
  message: "You exceeded your current quota, please check your plan and billing details.",
}));

const message = (error: unknown) => (error as Error).message;

describe("decorateOpenAIChatError (P8)", () => {
  it("tools with reasoning, on a model that accepts none: both remedies", () => {
    const decorated = decorateOpenAIChatError(TOOLS_WITH_REASONING, {
      hadTools: true,
      acceptsNone: true,
    });
    expect(message(decorated)).toContain(TOOLS_WITH_REASONING.message);
    expect(message(decorated)).toContain("Set reasoning to Off for this model");
    expect(message(decorated)).toContain("turn off Agentic mode");
  });

  it("tools with reasoning, on a model that cannot turn reasoning off: Agentic mode only", () => {
    const decorated = decorateOpenAIChatError(TOOLS_WITH_REASONING, {
      hadTools: true,
      acceptsNone: false,
    });
    expect(message(decorated)).not.toContain("Set reasoning to Off");
    expect(message(decorated)).toContain("turn off Agentic mode");
    expect(message(decorated)).toContain("Responses API");
  });

  it("a model not served on Chat Completions: pick another model", () => {
    const decorated = decorateOpenAIChatError(NOT_ON_CHAT, { hadTools: false, acceptsNone: false });
    expect(message(decorated)).toContain(NOT_ON_CHAT.message);
    expect(message(decorated)).toContain("Pick another model");
  });

  it("out of credit: points at billing, and stays unretryable (P9)", () => {
    const decorated = decorateOpenAIChatError(OUT_OF_CREDIT, { hadTools: false, acceptsNone: false });
    expect(message(decorated)).toContain("platform.openai.com/settings/organization/billing");
    expect(decorated).toBeInstanceOf(ApiHttpError);
    expect(isRetryable(decorated)).toBe(false);
  });

  it("leaves every other error as it was", () => {
    expect(decorateOpenAIChatError(TEMPERATURE, { hadTools: true, acceptsNone: true })).toBe(
      TEMPERATURE,
    );
    expect(
      decorateOpenAIChatError(TOOLS_WITH_REASONING, { hadTools: false, acceptsNone: true }),
    ).toBe(TOOLS_WITH_REASONING);
    const plain = new Error("fetch failed");
    expect(decorateOpenAIChatError(plain, { hadTools: true, acceptsNone: true })).toBe(plain);
  });
});
