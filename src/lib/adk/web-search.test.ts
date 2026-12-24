import { afterEach, expect, it, vi } from "vitest";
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
