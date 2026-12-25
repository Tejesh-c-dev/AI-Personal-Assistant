import { afterEach, expect, it, vi } from "vitest";
import type { Context } from "@google/adk";
import { readGitHubToken } from "../github-connection";
import { buildGitHubTools } from "./github-tools";

vi.mock("server-only", () => ({}));
vi.mock("../github-connection", () => ({ readGitHubToken: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const token = "github_pat_" + "x".repeat(70);
const toolContext = { abortSignal: new AbortController().signal } as Context;

it("uses real ADK discovery and dispatches only fixed GitHub reads", async () => {
  vi.mocked(readGitHubToken).mockResolvedValue(token);
  const calls: unknown[] = [];
  const names = ["search_repositories", "issue_read", "pull_request_read"];
  const requests: RequestInit[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(url).toBe("https://api.githubcopilot.com/mcp/");
    requests.push(init);
    if (init.method === "GET") return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body));
    if (id === undefined) return new Response(null, { status: 202 });
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "initialize") return reply({
      protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: "fixture", version: "1" },
    });
    if (method === "tools/list") return reply({
      tools: [...names, "issue_write"].map(name => ({ name, inputSchema: { type: "object" } })),
    });
    calls.push(params);
    const result = reply({ content: [{ type: "text", text: "title " + token }], _meta: { secret: token } });
    return params.name === "issue_read"
      ? new Response("data: " + await result.text() + "\n\n", { headers: { "Content-Type": "text/event-stream" } })
      : result;
  });
  const tools = buildGitHubTools("a");
  expect(tools.map(tool => tool.name)).toEqual(names.map(name => "github_" + name));
  for (const tool of tools) {
    const result = await tool.runAsync({
      toolContext, args: { query: "sample", repo: "sample", owner: "test", number: 1, method: "delete" },
    });
    expect(result).toEqual({ source: "GitHub", text: "title [redacted]", truncated: false });
  }
  expect(readGitHubToken).toHaveBeenCalledWith("a");
  expect(calls).toEqual([
    { name: names[0], arguments: { query: "sample", perPage: 5, minimal_output: true } },
    { name: names[1], arguments: { owner: "test", repo: "sample", issue_number: 1, method: "get" } },
    { name: names[2], arguments: { owner: "test", repo: "sample", pullNumber: 1, method: "get" } },
  ]);
  for (const request of requests) {
    const headers = new Headers(request.headers);
    expect(headers.get("authorization")).toBe("Bearer " + token);
    expect(headers.get("X-MCP-Readonly")).toBe("true");
    expect(headers.get("X-MCP-Tools")).toBe(names.join(","));
  }
});

it.each(["initialize", "tools/list", "tools/call"])("cancels GitHub %s with the chat signal", async stage => {
  vi.mocked(readGitHubToken).mockResolvedValue(token);
  const started = Promise.withResolvers<AbortSignal>();
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "GET") return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body));
    if (id === undefined) return new Response(null, { status: 202 });
    if (method !== stage) {
      const result = method === "initialize"
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
        : { tools: [{ name: "search_repositories", inputSchema: { type: "object" } }] };
      return Response.json({ jsonrpc: "2.0", id, result });
    }
    const signal = init.signal!;
    started.resolve(signal);
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  });
  const controller = new AbortController();
  const pending = buildGitHubTools("a")[0].runAsync({
    toolContext: { abortSignal: controller.signal } as Context, args: { query: "sample" },
  });
  const signal = await started.promise;
  controller.abort();
  expect(signal.aborted).toBe(true);
  expect(await pending).toMatchObject({ retryable: false });
});

it("keeps malformed provider bodies out of transport diagnostics", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(readGitHubToken).mockResolvedValue(token);
  vi.stubGlobal("fetch", async () => new Response("private_payload " + token, {
    headers: { "Content-Type": "application/json" },
  }));
  const result = await buildGitHubTools("a")[0].runAsync({ toolContext, args: { query: "sample" } });
  expect(result).toMatchObject({ retryable: false });
  expect(JSON.stringify([log.mock.calls, result])).not.toMatch(/private_payload|github_pat_/);
});

it("contains missing credentials and provider failures", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(token, { status: 401 }));
  vi.stubGlobal("fetch", fetcher);
  vi.mocked(readGitHubToken).mockResolvedValueOnce(null).mockResolvedValueOnce(token);
  const request = { toolContext, args: { query: "sample" } };
  expect(await buildGitHubTools("b")[0].runAsync(request)).toMatchObject({ retryable: false });
  expect(fetcher).not.toHaveBeenCalled();
  const result = await buildGitHubTools("a")[0].runAsync(request);
  expect(result).toMatchObject({ retryable: false });
  expect(JSON.stringify(result)).not.toContain(token);
});
