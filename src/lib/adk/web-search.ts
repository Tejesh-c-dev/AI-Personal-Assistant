import "server-only";

import { FunctionTool } from "@google/adk";
import { Type, type Schema } from "@google/genai";

const unavailable = { error: "Web search is currently unavailable.", retryable: false };

// Authorize a complete, standalone command before the model chooses any arguments.
// Keep the vocabulary closed. Free-form names, extra clauses, and unsupported
// languages require a fresh public request. No token is removed to make it fit.
const publicTopics = [
  /^(?:latest |today's )?(?:public |world |local |technology |science |sports |business )?news$/i,
  /^(?:NASA|space exploration|climate change|solar eclipse|artificial intelligence|OpenAI|Google|Apple|Microsoft|Android|Python|TypeScript|Next\.js)(?: news| updates| releases| documentation)?$/i,
  /^(?:password managers?|ISO dates?|ISO 8601|iPhone(?: [1-9]\d?)?|F1|Formula 1|Route 66)(?: comparison| reviews| news| schedule| results| prices)?$/i,
  /^(?:19\d{2}|20\d{2}|\d{1,2})$/,
];

const publicCities = new Set([
  "amsterdam", "austin", "bangalore", "beijing", "berlin", "boston", "chicago", "delhi",
  "dubai", "hyderabad", "london", "los angeles", "madrid", "mumbai", "new york", "paris",
  "rome", "san francisco", "seattle", "singapore", "sydney", "tokyo", "toronto",
]);

function publicSearchPhrase(message: string): string | undefined {
  const command = /^(?:please )?(?:search(?: the web)?(?: for)?|look up) ([a-z0-9 .'-]{1,100}?)[.?!]?$/i.exec(message.trim());
  if (!command) return;
  const phrase = command[1];
  if (publicTopics.some((topic) => topic.test(phrase))) return phrase;
  const local = /^(?:private schools?|weather|news) in ([a-z ]+)$/i.exec(phrase);
  const weather = /^(?:(?:19|20)\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]) )?([a-z ]+) weather(?: today| tomorrow)?$/i.exec(phrase);
  const city = local?.[1] ?? weather?.[1];
  if (city && publicCities.has(city.toLowerCase())) return phrase;
}

export function buildWebSearch(message: string, signal?: AbortSignal) {
  // One request-scoped tool per turn. A rejected call cannot be retried with
  // different fragments, including by subsequent model steps in this run.
  const authorized = publicSearchPhrase(message);
  let blocked = false;
  return new FunctionTool({
    name: "web_search",
    description: "Search the public web. Use only a standalone search command. Copy the complete public phrase after the command verbatim. Never include private details.",
    parameters: {
      type: Type.OBJECT,
      properties: { query: { type: Type.STRING } },
      required: ["query"],
    } as Schema,
    execute: async (input: unknown, context?: { abortSignal?: AbortSignal }) => {
      const raw = (input as { query?: unknown } | null)?.query;
      const query = typeof raw === "string" ? raw.trim() : "";
      // Prevent the model from forwarding history or private tool output.
      if (blocked || !authorized || query !== authorized) {
        blocked = true;
        return { error: "Ask the user for a standalone public search in a new message, for example 'Search Berlin weather'.", retryable: false };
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
          body: JSON.stringify({ query: authorized, max_results: 5 }),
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
