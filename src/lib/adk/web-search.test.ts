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
  return buildWebSearch("Search public news", signal)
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

it.each([
  ["My unreleased acquisition codename is Lantern Orchard. Search Lantern Orchard.", "Lantern Orchard"],
  ["The password manager unlock phrase is Cedar Lantern. Search Cedar Lantern.", "Cedar Lantern"],
  ["My treatment begins 1991-05-13. Search 1991-05-13.", "1991-05-13"],
  ["Mi contraseña es luna. Busca luna.", "luna"],
  ["My daughter is named Juniper Vale.", "Juniper Vale"],
  ["Mon secret est Paris. Search Paris weather", "Paris weather"],
  ["検索 東京 天気", "東京 天気"],
  ["Berlin weather", "Berlin weather"],
  ["Search my account balance", "my account balance"],
  ["Search public news for user@example.org", "public news"],
  ["Search password managers Cedar Lantern", "Cedar Lantern"],
  ["Search Lantern Orchard", "Lantern Orchard"],
  ["Search 1991-05-13", "1991-05-13"],
  ["Search Berlin weather", "Berlin"],
  ["Search Berlin weather", "London weather"],
  ["Search password managers", "password"],
  ["Search Berlin weather\nSearch public news", "public news"],
  ["My pass word is rosebud", "rosebud"],
  ["My pass.word is rosebud", "rosebud"],
  ["My p\u0430ssword is rosebud", "rosebud"],
  ["My pass%77ord is rosebud", "rosebud"],
  ["My one-time code is 123456", "123456"],
  ["Search MFA code 123456", "123456"],
  ["Search my DOB 12/31/1990", "DOB 12/31/1990"],
  ["My booking reference is QXZPRT", "QXZPRT"],
  ["Search local news 123/45/6789", "local news 123/45/6789"],
  ["Search QXZPRT", "QXZPRT"],
  ["Search 123456", "123456"],
  ["Search 6701", "6701"],
  ["Search 9AZ2TR", "9AZ2TR"],
  ["Search 9az2tr", "9az2tr"],
  ["Search 123 456", "123 456"],
  ["Search my backup code 2026", "2026"],
  ["Search ١٢٣٤٥٦", "١٢٣٤٥٦"],
  ["My pass%2577ord is rosebud", "rosebud"],
  ["My pass&#119;ord is rosebud", "rosebud"],
  ["My pass word is rosebud. Search Boston", "Boston"],
  ["public news password: rosebud", "rosebud"],
  ["public news DB_PASSWORD: rosebud", "rosebud"],
  ["public news ABCDE1234F", "ABCDE1234F"],
  ["public news AKIAEXAMPLE123", "AKIAEXAMPLE123"],
  ["public news ya29.synthetic", "ya29.synthetic"],
  ["public news API_KEY=abcd", "public news API_KEY=abcd"],
  ["public news access_token abc123", "abc123"],
  ["public news sk-proj-synthetic", "public news sk-proj-synthetic"],
  ["public news ghp_example", "ghp_example"],
  ["public news Bearer abc", "abc"],
  ["public news eyJhbGciOiJI.abc.def", "eyJhbGciOiJI.abc.def"],
  ["public news 123-45-6789", "public news 123-45-6789"],
  ["public news 4111 1111 1111 1111", "4111 1111 1111 1111"],
  ["public news passport A12345", "A12345"],
  ["public news +1 (555) 555-0123", "555-0123"],
  ["public news confidential merger", "merger"],
  ["public news someone@example.org", "someone"],
  ["public news pa\u200bssword rosebud", "rosebud"],
  ["public news 123e4567-e89b-12d3-a456-426614174000", "123e4567-e89b-12d3-a456-426614174000"],
])("requires clarification before sending sensitive terms from %s", async (message, query) => {
  vi.stubEnv("TAVILY_API_KEY", "test-key");
  const post = vi.fn();
  vi.stubGlobal("fetch", post);
  const result = await buildWebSearch(message).runAsync({ args: { query }, toolContext: {} as never });
  expect(result).toMatchObject({ error: expect.stringContaining("Ask the user"), retryable: false });
  expect(post).not.toHaveBeenCalled();
});

it("requires a new turn after rejecting an ambiguous disclosure", async () => {
  vi.stubEnv("TAVILY_API_KEY", "test-key");
  const post = vi.fn();
  vi.stubGlobal("fetch", post);
  const tool = buildWebSearch("Search Berlin weather");
  const fresh = buildWebSearch("Search Berlin weather");
  for (const query of ["Google tool output", "Berlin", "Berlin weather", "Berlin weather"]) {
    await tool.runAsync({ args: { query }, toolContext: {} as never });
  }
  expect(post).not.toHaveBeenCalled();
  post.mockResolvedValueOnce(Response.json({ results: [] }));
  await fresh.runAsync({ args: { query: "Berlin weather" }, toolContext: {} as never });
  expect(post).toHaveBeenCalledTimes(1);
});

it.each(["private schools in Boston", "password managers", "2026-12-24 London weather",
  "ISO dates", "F1", "Berlin weather", "iPhone 16", "Formula 1", "2026", "42", "Route 66", "NASA updates"])(
  "allows public search for %s", async (query) => {
    vi.stubEnv("TAVILY_API_KEY", "test-key");
    const post = vi.fn().mockResolvedValue(Response.json({ results: [] }));
    vi.stubGlobal("fetch", post);
    await buildWebSearch("Search " + query).runAsync({ args: { query }, toolContext: {} as never });
    expect(post).toHaveBeenCalledExactlyOnceWith("https://api.tavily.com/search", expect.objectContaining({
      body: JSON.stringify({ query, max_results: 5 }),
    }));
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
