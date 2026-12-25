import { afterEach, expect, it, vi } from "vitest";
import { createRequestScopedRunner } from "./agent-runner";

vi.mock("server-only", () => ({}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([false, true])("runs the default Gemini adapter through ADK with search=%s", async (search) => {
  vi.stubEnv("LLM_PROVIDER", "gemini");
  vi.stubEnv("GOOGLE_GEMINI_MODEL", undefined);
  vi.stubEnv("GEMINI_API_KEY", "synthetic-key");
  vi.stubEnv("GOOGLE_API_KEY", undefined);
  vi.stubEnv("TAVILY_API_KEY", "synthetic-search-key");
  const requests: string[] = [];
  const post = vi.fn(async (url: string, init: RequestInit) => {
    if (String(url) === "https://api.tavily.com/search") {
      return Response.json({ results: [{ title: "News", url: "https://example.org/", content: "Synthetic news" }] });
    }
    expect(String(url)).toContain("/models/gemini-3.6-flash:generateContent");
    requests.push(String(init.body));
    const part = search && requests.length === 1
      ? { functionCall: { name: "web_search", args: { query: "public news" } }, thoughtSignature: "dGVzdA==" }
      : { text: "Synthetic answer" };
    return Response.json({ candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }] });
  });
  vi.stubGlobal("fetch", post);
  const message = search ? "Search public news" : "Hello";
  const { runner, sessionService, appName } = createRequestScopedRunner({
    user: { id: "user" } as never, conversation: { id: "conversation" } as never,
    selectedAccount: "personal", connectedLabels: [], message,
  });
  const session = { userId: "user", sessionId: "conversation" };
  await sessionService.createSession({ appName, ...session });
  const texts: string[] = [];
  try {
    for await (const event of runner.runAsync({ ...session, newMessage: { role: "user", parts: [{ text: message }] } })) {
      for (const part of event.content?.parts ?? []) if (part.text) texts.push(part.text);
    }
  } finally {
    await runner.close();
  }
  expect(texts).toContain("Synthetic answer");
  expect(post).toHaveBeenCalledTimes(search ? 3 : 1);
  if (search) {
    expect(requests[0]).toContain("web_search");
    expect(requests[1]).toContain("Synthetic news");
    expect(requests[1]).toContain("dGVzdA==");
  }
});
