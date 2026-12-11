import { describe, expect, it, vi } from "vitest";

vi.mock("obsidian", () => ({
  requestUrl: vi.fn(async () => ({ status: 200, text: '{"models":[]}' })),
}));

import { requestUrl } from "obsidian";
import { obsidianChatGptHttp } from "../../../../src/services/chatgpt/platform";

describe("the Obsidian adapter for the ChatGPT account", () => {
  // The bearer rides in the headers; an adapter that dropped them made the model list a 401 in
  // the app while every test with a fake adapter passed.
  it("sends a GET's headers", async () => {
    await obsidianChatGptHttp.getJson("https://api.openai.com/v1/models", {
      Authorization: "Bearer plan-access-1",
    });
    expect(vi.mocked(requestUrl)).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: "GET",
        headers: { Authorization: "Bearer plan-access-1" },
      }),
    );
  });

  it("reads a JSON body whatever the status", async () => {
    vi.mocked(requestUrl).mockResolvedValueOnce({ status: 401, text: '{"detail":"no"}' } as never);
    expect(await obsidianChatGptHttp.getJson("https://example.com")).toEqual({
      status: 401,
      json: { detail: "no" },
    });
  });
});
