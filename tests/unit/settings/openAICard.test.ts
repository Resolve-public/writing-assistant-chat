import { describe, expect, it } from "vitest";
import type { OpenAIModelCache } from "../../../src/shared/types";
import type { OpenAIModelRefreshOutcome } from "../../../src/services/OpenAIModelDiscovery";
import { ago, openAIModelsView } from "../../../src/settings/openAICard";

const OPENAI = "https://api.openai.com/v1";
const GATEWAY = "https://gateway.example.test/v1";
const NOW = 1_765_000_000_000;
const MINUTE = 60_000;

const never: OpenAIModelCache = { modelIds: [], baseUrl: "", discoveredAt: null };
const listedAt = (baseUrl: string, minutesAgo: number): OpenAIModelCache => ({
  modelIds: ["gpt-a"],
  baseUrl,
  discoveredAt: NOW - minutesAgo * MINUTE,
});

describe("the OpenAI card's models line", () => {
  it("names the catalog until OpenAI has listed the key's models", () => {
    expect(openAIModelsView(never, OPENAI, null, NOW).meta).toBe(
      "Built-in catalog, not yet checked against your key",
    );
  });

  it("names the catalog until a gateway has listed its models", () => {
    expect(openAIModelsView(never, GATEWAY, null, NOW).meta).toBe(
      "Built-in catalog, not yet checked against this address",
    );
  });

  it("says the list is the key's, and when it was checked", () => {
    expect(openAIModelsView(listedAt(OPENAI, 5), OPENAI, null, NOW).meta).toBe(
      "Models your key can use, checked 5 minutes ago",
    );
  });

  it("says the list is the gateway's, and when it was checked", () => {
    expect(openAIModelsView(listedAt(GATEWAY, 0), GATEWAY, null, NOW).meta).toBe(
      "Models this address lists, checked just now",
    );
  });

  it("names the catalog when the list came from another address", () => {
    expect(openAIModelsView(listedAt(GATEWAY, 5), OPENAI, null, NOW).meta).toBe(
      "Built-in catalog, not yet checked against your key",
    );
  });

  it("matches the address regardless of case and a trailing slash", () => {
    expect(openAIModelsView(listedAt(OPENAI, 5), "HTTPS://api.openai.com/v1/", null, NOW).meta)
      .toBe("Models your key can use, checked 5 minutes ago");
  });
});

describe("the OpenAI card's problem line", () => {
  const view = (outcome: OpenAIModelRefreshOutcome | null, baseUrl = OPENAI) =>
    openAIModelsView(listedAt(baseUrl, 5), baseUrl, outcome, NOW).problem;

  it("is absent before any check and after one that worked", () => {
    expect(view(null)).toBeNull();
    expect(view({ ok: true, count: 3 })).toBeNull();
  });

  it("is absent when no key is linked, which the key row already says", () => {
    expect(view({ ok: false, reason: "no-key", detail: "x" })).toBeNull();
  });

  it("says OpenAI refused the key and what to do", () => {
    expect(view({ ok: false, reason: "refused", detail: "HTTP 401" })).toBe(
      "OpenAI refused this key, so the list was not updated. Check the key, then refresh.",
    );
  });

  it("says the gateway refused the key", () => {
    expect(view({ ok: false, reason: "refused", detail: "HTTP 401" }, GATEWAY)).toBe(
      "The address refused this key, so the list was not updated. Check the key, then refresh.",
    );
  });

  it("says another failure kept the list, with its detail", () => {
    expect(view({ ok: false, reason: "failed", detail: "Failed to fetch" })).toBe(
      "The last check failed, so the list was not updated (Failed to fetch).",
    );
  });

  it("uses no colons or semicolons in its own words", () => {
    const lines = [
      view({ ok: false, reason: "refused", detail: "" }),
      view({ ok: false, reason: "refused", detail: "" }, GATEWAY),
      view({ ok: false, reason: "failed", detail: "" }),
      openAIModelsView(never, OPENAI, null, NOW).meta,
      openAIModelsView(never, GATEWAY, null, NOW).meta,
      openAIModelsView(listedAt(OPENAI, 5), OPENAI, null, NOW).meta,
      openAIModelsView(listedAt(GATEWAY, 5), GATEWAY, null, NOW).meta,
    ];
    for (const line of lines) expect(line).not.toMatch(/[:;]/u);
  });
});

describe("ago", () => {
  it.each([
    [-5 * MINUTE, "just now"],
    [0, "just now"],
    [59_999, "just now"],
    [MINUTE, "1 minute ago"],
    [2 * MINUTE, "2 minutes ago"],
    [59 * MINUTE, "59 minutes ago"],
    [60 * MINUTE, "1 hour ago"],
    [23 * 60 * MINUTE, "23 hours ago"],
    [24 * 60 * MINUTE, "1 day ago"],
    [3 * 24 * 60 * MINUTE, "3 days ago"],
  ])("%d ms reads %s", (elapsed, text) => {
    expect(ago(elapsed)).toBe(text);
  });
});
