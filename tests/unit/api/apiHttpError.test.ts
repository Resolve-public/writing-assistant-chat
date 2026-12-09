import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiHttpError, apiHttpErrorFromBody } from "../../../src/api/apiHttpError";
import { fetchRequest } from "../../../src/api/httpTransport";
import { isRetryable } from "../../../src/api/retry";

/** o3's answer to `parallel_tool_calls` (run 4 `fixed:tools`, payload fix plan M7). */
const O3_PARALLEL_BODY = JSON.stringify({
  error: {
    message: "Unsupported parameter: 'parallel_tool_calls' is not supported with this model.",
    type: "invalid_request_error",
    param: "parallel_tool_calls",
    code: "unsupported_parameter",
  },
});

/**
 * Chat Completions out of credit. NOT OBSERVED (payload fix plan M9): this is the documented
 * shape, an HTTP 429 with `insufficient_quota`; the probe runs only met the Responses form.
 */
const QUOTA_BODY = JSON.stringify({
  error: {
    message: "You exceeded your current quota, please check your plan and billing details.",
    type: "insufficient_quota",
    param: null,
    code: "insufficient_quota",
  },
});

describe("apiHttpErrorFromBody", () => {
  it("keeps the API's message and its structured fields", () => {
    const error = apiHttpErrorFromBody(400, O3_PARALLEL_BODY);
    expect(error).toBeInstanceOf(ApiHttpError);
    expect(error.message).toBe(
      "HTTP 400: Unsupported parameter: 'parallel_tool_calls' is not supported with this model.",
    );
    expect(error.status).toBe(400);
    expect(error.code).toBe("unsupported_parameter");
    expect(error.param).toBe("parallel_tool_calls");
    expect(error.type).toBe("invalid_request_error");
  });

  it("reads a bare string error (LM Studio's form)", () => {
    expect(apiHttpErrorFromBody(400, '{"error":"Model not loaded"}').message).toBe(
      "HTTP 400: Model not loaded",
    );
  });

  it("appends a short non-JSON body, and drops a long one", () => {
    expect(apiHttpErrorFromBody(502, "Bad gateway").message).toBe("HTTP 502: Bad gateway");
    expect(apiHttpErrorFromBody(502, "x".repeat(500)).message).toBe("HTTP 502");
  });
});

describe("fetchRequest error body (P10, M11)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("throws the API's message, not a bare status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(O3_PARALLEL_BODY, { status: 400 })));
    const thrown = await fetchRequest("POST", "http://x", "/chat/completions", "{}").catch(
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(ApiHttpError);
    expect((thrown as ApiHttpError).message).toContain("'parallel_tool_calls' is not supported");
    expect((thrown as ApiHttpError).param).toBe("parallel_tool_calls");
  });
});

describe("isRetryable, out of credit (P9)", () => {
  it("does not retry a 429 that says insufficient_quota", () => {
    expect(isRetryable(apiHttpErrorFromBody(429, QUOTA_BODY))).toBe(false);
  });

  it("still retries a plain rate-limit 429", () => {
    expect(isRetryable(apiHttpErrorFromBody(429, '{"error":{"message":"Slow down","code":"rate_limit_exceeded"}}'))).toBe(true);
  });
});
