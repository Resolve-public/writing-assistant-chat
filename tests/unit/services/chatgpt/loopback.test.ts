import * as http from "http";
import { afterEach, describe, expect, it } from "vitest";
import { SignInEndedError, listenForCallback } from "../../../../src/services/chatgpt/loopback";
import type { LoopbackListener } from "../../../../src/services/chatgpt/loopback";

/** A real socket on 127.0.0.1: these tests bind any free port and never 1455. */
const open: LoopbackListener[] = [];

afterEach(() => {
  for (const listener of open.splice(0)) listener.close();
});

async function listen(timeoutMs = 60_000): Promise<LoopbackListener> {
  const listener = await listenForCallback(0, timeoutMs);
  open.push(listener);
  return listener;
}

function get(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path, agent: false }, (res) => {
        let body = "";
        res.on("data", (chunk: Buffer) => (body += chunk.toString()));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      })
      .on("error", reject);
  });
}

describe("the loopback listener (RFC-0019 decision 17)", () => {
  it("resolves with the callback's query and answers the browser", async () => {
    const listener = await listen();
    const reply = await get(listener.port, "/auth/callback?code=c&state=s");
    expect(reply.status).toBe(200);
    expect(reply.body).toContain("return to Obsidian");
    const query = await listener.callback;
    expect(query.get("code")).toBe("c");
    expect(query.get("state")).toBe("s");
  });

  it("ignores other paths", async () => {
    const listener = await listen();
    expect((await get(listener.port, "/favicon.ico")).status).toBe(404);
  });

  it("rejects the pending callback as cancelled on close", async () => {
    const listener = await listen();
    listener.close();
    await expect(listener.callback).rejects.toBeInstanceOf(SignInEndedError);
    await expect(listener.callback).rejects.toMatchObject({ why: "cancelled" });
  });

  it("times out", async () => {
    const listener = await listen(20);
    await expect(listener.callback).rejects.toMatchObject({ why: "timed-out" });
  });

  it("refuses a port that is already taken", async () => {
    const holder = await listen();
    await expect(listenForCallback(holder.port, 1_000)).rejects.toMatchObject({
      code: "EADDRINUSE",
    });
  });
});
