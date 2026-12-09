import { describe, expect, it } from "vitest";
import {
  buildResponsesPayload,
  responsesReasoningEfforts,
  toResponsesEffort,
} from "../../../src/api/buildResponsesPayload";
import { getCatalogCompletionModels, getOpenAIRequestFacts } from "../../../src/providers/catalog";
import { resolveReasoningLevels } from "../../../src/providers/reasoningLevels";
import type { SamplingParams } from "../../../src/shared/types";

/**
 * The selector and the request read the same catalog entry, so for every shipped OpenAI
 * model the levels offered must be exactly the levels whose effort the Responses builder
 * sends (Responses client plan R8). Runs over the real catalogData.json, so a sync that
 * changes a list is checked here too.
 */
function sentEffort(modelId: string, reasoning: SamplingParams["reasoning"]): unknown {
  const params: SamplingParams = {
    temperature: 0.7,
    maxTokens: null,
    topP: null,
    topK: null,
    minP: null,
    repeatPenalty: null,
    reasoning,
  };
  const body = JSON.parse(
    buildResponsesPayload(modelId, [], params, getOpenAIRequestFacts(modelId)),
  ) as { reasoning?: { effort: string } };
  return body.reasoning?.effort;
}

describe("OpenAI levels offered match the efforts sent", () => {
  const models = getCatalogCompletionModels("openai");

  it("covers the catalog", () => {
    expect(models.length).toBeGreaterThan(20);
    expect(models.some((model) => resolveReasoningLevels(model).includes("max"))).toBe(true);
  });

  for (const model of models) {
    it(model.modelId, () => {
      const levels = resolveReasoningLevels(model);
      for (const level of levels) {
        expect(sentEffort(model.modelId, level)).toBe(toResponsesEffort(level));
      }
      const offered = levels.map(toResponsesEffort);
      const sendable = responsesReasoningEfforts(getOpenAIRequestFacts(model.modelId)).filter(
        (effort) => effort !== "minimal",
      );
      expect(offered).toEqual(sendable);
    });
  }
});
