import "server-only";

import { FunctionTool } from "@google/adk";
import { Type, type Schema } from "@google/genai";
import {
  googleBroker,
  GoogleApiError,
  GoogleAuthorizationError,
  issueGoogleCapability,
  verifyGoogleCapability,
  type GoogleApiErrorCategory,
  type GoogleReadOperation,
} from "../google-api";

const MAX_SEARCH_RESULTS = 20;
const MAX_TEXT_CHARS = 4_000;
const MAX_DOC_CHARS = 8_000;
const GMAIL_METADATA_CONCURRENCY = 5;
const ALLOWED_DOC_EXPORT_MIME_TYPES = new Set([
  "text/plain",
  "text/html",
  "text/markdown",
  "text/csv",
]);
const RFC3339_WITH_ZONE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export interface ReadToolContext {
  userId: string;
  selectedLabels: string[];
}

function sanitizeToolName(label: string, operation: string): string {
  const safeLabel = label.toLowerCase().replace(/[^a-z0-9]/g, "_");
  const safeOp = operation.replace(/\./g, "_");
  return `${safeLabel}_${safeOp}`;
}

export interface ReadToolErrorResult {
  error: string;
  code: string;
  account: string;
  operation: GoogleReadOperation;
  retryable: boolean;
  category?: GoogleApiErrorCategory;
  status?: number;
  retryAfterMs?: number;
}

function formatGoogleApiReadError(label: string, error: GoogleApiError): string {
  switch (error.category) {
    case "NOT_FOUND":
      return `The requested resource was not found in the '${label}' account.`;
    case "UPSTREAM_AUTH":
      return `Google rejected the access credential for the '${label}' account.`;
    case "UPSTREAM_PERMISSION":
      return `Google denied permission for this resource in the '${label}' account.`;
    case "RATE_LIMITED":
      return `Google API rate limit exceeded for the '${label}' account.`;
    case "TIMEOUT":
      return `The Google API request for the '${label}' account timed out.`;
    case "NETWORK_ERROR":
      return `A network error occurred while contacting Google for the '${label}' account.`;
    case "INVALID_RESPONSE":
      return `Google returned an invalid response for the '${label}' account.`;
    case "UPSTREAM_ERROR":
      return `Google service returned an error for the '${label}' account.`;
  }
}

function formatReadToolError(
  label: string,
  operation: GoogleReadOperation,
  error: GoogleAuthorizationError | GoogleApiError,
): ReadToolErrorResult {
  if (error instanceof GoogleAuthorizationError) {
    const message =
      error.code === "RECONNECT_REQUIRED"
        ? `The '${label}' Google account is unavailable and must be reconnected.`
        : error.code === "SCOPE_REQUIRED"
        ? `The '${label}' Google account is missing the required permission for ${operation}.`
        : error.message;
    return {
      error: message,
      code: error.code,
      account: label,
      operation,
      retryable: false,
    };
  }

  return {
    error: formatGoogleApiReadError(label, error),
    code: error.code,
    category: error.category,
    account: label,
    operation,
    retryable: error.retryable,
    ...(error.status !== undefined ? { status: error.status } : {}),
    ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
  };
}

async function executeWithReadCapability<T>(
  userId: string,
  label: string,
  operation: GoogleReadOperation,
  fn: (expectedAccountId: string) => Promise<T>,
): Promise<T | ReadToolErrorResult> {
  try {
    const token = await issueGoogleCapability(userId, label, [operation]);
    const verified = await verifyGoogleCapability(token, userId, label, operation);
    return await fn(verified.accountId);
  } catch (error) {
    if (error instanceof GoogleAuthorizationError || error instanceof GoogleApiError) {
      return formatReadToolError(label, operation, error);
    }
    throw error;
  }
}

function invalidInputError(
  label: string,
  operation: GoogleReadOperation,
  message: string,
): ReadToolErrorResult {
  return {
    error: message,
    code: "INVALID_INPUT",
    account: label,
    operation,
    retryable: false,
  };
}

function isValidRfc3339WithZone(value: string): boolean {
  if (!RFC3339_WITH_ZONE_RE.test(value)) return false;
  // Extract date components and validate calendar boundaries explicitly.
  // Date.parse() alone is unreliable: V8 silently rolls over impossible dates
  // like 2026-02-30 → 2026-03-02 instead of returning NaN.
  const year  = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day   = Number(value.slice(8, 10));
  if (month < 1 || month > 12) return false;
  const daysInMonth = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || (year % 400 === 0);
  const maxDay = month === 2 && isLeap ? 29 : daysInMonth[month];
  if (day < 1 || day > maxDay) return false;
  return Number.isFinite(Date.parse(value));
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let nextIndex = 0;

  const worker = async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      try {
        results[idx] = { status: "fulfilled", value: await fn(items[idx]) };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  };

  const workerCount = Math.min(Math.max(concurrency, 1), items.length);
  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

function extractPlainTextBody(payload: Record<string, unknown> | undefined): string {
  if (!payload) return "";

  // Only process explicitly-identified text/plain parts.
  // Never treat a missing mimeType as text/plain.
  const mimeType = typeof payload.mimeType === "string" ? payload.mimeType.toLowerCase() : null;

  if (mimeType === "text/plain") {
    // Exclude attachments: reject parts that carry a filename.
    const filename = typeof payload.filename === "string" ? payload.filename.trim() : "";
    if (filename) return "";

    // Exclude parts whose Content-Disposition header marks them as attachments.
    const headers = Array.isArray(payload.headers)
      ? (payload.headers as Array<{ name?: string; value?: string }>)
      : [];
    const disposition = headers
      .find((h) => h.name?.toLowerCase() === "content-disposition")
      ?.value?.toLowerCase() ?? "";
    if (disposition.startsWith("attachment")) return "";

    const body = payload.body as Record<string, unknown> | undefined;
    const data = typeof body?.data === "string" ? body.data : "";
    if (data) {
      try {
        return Buffer.from(data, "base64url").toString("utf-8").slice(0, MAX_TEXT_CHARS);
      } catch {
        return "";
      }
    }
  }

  // Recurse into multipart/* containers (mixed, alternative, related, etc.)
  if (Array.isArray(payload.parts)) {
    for (const part of payload.parts) {
      if (!part || typeof part !== "object") continue;
      const text = extractPlainTextBody(part as Record<string, unknown>);
      if (text) return text;
    }
  }

  return "";
}

function sanitizeGmailMessage(msg: unknown): Record<string, unknown> {
  if (!msg || typeof msg !== "object") return {};
  const record = msg as Record<string, unknown>;
  const payload = record.payload as Record<string, unknown> | undefined;
  const headers = Array.isArray(payload?.headers)
    ? (payload.headers as Array<{ name?: string; value?: string }>)
    : [];

  const findHeader = (name: string) =>
    headers.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? "";

  const snippet = typeof record.snippet === "string" ? record.snippet.slice(0, MAX_TEXT_CHARS) : "";
  const body = extractPlainTextBody(payload);

  return {
    id: record.id,
    threadId: record.threadId,
    subject: findHeader("subject"),
    from: findHeader("from"),
    to: findHeader("to"),
    date: findHeader("date"),
    snippet,
    ...(body ? { body } : {}),
  };
}

export function buildReadTools(ctx: ReadToolContext): FunctionTool[] {
  const tools: FunctionTool[] = [];

  for (const label of ctx.selectedLabels) {
    const userId = ctx.userId;

    // 1. Gmail search
    tools.push(
      new FunctionTool({
        name: sanitizeToolName(label, "gmail.search"),
        description: `Find Gmail messages in the '${label}' account using Gmail search criteria (sender, recipient, subject, words, dates, labels, or read status). Returns message IDs along with subject, from, to, date, and snippet. Only call Gmail get if you need the full message body for a specific messageId.`,
        parameters: {
          type: Type.OBJECT,
          properties: {
            query: {
              type: Type.STRING,
              description: "Gmail search operators or terms used to find messages, e.g. 'from:alex@example.com after:2026/01/01'. Required; this is not a message ID.",
            },
            maxResults: {
              type: Type.INTEGER,
              description: "Maximum results to return (integer between 1 and 20, default 10).",
            },
          },
          required: ["query"],
        } as Schema,
        execute: async (rawInput: unknown, toolContext?: { abortSignal?: AbortSignal }) => {
          const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<string, unknown>;
          const query = String(input.query ?? "").trim();
          if (!query) {
            return invalidInputError(label, "gmail.search", "Query cannot be empty.");
          }
          const num = Number(input.maxResults ?? 10);
          const maxResults = Math.min(Math.max(Number.isFinite(num) ? Math.trunc(num) : 10, 1), MAX_SEARCH_RESULTS);
          const signal = toolContext?.abortSignal;

          return executeWithReadCapability(userId, label, "gmail.search", async (expectedAccountId) => {
            const raw = await googleBroker.searchGmail(userId, label, query, maxResults, expectedAccountId, ...(signal ? [signal] : []));
            if (raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).messages)) {
              const list = ((raw as Record<string, unknown>).messages as Array<Record<string, unknown>>).slice(0, maxResults);
              const fetchMetadata = typeof googleBroker.getGmailMessageMetadata === "function"
                ? googleBroker.getGmailMessageMetadata
                : null;

              if (!fetchMetadata || list.length === 0) {
                return { messages: list };
              }

              const settled = await mapWithConcurrency(list, GMAIL_METADATA_CONCURRENCY, async (item) => {
                const id = typeof item.id === "string" ? item.id.trim() : "";
                if (!id) return item;
                const detail = await fetchMetadata(userId, label, id, expectedAccountId, ...(signal ? [signal] : []));
                if (!detail || typeof detail !== "object") return item;
                const sanitized = sanitizeGmailMessage(detail);
                return {
                  id: sanitized.id ?? item.id,
                  ...(sanitized.threadId ?? item.threadId ? { threadId: sanitized.threadId ?? item.threadId } : {}),
                  ...(sanitized.subject !== undefined ? { subject: sanitized.subject } : {}),
                  ...(sanitized.from !== undefined ? { from: sanitized.from } : {}),
                  ...(sanitized.to !== undefined ? { to: sanitized.to } : {}),
                  ...(sanitized.date !== undefined ? { date: sanitized.date } : {}),
                  ...(sanitized.snippet !== undefined ? { snippet: sanitized.snippet } : {}),
                };
              });

              if (signal?.aborted) {
                throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
              }

              const messages = list.map((item, idx) => {
                const res = settled[idx];
                if (res?.status === "fulfilled") return res.value;
                // Re-throw account-level errors — auth, permission, and rate-limit
                // failures affect the whole account and must not be silently swallowed.
                // Individual unavailable messages (e.g. 404) fall back gracefully.
                if (res?.status === "rejected") {
                  const reason = res.reason;
                  if (reason instanceof GoogleAuthorizationError) throw reason;
                  if (reason instanceof GoogleApiError &&
                      (reason.category === "UPSTREAM_AUTH" ||
                       reason.category === "UPSTREAM_PERMISSION" ||
                       reason.category === "RATE_LIMITED")) {
                    throw reason;
                  }
                }
                return item;
              });
              return { messages };
            }
            return raw;
          });
        },
      }),
    );

    // 2. Gmail get
    tools.push(
      new FunctionTool({
        name: sanitizeToolName(label, "gmail.get"),
        description: `Retrieve full details and plain-text body of one already-known Gmail message by its exact messageId from the '${label}' account. Use only after Gmail search or when the user supplied the exact ID. Do not pass search criteria here.`,
        parameters: {
          type: Type.OBJECT,
          properties: {
            messageId: {
              type: Type.STRING,
              description: "Exact Gmail message ID from a previous result or user input (no spaces); do not put search criteria here.",
            },
          },
          required: ["messageId"],
        } as Schema,
        execute: async (rawInput: unknown, toolContext?: { abortSignal?: AbortSignal }) => {
          const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<string, unknown>;
          const messageId = String(input.messageId ?? "").trim();
          if (!messageId) {
            return invalidInputError(label, "gmail.get", "messageId cannot be empty.");
          }
          if (/\s/.test(messageId)) {
            return invalidInputError(label, "gmail.get", "Invalid messageId format. Pass an exact Gmail message ID (no spaces); use Gmail search to find messages by criteria.");
          }
          const signal = toolContext?.abortSignal;

          return executeWithReadCapability(userId, label, "gmail.get", async (expectedAccountId) => {
            const raw = await googleBroker.getGmailMessage(userId, label, messageId, expectedAccountId, ...(signal ? [signal] : []));
            return sanitizeGmailMessage(raw);
          });
        },
      }),
    );

    // 3. Calendar list
    tools.push(
      new FunctionTool({
        name: sanitizeToolName(label, "calendar.list"),
        description: `Find calendar events in a time range in the '${label}' account. Use for schedules, date ranges, meetings, or finding events by time. Returns event summaries, start/end times, location, and IDs. To retrieve full details for a known event ID, use Calendar get.`,
        parameters: {
          type: Type.OBJECT,
          properties: {
            calendarId: {
              type: Type.STRING,
              description: "Calendar identifier, defaults to 'primary'.",
            },
            timeMin: {
              type: Type.STRING,
              description: "Inclusive start of the requested time range in RFC3339 with timezone offset or 'Z' (e.g. '2026-11-14T00:00:00-05:00').",
            },
            timeMax: {
              type: Type.STRING,
              description: "Exclusive end of the requested time range in RFC3339 with timezone offset or 'Z' (must be after timeMin).",
            },
          },
        } as Schema,
        execute: async (rawInput: unknown, toolContext?: { abortSignal?: AbortSignal }) => {
          const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<string, unknown>;
          const calendarId = typeof input.calendarId === "string" && input.calendarId.trim() ? input.calendarId.trim() : "primary";
          const timeMin = typeof input.timeMin === "string" && input.timeMin.trim() ? input.timeMin.trim() : undefined;
          const timeMax = typeof input.timeMax === "string" && input.timeMax.trim() ? input.timeMax.trim() : undefined;

          if (timeMin && !isValidRfc3339WithZone(timeMin)) {
            return invalidInputError(label, "calendar.list", "timeMin must be an RFC3339 timestamp with timezone offset or 'Z' (e.g. '2026-11-14T00:00:00-05:00').");
          }
          if (timeMax && !isValidRfc3339WithZone(timeMax)) {
            return invalidInputError(label, "calendar.list", "timeMax must be an RFC3339 timestamp with timezone offset or 'Z' (e.g. '2026-11-14T23:59:59-05:00').");
          }
          if (timeMin && timeMax && Date.parse(timeMin) >= Date.parse(timeMax)) {
            return invalidInputError(label, "calendar.list", "timeMin must be strictly earlier than timeMax.");
          }

          const signal = toolContext?.abortSignal;

          return executeWithReadCapability(userId, label, "calendar.list", async (expectedAccountId) => {
            const raw = await googleBroker.listCalendarEvents(userId, label, calendarId, timeMin, timeMax, expectedAccountId, ...(signal ? [signal] : []));
            if (raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).items)) {
              const items = (raw as Record<string, unknown>).items as Array<Record<string, unknown>>;
              return {
                events: items.slice(0, MAX_SEARCH_RESULTS).map((ev) => ({
                  id: ev.id,
                  summary: ev.summary,
                  start: ev.start,
                  end: ev.end,
                  ...(typeof ev.location === "string" && ev.location ? { location: ev.location } : {}),
                  status: ev.status,
                })),
              };
            }
            return raw;
          });
        },
      }),
    );

    // 4. Calendar get
    tools.push(
      new FunctionTool({
        name: sanitizeToolName(label, "calendar.get"),
        description: `Retrieve details of one already-known calendar event by exact eventId from the '${label}' account. Use an ID from Calendar list or the user. This does not find events by date, title, or attendee; use Calendar list for that.`,
        parameters: {
          type: Type.OBJECT,
          properties: {
            eventId: {
              type: Type.STRING,
              description: "Exact event ID from a prior Calendar list result or user input (no spaces); not a title or search query.",
            },
            calendarId: {
              type: Type.STRING,
              description: "Calendar identifier, defaults to 'primary'.",
            },
          },
          required: ["eventId"],
        } as Schema,
        execute: async (rawInput: unknown, toolContext?: { abortSignal?: AbortSignal }) => {
          const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<string, unknown>;
          const eventId = String(input.eventId ?? "").trim();
          if (!eventId) {
            return invalidInputError(label, "calendar.get", "eventId cannot be empty.");
          }
          if (/\s/.test(eventId)) {
            return invalidInputError(label, "calendar.get", "Invalid eventId format. Pass an exact event ID (no spaces); use Calendar list to find events by time range.");
          }
          const calendarId = typeof input.calendarId === "string" && input.calendarId.trim() ? input.calendarId.trim() : "primary";
          const signal = toolContext?.abortSignal;

          return executeWithReadCapability(userId, label, "calendar.get", async (expectedAccountId) => {
            const ev = (await googleBroker.getCalendarEvent(userId, label, eventId, calendarId, expectedAccountId, ...(signal ? [signal] : []))) as Record<string, unknown>;
            if (!ev || typeof ev !== "object") return {};
            return {
              id: ev.id,
              summary: ev.summary,
              description: typeof ev.description === "string" ? ev.description.slice(0, MAX_TEXT_CHARS) : undefined,
              start: ev.start,
              end: ev.end,
              location: ev.location,
              status: ev.status,
            };
          });
        },
      }),
    );

    // 5. Docs search
    tools.push(
      new FunctionTool({
        name: sanitizeToolName(label, "docs.search"),
        description: `Find Google Docs by name in Google Drive for the '${label}' account (Google Docs only; non-Doc Drive files are not supported). Defaults to matchMode 'auto', which tries exact title match first and automatically falls back to partial match in one step. Use the unique result's documentId for Docs get, export, or an insert proposal. If multiple results match, ask the user to choose using title, modified date, and account label.`,
        parameters: {
          type: Type.OBJECT,
          properties: {
            name: { type: Type.STRING, description: "Document name or distinctive title text, not a document ID." },
            matchMode: {
              type: Type.STRING,
              enum: ["auto", "exact", "partial"],
              description: "Search mode: 'auto' (default, tries exact then partial if empty), 'exact', or 'partial'.",
            },
            pageToken: { type: Type.STRING, description: "Optional Drive page token to continue an 'exact' or 'partial' search." },
          },
          required: ["name"],
        } as Schema,
        execute: async (rawInput: unknown, toolContext?: { abortSignal?: AbortSignal }) => {
          const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<string, unknown>;
          const name = typeof input.name === "string" ? input.name.trim() : "";
          const rawMode = input.matchMode === undefined ? "auto" : input.matchMode;
          const matchMode = rawMode === "auto" || rawMode === "exact" || rawMode === "partial" ? rawMode : null;
          const pageToken = typeof input.pageToken === "string" && input.pageToken.trim() ? input.pageToken.trim() : undefined;
          if (!name || !matchMode) {
            return invalidInputError(label, "docs.search", "A non-empty name and valid matchMode ('auto', 'exact', or 'partial') are required.");
          }
          const signal = toolContext?.abortSignal;
          const mapFiles = (raw: unknown) => {
            const result = raw && typeof raw === "object" ? raw as { files?: unknown[]; nextPageToken?: unknown } : {};
            const files = Array.isArray(result.files) ? result.files.slice(0, 10).flatMap((file) => {
              if (!file || typeof file !== "object") return [];
              const record = file as Record<string, unknown>;
              if (typeof record.id !== "string" || typeof record.name !== "string" || record.mimeType !== "application/vnd.google-apps.document") return [];
              return [{ documentId: record.id, name: record.name, mimeType: record.mimeType, modifiedTime: typeof record.modifiedTime === "string" ? record.modifiedTime : undefined, webViewLink: typeof record.webViewLink === "string" ? record.webViewLink : undefined, account: label }];
            }) : [];
            return { files, ...(typeof result.nextPageToken === "string" ? { nextPageToken: result.nextPageToken } : {}) };
          };

          return executeWithReadCapability(userId, label, "docs.search", async (expectedAccountId) => {
            if (matchMode === "auto") {
              const exactRaw = await googleBroker.searchDocuments(userId, label, name, "exact", pageToken, expectedAccountId, ...(signal ? [signal] : []));
              const exactMapped = mapFiles(exactRaw);
              if (exactMapped.files.length > 0 || pageToken) {
                return { ...exactMapped, matchModeUsed: "exact" as const };
              }
              const partialRaw = await googleBroker.searchDocuments(userId, label, name, "partial", undefined, expectedAccountId, ...(signal ? [signal] : []));
              const partialMapped = mapFiles(partialRaw);
              return { ...partialMapped, matchModeUsed: "partial" as const };
            }

            const raw = await googleBroker.searchDocuments(userId, label, name, matchMode, pageToken, expectedAccountId, ...(signal ? [signal] : []));
            return mapFiles(raw);
          });
        },
      }),
    );

    // 6. Docs get
    tools.push(
      new FunctionTool({
        name: sanitizeToolName(label, "docs.get"),
        description: `Retrieve metadata (title, revisionId) for an identified Google Doc by known documentId in the '${label}' account. This returns metadata only, not document text. Use Docs export to read text content; use Docs search to discover a document by name.`,
        parameters: {
          type: Type.OBJECT,
          properties: {
            documentId: {
              type: Type.STRING,
              description: "Exact Google Docs document ID already known from the user or Docs search (no spaces); not a title or search query.",
            },
          },
          required: ["documentId"],
        } as Schema,
        execute: async (rawInput: unknown, toolContext?: { abortSignal?: AbortSignal }) => {
          const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<string, unknown>;
          const documentId = String(input.documentId ?? "").trim();
          if (!documentId) {
            return invalidInputError(label, "docs.get", "documentId cannot be empty.");
          }
          if (/\s/.test(documentId)) {
            return invalidInputError(label, "docs.get", "Invalid documentId format. Pass an exact Google Docs ID (no spaces); use Docs search to find a document by name.");
          }
          const signal = toolContext?.abortSignal;

          return executeWithReadCapability(userId, label, "docs.get", async (expectedAccountId) => {
            const doc = (await googleBroker.getDocument(userId, label, documentId, expectedAccountId, ...(signal ? [signal] : []))) as Record<string, unknown>;
            if (!doc || typeof doc !== "object") return {};
            return {
              documentId: doc.documentId,
              title: doc.title,
              revisionId: doc.revisionId,
            };
          });
        },
      }),
    );

    // 7. Docs export
    tools.push(
      new FunctionTool({
        name: sanitizeToolName(label, "docs.export"),
        description: `Export readable text from an identified Google Doc in the '${label}' account by known documentId. Use this when the user asks to read, quote, or summarize document contents. Locate by name with Docs search first when documentId is unknown.`,
        parameters: {
          type: Type.OBJECT,
          properties: {
            documentId: {
              type: Type.STRING,
              description: "Exact Google Docs document ID already known from the user or Docs search (no spaces); not a title or search query.",
            },
            mimeType: {
              type: Type.STRING,
              enum: ["text/plain", "text/html", "text/markdown", "text/csv"],
              description: "Requested export MIME type; defaults to 'text/plain' for readable text.",
            },
          },
          required: ["documentId"],
        } as Schema,
        execute: async (rawInput: unknown, toolContext?: { abortSignal?: AbortSignal }) => {
          const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<string, unknown>;
          const documentId = String(input.documentId ?? "").trim();
          if (!documentId) {
            return invalidInputError(label, "docs.export", "documentId cannot be empty.");
          }
          if (/\s/.test(documentId)) {
            return invalidInputError(label, "docs.export", "Invalid documentId format. Pass an exact Google Docs ID (no spaces); use Docs search to find a document by name.");
          }
          const rawMime = typeof input.mimeType === "string" && input.mimeType.trim() ? input.mimeType.trim() : "text/plain";
          if (!ALLOWED_DOC_EXPORT_MIME_TYPES.has(rawMime)) {
            return invalidInputError(label, "docs.export", "Unsupported mimeType. Use 'text/plain', 'text/html', 'text/markdown', or 'text/csv'.");
          }
          const mimeType = rawMime;
          const signal = toolContext?.abortSignal;

          return executeWithReadCapability(userId, label, "docs.export", async (expectedAccountId) => {
            const text = await googleBroker.exportDocument(userId, label, documentId, mimeType, expectedAccountId, ...(signal ? [signal] : []));
            const str = typeof text === "string" ? text : "";
            return {
              documentId,
              content: str.slice(0, MAX_DOC_CHARS),
              truncated: str.length > MAX_DOC_CHARS,
            };
          });
        },
      }),
    );
  }

  return tools;
}
