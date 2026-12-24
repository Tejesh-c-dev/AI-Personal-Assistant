import { afterEach, expect, it, vi } from "vitest";
import { createRequestScopedRunner } from "./agent-runner";
import { buildWebSearch } from "./web-search";
import { mapToolToActivityLabel } from "./activity-mapper";

vi.mock("server-only", () => ({}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function search(query = "public news", signal?: AbortSignal) {
  return buildWebSearch("Search public news for user@example.org", signal)
    .runAsync({ args: { query }, toolContext: {} as never });
}

it("sends only the search phrase and returns bounded, linked sources", async () => {
  vi.stubEnv("TAVILY_API_KEY", "test-key");
  const post = vi.fn().mockResolvedValue(Response.json({ results: [
    { title: "News", url: "https://example.org/news", content: "a".repeat(1200), extra: "private" },
    { title: "bad", url: "javascript:bad", content: "bad" },
  ] }));
  vi.stubGlobal("fetch", post);
  expect(await search()).toEqual({ results: [
    { title: "News", url: "https://example.org/news", snippet: "a".repeat(1000) },
  ] });
  expect(post).toHaveBeenCalledWith("https://api.tavily.com/search", expect.objectContaining({
    method: "POST", body: JSON.stringify({ query: "public news", max_results: 5 }),
    headers: expect.objectContaining({ Authorization: "Bearer test-key" }),
  }));
  expect(mapToolToActivityLabel("web_search").label).toBe("Searching the web");
});

it("blocks unrelated data, email addresses, missing credentials and cancelled calls", async () => {
  const post = vi.fn();
  vi.stubGlobal("fetch", post);
  vi.stubEnv("TAVILY_API_KEY", "");
  expect(await search()).toMatchObject({ retryable: false });
  vi.stubEnv("TAVILY_API_KEY", "test-key");
  for (const query of ["private tool result", "user@example.org", ""]) {
    expect(await search(query)).toMatchObject({ retryable: false });
  }
  await expect(search("public news", AbortSignal.abort())).rejects.toThrow(/aborted/i);
  expect(post).not.toHaveBeenCalled();
});

it("sanitizes network, timeout and API failures", async () => {
  vi.stubEnv("TAVILY_API_KEY", "test-key");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new DOMException("secret", "TimeoutError"))
    .mockResolvedValueOnce(new Response("secret", { status: 429 }))
    .mockResolvedValueOnce(Response.json({ error: "secret" })));
  for (let i = 0; i < 3; i++) {
    expect(await search()).toEqual({ error: "Web search is currently unavailable.", retryable: false });
  }
});

it("completes a public search through the ADK runner without Google credentials", async () => {
  vi.stubEnv("LLM_PROVIDER", "openrouter");
  vi.stubEnv("OPENROUTER_MODEL", "synthetic/model");
  vi.stubEnv("OPENROUTER_API_KEY", "test-model-key");
  vi.stubEnv("TAVILY_API_KEY", "test-search-key");
  const source = "https://example.org/news";
  const post = vi.fn()
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: null, tool_calls: [{
      id: "search-1", type: "function", function: { name: "web_search", arguments: JSON.stringify({ query: "public news" }) },
    }] } }] }))
    .mockResolvedValueOnce(Response.json({ results: [{ title: "News", url: source, content: "Public information" }] }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: "Source " + source } }] }));
  vi.stubGlobal("fetch", post);
  const message = "Search public news";
  const { runner, sessionService, appName } = createRequestScopedRunner({
    user: { id: "user" } as never, conversation: { id: "conversation" } as never,
    selectedAccount: "personal", connectedLabels: [], message,
  });
  const session = { userId: "user", sessionId: "conversation" };
  await sessionService.createSession({ appName, ...session });
  const output: string[] = [];
  try {
    for await (const event of runner.runAsync({ ...session, newMessage: { role: "user", parts: [{ text: message }] } })) {
      for (const part of event.content?.parts ?? []) if (part.text) output.push(part.text);
    }
  } finally {
    await runner.close();
  }
  expect(output).toContain("Source " + source);
  expect(post).toHaveBeenCalledTimes(3);
  expect(post.mock.calls[1][0]).toBe("https://api.tavily.com/search");
  for (const index of [0, 2]) {
    const body = post.mock.calls[index][1].body;
    expect(body).not.toContain("test-search-key");
    expect(JSON.parse(body).provider).toEqual({
      zdr: true, data_collection: "deny", require_parameters: true, allow_fallbacks: false,
    });
  }
  expect(post.mock.calls[2][1].body).toContain(source);
});
