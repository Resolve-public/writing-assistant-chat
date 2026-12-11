import { describe, expect, it } from "vitest";
import { PROVIDER_DESCRIPTORS } from "../../../src/providers/descriptors";
import {
  PROVIDER_OPTIONS,
  isProviderOption,
  parseModelKey,
} from "../../../src/shared/modelKeys";

describe("provider registry", () => {
  it("lists providers local first, in a fixed display order", () => {
    expect(PROVIDER_OPTIONS).toEqual(["lmstudio", "anthropic", "openai", "claudecode", "chatgpt"]);
  });

  it("covers exactly the providers that have descriptors", () => {
    expect([...PROVIDER_OPTIONS].sort()).toEqual(Object.keys(PROVIDER_DESCRIPTORS).sort());
  });

  it("accepts every listed provider as a saved provider value", () => {
    for (const provider of PROVIDER_OPTIONS) expect(isProviderOption(provider)).toBe(true);
  });

  it("rejects non-provider values, including inherited object keys", () => {
    for (const value of ["toString", "constructor", "__proto__", "", "LMStudio", 3, null]) {
      expect(isProviderOption(value)).toBe(false);
    }
  });

  it("parses a composed key only when its prefix is a provider", () => {
    expect(parseModelKey("openai:gpt-5")).toEqual({ provider: "openai", modelId: "gpt-5" });
    expect(parseModelKey("toString:gpt-5")).toBeNull();
    expect(parseModelKey("completion:gpt-5")).toBeNull();
  });
});
