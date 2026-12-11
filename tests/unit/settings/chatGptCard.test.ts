import { describe, expect, it } from "vitest";
import {
  CHATGPT_ACTION_LABELS,
  chatGptAccountRow,
  chatGptHeader,
} from "../../../src/settings/chatGptCard";
import type { ChatGptAccountState } from "../../../src/services/chatgpt/ChatGptAccount";

const STATES: ChatGptAccountState[] = [
  "signed-out",
  "signing-in",
  "ready",
  "plan-not-granted",
  "access-removed",
  "missing",
];

describe("the ChatGPT card's account row (C5, C12)", () => {
  it("offers each state's actions", () => {
    const actions = Object.fromEntries(
      STATES.map((state) => [state, chatGptAccountRow(state, null).actions]),
    );
    expect(actions).toEqual({
      "signed-out": ["continue"],
      "signing-in": ["cancel"],
      ready: ["sign-out"],
      "plan-not-granted": ["allow-plan", "sign-out"],
      "access-removed": ["continue"],
      missing: ["continue"],
    });
  });

  it("labels the sign-in action as OpenAI asks", () => {
    expect(CHATGPT_ACTION_LABELS.continue).toBe("Sign in with ChatGPT");
  });

  it("shows usage and model refresh only for a ready account", () => {
    for (const state of STATES) {
      const view = chatGptAccountRow(state, null);
      expect({ state, usage: view.showsUsage, refresh: view.canRefreshModels }).toEqual({
        state,
        usage: state === "ready",
        refresh: state === "ready",
      });
    }
  });

  it("names the signed-in account by email, then name", () => {
    expect(chatGptAccountRow("ready", { email: "writer@example.com", name: "W" }).description)
      .toBe("Signed in as writer@example.com.");
    expect(chatGptAccountRow("ready", { email: null, name: "Example Writer" }).description)
      .toBe("Signed in as Example Writer.");
  });
});

describe("the ChatGPT card's header", () => {
  it("is ok only for a ready, enabled account", () => {
    for (const state of STATES) {
      for (const enabled of [true, false]) {
        expect({ state, enabled, ok: chatGptHeader(state, enabled, "2 models").dot === "ok" })
          .toEqual({ state, enabled, ok: state === "ready" && enabled });
      }
    }
    expect(chatGptHeader("ready", true, "2 models").status).toBe(
      "Signed in · 2 models available in chat",
    );
  });
});
