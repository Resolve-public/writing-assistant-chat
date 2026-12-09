import { describe, it, expect } from "vitest";
import {
  extractCatalog,
  assertCatalogSane,
  catalogsEqual,
  renderCatalogFile,
  toNativeModelId,
  toDisplayName,
  STATIC_CATALOG_ENTRIES,
} from "../../../scripts/catalogSync.mjs";

function orModel(
  id: string,
  name: string,
  contextLength?: number,
  modalities?: string[],
): Record<string, unknown> {
  return {
    id,
    name,
    ...(contextLength !== undefined ? { context_length: contextLength } : {}),
    ...(modalities !== undefined ? { architecture: { input_modalities: modalities } } : {}),
  };
}

const FEED = {
  data: [
    orModel("anthropic/claude-opus-4.8", "Anthropic: Claude Opus 4.8", 1000000, ["text", "image"]),
    orModel("anthropic/claude-fable-5", "Anthropic: Claude Fable 5", 1000000, ["text", "image"]),
    orModel("anthropic/claude-opus-4.8:free", "Anthropic: Claude Opus 4.8 (free)", 1000000),
    orModel("anthropic/claude-opus-4.8-fast", "Anthropic: Claude Opus 4.8 (Fast)", 1000000),
    orModel("openai/gpt-5.1", "OpenAI: GPT-5.1", 400000, ["text", "image"]),
    orModel("openai/gpt-4o-2024-05-13", "OpenAI: GPT-4o (2024-05-13)", 128000, ["text", "image"]),
    orModel("mistralai/mistral-large", "Mistral Large", 128000),
  ],
};

describe("toNativeModelId", () => {
  it("converts anthropic dot versions to dashes", () => {
    expect(toNativeModelId("anthropic", "anthropic/claude-opus-4.8")).toBe("claude-opus-4-8");
  });

  it("keeps openai dots intact", () => {
    expect(toNativeModelId("openai", "openai/gpt-5.1")).toBe("gpt-5.1");
  });
});

describe("toDisplayName", () => {
  it("strips the provider prefix", () => {
    expect(toDisplayName("Anthropic: Claude Opus 4.8", "x")).toBe("Claude Opus 4.8");
  });

  it("falls back when the feed name is missing", () => {
    expect(toDisplayName(undefined, "claude-x")).toBe("claude-x");
  });
});

describe("extractCatalog", () => {
  it("auto-includes pattern matches and skips variants and other providers", () => {
    const catalog = extractCatalog(FEED);
    const anthropicIds = catalog.anthropic.map((entry: { modelId: string }) => entry.modelId);
    expect(anthropicIds).toContain("claude-opus-4-8");
    expect(anthropicIds).toContain("claude-fable-5");
    // No duplicate from the :free variant, no mistral leakage anywhere.
    expect(anthropicIds.filter((id: string) => id === "claude-opus-4-8")).toHaveLength(1);
    const all = Object.values(catalog).flat() as Array<{ modelId: string }>;
    expect(all.some((entry) => entry.modelId.includes("mistral"))).toBe(false);
  });

  it("excludes non-addressable and duplicate ids (-fast aliases, dated snapshots)", () => {
    const catalog = extractCatalog(FEED);
    const anthropicIds = catalog.anthropic.map((entry: { modelId: string }) => entry.modelId);
    const openaiIds = catalog.openai.map((entry: { modelId: string }) => entry.modelId);
    expect(anthropicIds).not.toContain("claude-opus-4-8-fast");
    expect(openaiIds).not.toContain("gpt-4o-2024-05-13");
    expect(openaiIds).toContain("gpt-5.1");
  });

  it("carries feed capabilities (context window, vision)", () => {
    const catalog = extractCatalog(FEED);
    const opus = catalog.anthropic.find(
      (entry: { modelId: string }) => entry.modelId === "claude-opus-4-8",
    );
    expect(opus).toMatchObject({
      name: "Claude Opus 4.8",
      role: "completion",
      contextWindowSize: 1000000,
      vision: true,
    });
  });

  it("appends the static seeds (openai embeddings, claude code aliases)", () => {
    const catalog = extractCatalog(FEED);
    expect(catalog.openai.some((entry: { role: string }) => entry.role === "embedding")).toBe(true);
    expect(catalog.claudecode).toEqual(STATIC_CATALOG_ENTRIES.claudecode);
  });
});

// The OpenAI request facts (payload fix plan P3), from entries of the 2026-12-09 feed snapshot
// beside the probe records (docs/work/rfcs/references/openai-responses-api/probe-2026-12-09/),
// cut to the fields the sync reads. Their agreement with the live API is that plan's M13.
const OPENAI_FEED = {
  data: [
    {
      id: "openai/gpt-4.1",
      name: "OpenAI: GPT-4.1",
      supported_parameters: ["max_tokens", "temperature", "tool_choice", "tools", "top_p"],
    },
    {
      id: "openai/gpt-5.1",
      name: "OpenAI: GPT-5.1",
      supported_parameters: ["max_completion_tokens", "reasoning_effort", "tools"],
      reasoning: {
        mandatory: false,
        supported_efforts: ["high", "medium", "low", "none"],
        default_effort: "medium",
      },
    },
    {
      id: "openai/gpt-6-astra",
      name: "OpenAI: GPT-6 Astra",
      supported_parameters: ["max_tokens", "reasoning", "tools"],
      reasoning: {
        mandatory: true,
        supported_efforts: ["max", "xhigh", "high", "medium", "low"],
        default_effort: "medium",
      },
    },
    {
      id: "openai/o3",
      name: "OpenAI: o3",
      supported_parameters: ["max_tokens", "reasoning", "tools"],
      reasoning: { mandatory: true },
    },
    { id: "openai/gpt-9-bare", name: "OpenAI: GPT-9 Bare" },
    {
      id: "anthropic/claude-opus-4.8",
      name: "Anthropic: Claude Opus 4.8",
      supported_parameters: ["temperature", "reasoning"],
      reasoning: { supported_efforts: ["low", "high"] },
    },
  ],
};

describe("extractCatalog, OpenAI request facts", () => {
  const catalog = extractCatalog(OPENAI_FEED);
  const entry = (provider: string, modelId: string) =>
    catalog[provider].find((e: { modelId: string }) => e.modelId === modelId);

  it("sampling is the feed listing temperature", () => {
    expect(entry("openai", "gpt-4.1").sampling).toBe(true);
    expect(entry("openai", "gpt-5.1").sampling).toBe(false);
  });

  it("reasoningEfforts is the feed's list in ladder order, max kept for the Responses path", () => {
    expect(entry("openai", "gpt-5.1").reasoningEfforts).toEqual(["none", "low", "medium", "high"]);
    expect(entry("openai", "gpt-6-astra").reasoningEfforts).toEqual([
      "low", "medium", "high", "xhigh", "max",
    ]);
  });

  it("writes no effort list where the feed has none", () => {
    expect(entry("openai", "gpt-4.1")).not.toHaveProperty("reasoningEfforts");
    expect(entry("openai", "o3")).not.toHaveProperty("reasoningEfforts");
  });

  it("writes neither field when the feed entry carries no parameter list", () => {
    const bare = entry("openai", "gpt-9-bare");
    expect(bare).not.toHaveProperty("sampling");
    expect(bare).not.toHaveProperty("reasoningEfforts");
  });

  it("drops effort values outside the known vocabulary", () => {
    const odd = extractCatalog({
      data: [{
        id: "openai/gpt-odd",
        name: "OpenAI: Odd",
        supported_parameters: [],
        reasoning: { supported_efforts: ["turbo", "low", 3] },
      }],
    });
    expect(odd.openai.find((e: { modelId: string }) => e.modelId === "gpt-odd").reasoningEfforts)
      .toEqual(["low"]);
  });

  it("writes the facts for openai only", () => {
    const opus = entry("anthropic", "claude-opus-4-8");
    expect(opus).not.toHaveProperty("sampling");
    expect(opus).not.toHaveProperty("reasoningEfforts");
  });

  it("round-trips the facts through render and equality", () => {
    const rendered = JSON.parse(renderCatalogFile("2026-12-09", catalog, "test"));
    const gpt51 = rendered.providers.openai.find(
      (e: { modelId: string }) => e.modelId === "gpt-5.1",
    );
    expect(gpt51).toMatchObject({ sampling: false, reasoningEfforts: ["none", "low", "medium", "high"] });
    const changed = JSON.parse(JSON.stringify(catalog));
    changed.openai.find((e: { modelId: string }) => e.modelId === "gpt-5.1").reasoningEfforts = ["low"];
    expect(catalogsEqual(catalog, changed)).toBe(false);
  });
});

describe("assertCatalogSane", () => {
  it("accepts the extracted catalog", () => {
    expect(() => assertCatalogSane(extractCatalog(FEED))).not.toThrow();
  });

  it("rejects an empty provider (pattern matched nothing)", () => {
    const catalog = extractCatalog({ data: [] });
    // anthropic feed matches vanish -> only static providers remain populated
    expect(() => assertCatalogSane(catalog)).toThrow(/anthropic/);
  });

  it("rejects garbage entries", () => {
    const catalog = extractCatalog(FEED);
    catalog.anthropic.push({ modelId: "", name: "x", role: "completion" });
    expect(() => assertCatalogSane(catalog)).toThrow(/empty modelId/);
  });

  it("rejects implausible context lengths", () => {
    const catalog = extractCatalog(FEED);
    catalog.anthropic.push({ modelId: "claude-x", name: "X", role: "completion", contextWindowSize: 5 });
    expect(() => assertCatalogSane(catalog)).toThrow(/implausible context/);
  });
});

describe("catalogsEqual / renderCatalogFile", () => {
  it("is order-insensitive on provider keys and byte-stable on render", () => {
    const a = extractCatalog(FEED);
    const b = JSON.parse(JSON.stringify(a));
    expect(catalogsEqual(a, b)).toBe(true);
    const rendered = renderCatalogFile("2026-07-06", a, "test");
    expect(rendered.endsWith("\n")).toBe(true);
    expect(renderCatalogFile("2026-07-06", b, "test")).toBe(rendered);
  });

  it("detects a changed attribute", () => {
    const a = extractCatalog(FEED);
    const b = JSON.parse(JSON.stringify(a));
    b.anthropic[0].contextWindowSize = 123456;
    expect(catalogsEqual(a, b)).toBe(false);
  });
});
