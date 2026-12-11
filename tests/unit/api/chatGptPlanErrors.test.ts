import { describe, expect, it } from "vitest";
import { ApiHttpError, apiHttpErrorFromBody } from "../../../src/api/apiHttpError";
import {
  chatGptPlanErrorMeaning,
  decorateChatGptPlanError,
} from "../../../src/api/chatGptPlanErrors";
import { isRetryable } from "../../../src/api/retry";

const coded = (status: number, code: string, param: string | null = null) =>
  new ApiHttpError(status, `HTTP ${status}: refused`, code, param);

describe("the plan error table (C11)", () => {
  const rows: Array<[string, number, string, boolean, boolean]> = [
    // code, status, remedy fragment, removes access, retried
    ["token_revoked", 401, "Sign in with ChatGPT again", true, false],
    ["subscription_sharing_invalid_user", 401, "Sign in with ChatGPT again", true, false],
    ["subscription_sharing_usage_limit_exceeded", 429, "chatgpt.com/settings/usage", false, false],
    ["subscription_sharing_usage_unavailable", 503, "Try again shortly", false, true],
    ["subscription_sharing_user_unavailable", 503, "Try again shortly", false, true],
    ["subscription_sharing_user_not_eligible", 403, "OpenAI API key", false, false],
    ["subscription_sharing_route_not_supported", 403, "please report it", false, false],
    ["chatpass_v2_scope_not_authorized", 403, "please report it", false, false],
    ["chatpass_v2_invalid_authorization_context", 403, "please report it", false, false],
  ];
  for (const [code, status, remedy, removes, retried] of rows) {
    const access = removes ? "removes access" : "keeps access";
    const title = `${code}: ${access}, ${retried ? "retried" : "not retried"}`;
    it(title, () => {
      const error = coded(status, code);
      expect(chatGptPlanErrorMeaning(error)).toMatchObject({ removesAccess: removes });
      expect(chatGptPlanErrorMeaning(error)?.remedy).toContain(remedy);
      expect(isRetryable(error)).toBe(retried);
    });
  }

  it("unsupported capability names its param, and a model points at another model", () => {
    const model = chatGptPlanErrorMeaning(
      coded(400, "subscription_sharing_unsupported_capability", "model"),
    );
    expect(model?.remedy).toContain("Pick another ChatGPT model");
    const field = chatGptPlanErrorMeaning(
      coded(400, "subscription_sharing_unsupported_capability", "service_tier"),
    );
    expect(field?.remedy).toContain("service_tier");
    expect(isRetryable(coded(400, "subscription_sharing_unsupported_capability"))).toBe(false);
  });

  it("a code-less admission status falls back to the status", () => {
    expect(chatGptPlanErrorMeaning(new ApiHttpError(401, "HTTP 401"))).toMatchObject({
      removesAccess: true,
    });
    expect(chatGptPlanErrorMeaning(new ApiHttpError(403, "HTTP 403"))?.remedy).toContain(
      "region",
    );
    expect(chatGptPlanErrorMeaning(new ApiHttpError(503, "HTTP 503"))?.remedy).toContain(
      "Try again shortly",
    );
  });

  it("leaves errors it has no meaning for to the generic handling", () => {
    expect(chatGptPlanErrorMeaning(coded(400, "invalid_request_error"))).toBeNull();
    expect(chatGptPlanErrorMeaning(new ApiHttpError(500, "HTTP 500"))).toBeNull();
  });

  it("decorates by appending the remedy, and reports removal once", () => {
    let removed = 0;
    const decorated = decorateChatGptPlanError(coded(401, "token_revoked"), () => {
      removed += 1;
    }) as ApiHttpError;
    expect(decorated.message).toMatch(/^HTTP 401: refused\n\n/);
    expect(decorated.code).toBe("token_revoked");
    expect(removed).toBe(1);
    const plain = new Error("socket hang up");
    expect(decorateChatGptPlanError(plain, () => (removed += 1))).toBe(plain);
    expect(removed).toBe(1);
  });
});

describe("{ detail } bodies (N5)", () => {
  it("reads the plan route's admission message instead of a bare status", () => {
    const error = apiHttpErrorFromBody(403, JSON.stringify({ detail: "Region not supported" }));
    expect(error.message).toBe("HTTP 403: Region not supported");
    expect(error.code).toBeNull();
  });

  it("still prefers an { error } object", () => {
    const error = apiHttpErrorFromBody(
      400,
      JSON.stringify({ error: { message: "Bad", code: "x" }, detail: "ignored" }),
    );
    expect(error.message).toBe("HTTP 400: Bad");
  });
});
