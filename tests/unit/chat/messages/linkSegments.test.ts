import { describe, expect, it } from "vitest";
import { splitLinks } from "../../../../src/chat/messages/linkSegments";

describe("splitLinks", () => {
  it("makes the usage address in a plan error a link, without the sentence's full stop", () => {
    expect(
      splitLinks("A usage limit. See your usage at https://chatgpt.com/settings/usage."),
    ).toEqual([
      { kind: "text", text: "A usage limit. See your usage at " },
      { kind: "link", href: "https://chatgpt.com/settings/usage" },
      { kind: "text", text: "." },
    ]);
  });

  it("handles several addresses and text with none", () => {
    expect(splitLinks("a https://x.example/1, b https://x.example/2")).toEqual([
      { kind: "text", text: "a " },
      { kind: "link", href: "https://x.example/1" },
      { kind: "text", text: ", b " },
      { kind: "link", href: "https://x.example/2" },
    ]);
    expect(splitLinks("HTTP 500: server error")).toEqual([
      { kind: "text", text: "HTTP 500: server error" },
    ]);
  });

  it("links only https", () => {
    expect(splitLinks("see http://plain.example or javascript:alert(1)")).toEqual([
      { kind: "text", text: "see http://plain.example or javascript:alert(1)" },
    ]);
  });
});
