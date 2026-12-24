import "server-only";

import { FunctionTool } from "@google/adk";
import { Type, type Schema } from "@google/genai";

const unavailable = { error: "Web search is currently unavailable.", retryable: false };

export function buildWebSearch(message: string, signal?: AbortSignal) {
  return new FunctionTool({
    name: "web_search",
    description: "Search the public web. Copy a short public phrase verbatim from the current user message. Never include private details.",
    parameters: {
      type: Type.OBJECT,
      properties: { query: { type: Type.STRING } },
      required: ["query"],
    } as Schema,
    execute: async (input: unknown, context?: { abortSignal?: AbortSignal }) => {
      const raw = (input as { query?: unknown } | null)?.query;
      const query = typeof raw === "string" ? raw.trim() : "";
      // Prevent the model from forwarding history or private tool output.
      if (!query || query.length > 400 || !message.includes(query) || /[@\r\n]|Bearer\s|tvly-/i.test(query)) {
        return { error: "Use a short public search phrase from this message.", retryable: false };
      }
      const key = process.env.TAVILY_API_KEY?.trim();
      if (!key) return unavailable;
      const signals = [AbortSignal.timeout(10_000)];
      if (signal) signals.push(signal);
      if (context?.abortSignal) signals.push(context.abortSignal);
      const combined = AbortSignal.any(signals);
      try {
        combined.throwIfAborted();
        const response = await fetch("https://api.tavily.com/search", {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
          body: JSON.stringify({ query, max_results: 5 }),
          signal: combined,
          redirect: "error",
          cache: "no-store",
        });
        if (!response.ok) return unavailable;
        const data = await response.json();
        if (!Array.isArray(data?.results)) return unavailable;
        const results = data.results.slice(0, 5).flatMap((item: unknown) => {
          const result = item as Record<string, unknown> | null;
          if (typeof result?.url !== "string" || result.url.length > 2048 ||
              typeof result.title !== "string" || typeof result.content !== "string") return [];
          const url = URL.parse(result.url);
          if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) return [];
          return [{ title: result.title.slice(0, 200), url: url.href, snippet: result.content.slice(0, 1000) }];
        });
        return { results };
      } catch {
        signal?.throwIfAborted();
        context?.abortSignal?.throwIfAborted();
        return unavailable;
      }
    },
  });
}
