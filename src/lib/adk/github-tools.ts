import "server-only";

import { FunctionTool } from "@google/adk";
import { MCPToolset } from "@google/adk/tools/mcp";
import { Type, type Schema } from "@google/genai";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/sdk/types.js";
import { EventSourceParserStream } from "eventsource-parser/stream";
import { readGitHubToken } from "../github-connection";

const endpoint = "https://api.githubcopilot.com/mcp/";
const operations = ["search_repositories", "issue_read", "pull_request_read"] as const;
type Operation = typeof operations[number];

const lookup: Schema = {
  type: Type.OBJECT,
  properties: {
    owner: { type: Type.STRING },
    repo: { type: Type.STRING },
    number: { type: Type.INTEGER },
  },
  required: ["owner", "repo", "number"],
};

function argumentsFor(operation: Operation, input: unknown) {
  if (!input || typeof input !== "object") return;
  const { query, owner, repo, number } = input as Record<string, unknown>;
  if (operation === "search_repositories") {
    if (typeof query === "string" && query.trim() && query.length <= 256) {
      return { query: query.trim(), perPage: 5, minimal_output: true };
    }
    return;
  }
  if (typeof owner !== "string" || !/^[a-zA-Z0-9-]{1,100}$/.test(owner) ||
      typeof repo !== "string" || !/^[a-zA-Z0-9_.-]{1,100}$/.test(repo) ||
      typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) return;
  const field = operation === "issue_read" ? "issue_number" : "pullNumber";
  return { owner, repo, method: "get", [field]: number };
}

// ADK logs transport parse errors, which can contain fragments of malformed bodies.
// Check envelopes before forwarding them to the SDK, preserving streaming responses.
async function checkedResponse(response: Response) {
  if (response.status === 202 || response.status === 204) return response;
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type === "application/json") {
    const data = await response.json();
    JSONRPCMessageSchema.parse(data);
    return Response.json(data, { headers: response.headers });
  }
  if (type !== "text/event-stream" || !response.body) throw new Error("Unexpected GitHub response");
  const stream = response.body.pipeThrough(new TextDecoderStream())
    .pipeThrough(new EventSourceParserStream({ maxBufferSize: 2_000_000 }))
    .pipeThrough(new TransformStream({
      transform(event, controller) {
        if (event.event && event.event !== "message") return;
        try {
          const data = JSON.parse(event.data);
          JSONRPCMessageSchema.parse(data);
          const id = event.id ? "id: " + event.id + "\n" : "";
          controller.enqueue(id + "data: " + JSON.stringify(data) + "\n\n");
        } catch {
          controller.error(new Error("Invalid GitHub event"));
        }
      },
    })).pipeThrough(new TextEncoderStream());
  return new Response(stream, { headers: response.headers });
}

function githubToolset(token: string, signal: AbortSignal) {
  return new MCPToolset({
    type: "StreamableHTTPConnectionParams",
    url: endpoint,
    transportOptions: {
      requestInit: {
        headers: {
          Authorization: "Bearer " + token,
          "X-MCP-Readonly": "true",
          "X-MCP-Tools": operations.join(","),
        },
      },
      // ADK opens separate sessions for discovery and calls. Cover both handshakes.
      fetch: async (url, init) => {
        if (String(url) !== endpoint) throw new Error("Unexpected GitHub endpoint");
        try {
          const response = await fetch(endpoint, {
            ...init, cache: "no-store", redirect: "error",
            signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
          });
          if (init?.method === "GET" && response.status === 405) return response;
          if (response.ok) return await checkedResponse(response);
          await response.body?.cancel();
        } catch {
          // The transport logs errors. Discard provider bodies and network diagnostics.
        }
        throw new Error("GitHub request failed");
      },
    },
  }, operations.map(name => "github_" + name), "github");
}

function safeResult(result: unknown, token: string) {
  const { content, isError } = result as { content?: unknown; isError?: boolean };
  if (isError || !Array.isArray(content)) throw new Error("GitHub lookup failed");
  const text = content.filter(part => part?.type === "text" && typeof part.text === "string")
    .map(part => part.text).join("\n").replaceAll(token, "[redacted]");
  if (!text.trim()) throw new Error("Empty GitHub result");
  return { source: "GitHub", text: text.slice(0, 8000), truncated: text.length > 8000 };
}

export function buildGitHubTools(userId: string, client?: AbortSignal) {
  return operations.map(operation => new FunctionTool({
    name: "github_" + operation,
    description: operation === "search_repositories"
      ? "Search GitHub repositories using a repository name or GitHub search query."
      : "Get a GitHub " + (operation === "issue_read" ? "issue" : "pull request") + " by owner, repo and number.",
    parameters: operation === "search_repositories"
      ? { type: Type.OBJECT, properties: { query: { type: Type.STRING } }, required: ["query"] } as Schema
      : lookup,
    execute: async (input, context) => {
      const args = argumentsFor(operation, input);
      if (!context || !args) return { error: "Invalid GitHub lookup.", retryable: false };
      const signals = [AbortSignal.timeout(12_000)];
      if (context.abortSignal) signals.push(context.abortSignal);
      if (client) signals.push(client);
      const signal = AbortSignal.any(signals);
      let tools: MCPToolset | undefined;
      const run = async () => {
        signal.throwIfAborted();
        const token = await readGitHubToken(userId);
        signal.throwIfAborted();
        if (!token) return { error: "Connect GitHub in Manage Accounts.", retryable: false };
        tools = githubToolset(token, signal);
        const tool = (await tools.getTools()).find(item => item.name === "github_" + operation);
        signal.throwIfAborted();
        if (!tool) throw new Error("Missing GitHub tool");
        return safeResult(await tool.runAsync({ args, toolContext: context }), token);
      };
      // Bound SDK waits even when the server leaves a stream open without a reply.
      const cancelled = Promise.withResolvers<never>();
      const abort = () => cancelled.reject(new Error("GitHub request stopped"));
      signal.addEventListener("abort", abort, { once: true });
      try {
        return await Promise.race([run(), cancelled.promise]);
      } catch {
        return { error: "GitHub lookup unavailable. Check the connection and repository access.", retryable: false };
      } finally {
        signal.removeEventListener("abort", abort);
        await tools?.close();
      }
    },
  }));
}
