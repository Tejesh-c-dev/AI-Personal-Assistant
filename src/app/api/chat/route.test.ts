import { afterEach, describe, expect, it, vi } from "vitest";
import { createEvent } from "@google/adk";

vi.mock("server-only", () => ({}));
vi.mock("../../../lib/auth", () => ({
  getCurrentUser: vi.fn().mockResolvedValue({ id: "user-1" }),
  listGoogleAccounts: vi.fn().mockResolvedValue([]),
  validateAccountLabel: (value: string) => {
    const normalized = value.trim().toLowerCase();
    if (!/^[a-z0-9 -]{1,50}$/.test(normalized)) throw new Error("INVALID_LABEL");
    if (normalized === "both") throw new Error("RESERVED_LABEL");
    return normalized;
  },
}));
vi.mock("../../../lib/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../lib/db")>(),
  getTransactionalDatabase: vi.fn(),
}));
vi.mock("../../../lib/conversations", () => ({
  appendMessage: vi.fn().mockResolvedValue({}),
  createConversation: vi.fn().mockResolvedValue({
    id: "00000000-0000-4000-8000-000000000001",
    sessionId: "00000000-0000-4000-8000-000000000002",
    title: "Check my emails",
    account: "personal",
  }),
  createConversationTitle: (value: string) => value.trim().slice(0, 80),
  findConversationBySessionId: vi.fn().mockResolvedValue(null),
  getConversationMessages: vi.fn().mockResolvedValue([]),
  isAccount: (value: unknown) => typeof value === "string" && (value === "both" || value === "personal" || value === "official" || (/^[a-z0-9 \-]{1,50}$/.test(value.trim().toLowerCase()) && value.trim().toLowerCase() !== "unknown")),
  isUuid: (value: unknown) => typeof value === "string" && value.length === 36,
  updateConversation: vi.fn().mockResolvedValue({
    id: "00000000-0000-4000-8000-000000000001",
    title: "Check my emails",
    account: "personal",
  }),
}));

const adkMocks = vi.hoisted(() => ({
  createRunner: vi.fn(),
  handleConfirmation: vi.fn(),
}));

vi.mock("../../../lib/adk/agent-runner", () => ({
  createRequestScopedRunner: adkMocks.createRunner,
}));
vi.mock("../../../lib/adk/confirmation-handler", () => ({
  parseConfirmationCommand: (msg: string) => {
    const match = /^\s*confirm\s+([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\s*$/i.exec(msg);
    return match ? match[1] : null;
  },
  handleConfirmation: adkMocks.handleConfirmation,
}));

import { getTransactionalDatabase } from "../../../lib/db";
import { POST } from "./route";
import * as auth from "../../../lib/auth";
import * as conversationRepository from "../../../lib/conversations";
import { ApprovalInvalidatedError, GoogleApiError, GoogleAuthorizationError, GoogleInputValidationError } from "../../../lib/google-api";

const originalFetch = globalThis.fetch;

function makeRequest(body: unknown, headers: Record<string, string> = {}) {
  if (body && typeof body === "object" && !Array.isArray(body) && !("timezone" in body)) body = { ...(body as Record<string, unknown>), timezone: "America/Los_Angeles" };
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function mockAssistant(text: string, partial = false) {
  adkMocks.createRunner.mockReturnValueOnce({
    runner: {
      async *runAsync() {
        yield createEvent({ partial, invocationId: "test", author: "personal_assistant", content: { role: "model", parts: [{ text }] } });
      },
    },
    sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
  });
}

afterEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "info").mockRestore();
  vi.spyOn(console, "warn").mockRestore();
  vi.spyOn(console, "error").mockRestore();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  globalThis.fetch = originalFetch;
});

describe("POST /api/chat", () => {
  it("rejects missing and invalid browser timezones before processing a chat request", async () => {
    const missing = await POST(makeRequest({ message: "Hello", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal", timezone: "" }));
    const invalid = await POST(makeRequest({ message: "Hello", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal", timezone: "Mars/Olympus" }));
    expect(missing.status).toBe(400);
    expect(invalid.status).toBe(400);
    expect(adkMocks.createRunner).not.toHaveBeenCalled();
  });

  it("returns 401 without a server session", async () => {
    vi.mocked(auth.getCurrentUser).mockResolvedValueOnce(null);

    const response = await POST(makeRequest({
      message: "Hello",
      sessionId: "00000000-0000-4000-8000-000000000002",
      account: "personal",
    }));

    expect(response.status).toBe(401);
  });

  it("logs successful requests with a server-generated correlated ID and no request content", async () => {
    vi.stubEnv("TAVILY_API_KEY", "synthetic-search-key");
    mockAssistant("Done");
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const syntheticPrompt = "synthetic private email subject";

    const response = await POST(makeRequest({
      message: syntheticPrompt,
      sessionId: "00000000-0000-4000-8000-000000000002",
      account: "personal",
    }, { "X-Request-ID": "caller-supplied-id" }));

    const requestId = response.headers.get("X-Request-ID");
    const events = info.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
    expect(response.status).toBe(200);
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(requestId).not.toBe("caller-supplied-id");
    expect(events).toContainEqual(expect.objectContaining({
      event: "chat.request.started",
      requestId,
      operation: "chat",
    }));
    expect(events).toContainEqual(expect.objectContaining({
      event: "chat.request.completed",
      requestId,
      outcome: "success",
      statusCode: 200,
    }));
    expect(JSON.stringify(events)).not.toContain(syntheticPrompt);
    expect(JSON.stringify(events)).not.toContain("synthetic-search-key");
  });

  it("logs failed requests with sanitized categories", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const response = await POST(makeRequest({
      message: "synthetic malformed request content",
      sessionId: "00000000-0000-4000-8000-000000000002",
      account: "personal",
      timezone: "Invalid/Timezone",
    }));
    const events = warn.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);

    expect(response.status).toBe(400);
    expect(events).toContainEqual(expect.objectContaining({
      event: "chat.request.completed",
      requestId: response.headers.get("X-Request-ID"),
      outcome: "failure",
      errorCategory: "invalid_request",
    }));
    expect(JSON.stringify(events)).not.toContain("synthetic malformed request content");
  });

  it("keeps chat execution working when the logging sink throws", async () => {
    vi.stubEnv("TAVILY_API_KEY", "synthetic-search-key");
    mockAssistant("Done");
    vi.spyOn(console, "info").mockImplementation(() => {
      throw new Error("synthetic logging sink failure");
    });

    const response = await POST(makeRequest({
      message: "Synthetic request",
      sessionId: "00000000-0000-4000-8000-000000000002",
      account: "personal",
    }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ output: "Done" });
  });

  it("persists both sides of the native turn and sets the active conversation cookie", async () => {
    mockAssistant("Done");
    globalThis.fetch = vi.fn();

    const response = await POST(
      makeRequest({
        message: "Check my emails",
        sessionId: "00000000-0000-4000-8000-000000000002",
        account: "personal",
      }),
    );

    expect(response.status).toBe(200);
    expect(adkMocks.createRunner).toHaveBeenCalledOnce();
    const responseBody = await response.json();
    expect(responseBody).toEqual({ output: "Done" });
    expect(JSON.stringify(responseBody)).not.toContain("synthetic-search-key");
    expect(conversationRepository.createConversation).toHaveBeenCalledWith({
      userId: "user-1",
      sessionId: "00000000-0000-4000-8000-000000000002",
      title: "Check my emails",
      account: "personal",
    });
    expect(conversationRepository.appendMessage).toHaveBeenCalledWith({
      conversationId: "00000000-0000-4000-8000-000000000001",
      role: "user",
      content: "Check my emails",
    });
    expect(conversationRepository.appendMessage).toHaveBeenCalledWith({
      conversationId: "00000000-0000-4000-8000-000000000001",
      role: "assistant",
      signal: expect.any(AbortSignal),
      content: "Done",
    });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(response.headers.get("Set-Cookie")).toContain("active_conversation_id=");
  });

  it.each(["personal", "official", "both"])("limits %s to connected accounts", async (account) => {
    vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([
      { label: "personal", status: "active" }, { label: "official", status: "active" },
    ] as never);
    const runAsync = vi.fn(async function* () {
      yield createEvent({ invocationId: "test", author: "personal_assistant", content: { role: "model", parts: [{ text: "Done" }] } });
    });
    adkMocks.createRunner.mockReturnValueOnce({
      runner: { runAsync },
      sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }) },
    });
    const response = await POST(makeRequest({
      message: "Check my emails", sessionId: "00000000-0000-4000-8000-000000000002", account,
    }));
    expect(response.status).toBe(200);
    const instruction = account === "both"
      ? "For read operations, use only these connected accounts: personal, official. Label their results. For writes, use only an explicitly selected account."
      : `Use only the ${account === "personal" ? "Personal" : "Official"} account for Google operations.`;
    expect(runAsync).toHaveBeenCalledWith(expect.objectContaining({
      newMessage: expect.objectContaining({ parts: [{ text: instruction + "\n\nCheck my emails" }] }),
    }));
  });

  it.each([
    [{ sessionId: "session", account: "personal" }, "missing message"],
    [{ message: "Hello", sessionId: "session", account: "unknown" }, "invalid account"],
    [{ message: "Hello", account: "personal" }, "missing session ID"],
  ])("returns 400 for %s", async (body, _caseName) => {
    void _caseName;
    const response = await POST(makeRequest(body));

    expect(response.status).toBe(400);
    expect(globalThis.fetch).toBe(originalFetch);
  });

  it("returns 400 for invalid JSON", async () => {
    const request = new Request("http://localhost/api/chat", {
      method: "POST",
      body: "{invalid",
    });

    const response = await POST(request);

    expect(response.status).toBe(400);
  });

  it("uses a 150-second default agent deadline", async () => {
    vi.stubEnv("CHAT_TIMEOUT_MS", "");
    const timer = vi.spyOn(globalThis, "setTimeout");
    try {
      mockAssistant("Done");
      const response = await POST(makeRequest({
        message: "Hello", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal",
      }));
      expect(response.status).toBe(200);
      expect(timer).toHaveBeenCalledWith(expect.any(Function), 150_000);
    } finally {
      timer.mockRestore();
    }
  });

  describe("Google ADK Orchestration", () => {
    it("routes confirmation command to handleConfirmation", async () => {
      adkMocks.handleConfirmation.mockResolvedValueOnce({ output: "✓ Email sent successfully via your 'personal' account." });

      const response = await POST(
        makeRequest({
          message: "CONFIRM 11111111-2222-4333-8444-555555555555",
          sessionId: "00000000-0000-4000-8000-000000000002",
          account: "personal",
        }),
      );

      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json).toEqual({ output: "✓ Email sent successfully via your 'personal' account." });
      expect(adkMocks.handleConfirmation).toHaveBeenCalledWith({
        signal: expect.any(AbortSignal),
        approvalId: "11111111-2222-4333-8444-555555555555",
        user: expect.objectContaining({ id: "user-1" }),
        conversation: expect.objectContaining({ id: "00000000-0000-4000-8000-000000000001" }),
        selectedAccount: "personal",
      });
    });

    it.each([true, false])("aborts an in-progress confirmation at the chat deadline (stream=%s)", async stream => {
      vi.stubEnv("CHAT_TIMEOUT_MS", "5");
      adkMocks.handleConfirmation.mockImplementationOnce(({ signal }) => new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }));
      const response = await POST(makeRequest({
        message: "CONFIRM 11111111-2222-4333-8444-555555555555",
        sessionId: "00000000-0000-4000-8000-000000000002",
        account: "personal",
      }, stream ? { Accept: "text/event-stream" } : {}));
      if (stream) expect(await response.text()).toContain("timed out");
      else expect(response.status).toBe(504);
      expect(adkMocks.handleConfirmation.mock.calls[0][0].signal.aborted).toBe(true);
    });

    it("keeps textual confirmation deterministic without a model call", async () => {
      adkMocks.handleConfirmation.mockResolvedValueOnce({ output: "Email sent." });
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock;
      const response = await POST(makeRequest({
        message: "CONFIRM 11111111-2222-4333-8444-555555555555",
        sessionId: "00000000-0000-4000-8000-000000000002",
        account: "personal",
      }));
      expect(response.status).toBe(200);
      expect(adkMocks.handleConfirmation).toHaveBeenCalledOnce();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns a stable client error when confirmation validation fails", async () => {
      adkMocks.handleConfirmation.mockRejectedValueOnce(new Error("Account mismatch"));

      const response = await POST(
        makeRequest({
          message: "CONFIRM 11111111-2222-4333-8444-555555555555",
          sessionId: "00000000-0000-4000-8000-000000000002",
          account: "both",
        }),
      );

      expect(response.status).toBe(400);
      const json = await response.json();
      expect(json.error).toBe("The selected account does not match this approval.");
      expect(JSON.stringify(json)).not.toContain("Account mismatch");
      expect(response.headers.get("X-Request-ID")).toBeTruthy();
    });

    it("returns a safe server error when confirmation execution fails", async () => {
      adkMocks.handleConfirmation.mockRejectedValueOnce(new Error("provider token SQL stack"));
      const response = await POST(makeRequest({
        message: "CONFIRM 11111111-2222-4333-8444-555555555555",
        sessionId: "00000000-0000-4000-8000-000000000002",
        account: "personal",
      }));
      const body = await response.text();
      expect(response.status).toBe(500);
      expect(body).toBe('{"error":"The confirmation could not be completed."}');
      expect(body).not.toMatch(/provider token|SQL|stack/);
    });

    it("executes ADK runner for normal chat turn", async () => {
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock;
      const priorMessage = {
        id: "prior-message",
        conversationId: "00000000-0000-4000-8000-000000000001",
        role: "user" as const,
        content: "Earlier synthetic question",
        createdAt: new Date("2026-11-13T10:00:00Z"),
      };
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      vi.mocked(conversationRepository.getConversationMessages).mockResolvedValueOnce([priorMessage]);
      let submittedMessage = "";
      const appendEvent = vi.fn().mockResolvedValue({});
      const mockRunAsync = vi.fn(async function* ({ newMessage }: { newMessage: { parts: { text: string }[] } }) {
        submittedMessage = newMessage.parts.map((part) => part.text).join("\n");
        yield createEvent({
          invocationId: "inv-1",
          author: "personal_assistant",
          content: {
            role: "model",
            parts: [{ text: "Please connect a Google account before I can access Gmail." }],
          },
        });
      });

      adkMocks.createRunner.mockReturnValueOnce({
        runner: { runAsync: mockRunAsync },
        sessionService: {
          createSession: vi.fn().mockResolvedValue({ events: [] }),
          appendEvent,
        },
        appName: "ai-personal-assistant",
      });

      const response = await POST(
        makeRequest({
          message: "List my emails",
          sessionId: "00000000-0000-4000-8000-000000000002",
          account: "personal",
        }),
      );

      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json).toEqual({ output: "Please connect a Google account before I can access Gmail." });
      expect(conversationRepository.getConversationMessages).toHaveBeenCalledWith(
        "user-1",
        "00000000-0000-4000-8000-000000000001",
        20,
      );
      expect(appendEvent).toHaveBeenCalledTimes(1);
      expect(appendEvent).toHaveBeenCalledWith(expect.objectContaining({
        event: expect.objectContaining({
          content: expect.objectContaining({ parts: [{ text: "Earlier synthetic question" }] }),
        }),
      }));
      expect(JSON.stringify(appendEvent.mock.calls)).not.toContain("List my emails");
      expect(conversationRepository.appendMessage).toHaveBeenCalledTimes(2);
      expect(conversationRepository.appendMessage).toHaveBeenNthCalledWith(1, {
        conversationId: "00000000-0000-4000-8000-000000000001",
        role: "user",
        content: "List my emails",
      });
      expect(conversationRepository.appendMessage).toHaveBeenNthCalledWith(2, {
        conversationId: "00000000-0000-4000-8000-000000000001",
        role: "assistant",
        signal: expect.any(AbortSignal),
        content: "Please connect a Google account before I can access Gmail.",
      });
      expect(submittedMessage).toBe("Use only the Personal account for Google operations.\n\nList my emails");
      expect(mockRunAsync).toHaveBeenCalledTimes(1);
      expect(mockRunAsync).toHaveBeenCalledWith(expect.objectContaining({ userId: "user-1" }));
      expect(
        vi.mocked(conversationRepository.appendMessage).mock.invocationCallOrder[0],
      ).toBeLessThan(mockRunAsync.mock.invocationCallOrder[0]);
      expect(adkMocks.createRunner).toHaveBeenCalledWith({
        user: expect.objectContaining({ id: "user-1" }),
        conversation: expect.objectContaining({ id: "00000000-0000-4000-8000-000000000001" }),
        selectedAccount: "personal",
        connectedLabels: ["personal"],
        message: "List my emails",
        signal: expect.any(AbortSignal),
        trustedTime: expect.objectContaining({ timezone: "America/Los_Angeles", referenceInstant: expect.any(String) }),
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("loads bounded history from the authenticated user's selected conversation when switching chats", async () => {
      const firstConversation = {
        id: "00000000-0000-4000-8000-000000000011",
        sessionId: "00000000-0000-4000-8000-000000000012",
        title: "First chat",
        account: "personal",
      };
      const secondConversation = {
        id: "00000000-0000-4000-8000-000000000021",
        sessionId: "00000000-0000-4000-8000-000000000022",
        title: "Second chat",
        account: "personal",
      };
      vi.mocked(conversationRepository.findConversationBySessionId)
        .mockResolvedValueOnce(firstConversation as never)
        .mockResolvedValueOnce(secondConversation as never);
      vi.mocked(conversationRepository.updateConversation)
        .mockResolvedValueOnce(firstConversation as never)
        .mockResolvedValueOnce(secondConversation as never);

      mockAssistant("First answer");
      mockAssistant("Second answer");
      const firstResponse = await POST(makeRequest({
        message: "First conversation question",
        sessionId: firstConversation.sessionId,
        account: "personal",
      }));
      const secondResponse = await POST(makeRequest({
        message: "Second conversation question",
        sessionId: secondConversation.sessionId,
        account: "personal",
      }));

      expect(firstResponse.status).toBe(200);
      expect(secondResponse.status).toBe(200);
      expect(conversationRepository.findConversationBySessionId).toHaveBeenNthCalledWith(
        1,
        "user-1",
        firstConversation.sessionId,
      );
      expect(conversationRepository.findConversationBySessionId).toHaveBeenNthCalledWith(
        2,
        "user-1",
        secondConversation.sessionId,
      );
      expect(conversationRepository.getConversationMessages).toHaveBeenNthCalledWith(
        1,
        "user-1",
        firstConversation.id,
        20,
      );
      expect(conversationRepository.getConversationMessages).toHaveBeenNthCalledWith(
        2,
        "user-1",
        secondConversation.id,
        20,
      );
    });

    it.each(["Hello", "Search public news", "Check my email"])("runs without Google access for %s", async (message) => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "revoked" }] as never);
      const output = message === "Check my email" ? "Connect a Google account." : "Assistant answer";
      mockAssistant(output);
      const response = await POST(makeRequest({
        message, sessionId: "00000000-0000-4000-8000-000000000002", account: "personal",
      }));
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ output });
      expect(adkMocks.createRunner).toHaveBeenCalledWith(expect.objectContaining({ connectedLabels: [], message }));
      expect(conversationRepository.appendMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({ role: "assistant", content: output }));
    });

    it("normalizes mixed-case selected and connected labels before creating tools", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "Work-Account", status: "active" }] as never);
      adkMocks.createRunner.mockReturnValueOnce({
        runner: { runAsync: async function* () {} },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }) },
      });

      await POST(makeRequest({ message: "Hello", sessionId: "00000000-0000-4000-8000-000000000002", account: " WORK-ACCOUNT " }));

      expect(adkMocks.createRunner).toHaveBeenCalledWith(expect.objectContaining({ selectedAccount: "work-account", connectedLabels: ["work-account"] }));
    });

    it("returns generic safe errors and request-correlated logs for runner failures", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      adkMocks.createRunner.mockImplementationOnce(() => { throw new Error("SQL private prompt capability-token"); });
      const log = vi.spyOn(console, "error").mockImplementation(() => {});

      const response = await POST(makeRequest({ message: "private prompt", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" }));
      const body = await response.text();

      expect(response.status).toBe(502);
      expect(body).toBe('{"error":"The assistant is temporarily unavailable."}');
      const requestId = response.headers.get("X-Request-ID");
      expect(requestId).toBeTruthy();
      expect(JSON.stringify(log.mock.calls)).toContain(requestId);
      expect(JSON.stringify(log.mock.calls)).not.toContain("private prompt");
      expect(JSON.stringify(log.mock.calls)).not.toContain("capability-token");
      log.mockRestore();
    });

    it("returns a safe hydration error", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      adkMocks.createRunner.mockReturnValueOnce({
        runner: { runAsync: async function* () {} },
        sessionService: { createSession: vi.fn().mockRejectedValue(new Error("SQL stack private-data")) },
      });
      const response = await POST(makeRequest({ message: "Hello", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" }));
      const body = await response.text();
      expect(response.status).toBe(502);
      expect(body).not.toMatch(/SQL|stack|private-data/);
    });

    it("returns a safe database error with a request ID", async () => {
      vi.mocked(conversationRepository.findConversationBySessionId).mockRejectedValueOnce(new Error("SQL private prompt token"));
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const response = await POST(makeRequest({ message: "Hello", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" }));
      const body = await response.text();
      expect(response.status).toBe(500);
      expect(body).not.toMatch(/SQL|private prompt|token/);
      expect(JSON.stringify(log.mock.calls)).toContain(response.headers.get("X-Request-ID"));
      log.mockRestore();
    });

    it("maps Google authorization failures to a safe 403", async () => {
      vi.mocked(auth.listGoogleAccounts).mockRejectedValueOnce(new GoogleAuthorizationError("RECONNECT_REQUIRED"));
      const response = await POST(makeRequest({ message: "Hello", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" }));
      const body = await response.text();
      expect(response.status).toBe(403);
      expect(body).not.toContain("RECONNECT_REQUIRED");
      expect(response.headers.get("X-Request-ID")).toBeTruthy();
    });

    it("maps GoogleApiError TIMEOUT in non-streaming ADK execution to 504 and never reports reconnect-required", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      adkMocks.createRunner.mockReturnValueOnce({
        runner: {
          runAsync: async function* () {
            throw new GoogleApiError({
              category: "TIMEOUT",
              retryable: true,
              mayHaveExecuted: false,
              operation: "gmail.search",
              message: "Upstream timeout with Bearer secret-token",
            });
          },
        },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });

      const response = await POST(makeRequest({ message: "Hello", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" }));
      expect(response.status).toBe(504);
      const body = await response.json() as { error: string };
      expect(body).toEqual({ error: "The Google API request timed out." });
      expect(body.error.toLowerCase()).not.toContain("reconnect");
      expect(body.error).not.toContain("secret-token");
    });

    it.each(["timeout", "cancellation"] as const)("logs agent %s outcomes consistently", async (mode) => {
      if (mode === "timeout") vi.stubEnv("CHAT_TIMEOUT_MS", "5");
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const requestController = new AbortController();
      let markStarted!: () => void;
      const runStarted = new Promise<void>((resolve) => {
        markStarted = resolve;
      });

      adkMocks.createRunner.mockReturnValueOnce({
        runner: {
          runAsync: async function* ({ abortSignal }: { abortSignal: AbortSignal }) {
            markStarted();
            await new Promise<void>((_resolve, reject) => {
              const abort = () => reject(new DOMException("synthetic cancellation detail", "AbortError"));
              if (abortSignal.aborted) abort();
              else abortSignal.addEventListener("abort", abort, { once: true });
            });
          },
        },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });

      const request = new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: "Synthetic request content",
          sessionId: "00000000-0000-4000-8000-000000000002",
          account: "personal",
          timezone: "America/Los_Angeles",
        }),
        signal: requestController.signal,
      });
      const responsePromise = POST(request);
      await runStarted;
      if (mode === "cancellation") requestController.abort();
      let response: Response | undefined;
      if (mode === "cancellation") {
        await expect(responsePromise).rejects.toMatchObject({ name: "AbortError" });
      } else {
        response = await responsePromise;
      }
      const events = [...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
      const agentCompletions = events.filter((entry) => entry.event === "agent.execution.completed");
      const chatCompletions = events.filter((entry) => entry.event === "chat.request.completed");
      const completion = agentCompletions[0];

      expect(agentCompletions).toHaveLength(1);
      expect(chatCompletions).toHaveLength(1);
      if (mode === "timeout") {
        expect(response?.status).toBe(504);
        expect(chatCompletions[0]).toMatchObject({
          outcome: "timeout",
          statusCode: 504,
        });
        expect(events).toContainEqual(expect.objectContaining({
          event: "chat.stage.failed",
          errorCategory: "timeout",
        }));
      } else {
        expect(response).toBeUndefined();
        expect(chatCompletions[0]).toMatchObject({
          outcome: "cancellation",
        });
        expect(chatCompletions[0]).not.toHaveProperty("statusCode");
        expect(chatCompletions[0]).not.toHaveProperty("errorCategory");
        expect(events.filter((entry) => entry.event === "chat.stage.failed")).toHaveLength(0);
      }
      expect(completion).toMatchObject({
        operation: "agent",
        outcome: mode === "timeout" ? "timeout" : "cancellation",
        durationMs: expect.any(Number),
        ...(mode === "timeout" ? { errorCategory: "timeout" } : {}),
      });
      expect(JSON.stringify(events)).not.toContain("synthetic cancellation detail");
      expect(JSON.stringify(events)).not.toContain("Synthetic request content");
    });

    it.each(["DOMException", "Error"] as const)("classifies an agent %s AbortError as cancellation instead of a timeout", async (kind) => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});

      adkMocks.createRunner.mockReturnValueOnce({
        runner: {
          runAsync: async function* () {
            if (kind === "DOMException") throw new DOMException("Aborted", "AbortError");
            const abortError = new Error("Aborted");
            abortError.name = "AbortError";
            throw abortError;
          },
        },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });

      await expect(POST(makeRequest({
        message: "Synthetic request content",
        sessionId: "00000000-0000-4000-8000-000000000002",
        account: "personal",
      }))).rejects.toMatchObject({ name: "AbortError" });

      const events = [...warn.mock.calls, ...error.mock.calls]
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
      expect(events).toContainEqual(expect.objectContaining({
        event: "agent.execution.completed",
        outcome: "cancellation",
      }));
      expect(events).toContainEqual(expect.objectContaining({
        event: "chat.request.completed",
        outcome: "cancellation",
      }));
      expect(events.filter((entry) => entry.event === "chat.stage.failed")).toHaveLength(0);
      expect(JSON.stringify(events)).not.toContain("timeout");
      expect(JSON.stringify(events)).not.toContain("Aborted");
      expect(JSON.stringify(events)).not.toContain("Synthetic request content");
    });

    it("propagates an already-aborted client request without logging a timeout response", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const requestController = new AbortController();
      requestController.abort();

      adkMocks.createRunner.mockReturnValueOnce({
        runner: { runAsync: async function* () {} },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });

      const request = new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: "Synthetic request content",
          sessionId: "00000000-0000-4000-8000-000000000002",
          account: "personal",
          timezone: "America/Los_Angeles",
        }),
        signal: requestController.signal,
      });

      await expect(POST(request)).rejects.toMatchObject({ name: "AbortError" });

      const events = [...warn.mock.calls, ...error.mock.calls]
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
      expect(events).toContainEqual(expect.objectContaining({
        event: "agent.execution.completed",
        outcome: "cancellation",
      }));
      expect(events).toContainEqual(expect.objectContaining({
        event: "chat.request.completed",
        outcome: "cancellation",
      }));
      expect(events.filter((entry) => entry.event === "chat.request.completed")).toHaveLength(1);
      expect(events.filter((entry) => entry.event === "chat.stage.failed")).toHaveLength(0);
      expect(JSON.stringify(events)).not.toContain("Synthetic request content");
    });

    it("streams agent AbortError as a cancellation with matching completion outcomes", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const runAsync = vi.fn(async function* () {
        throw new DOMException("synthetic streaming cancellation", "AbortError");
      });
      adkMocks.createRunner.mockReturnValueOnce({
        runner: { runAsync },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });

      const response = await POST(makeRequest({
        message: "Synthetic request content",
        sessionId: "00000000-0000-4000-8000-000000000002",
        account: "personal",
        stream: true,
      }));
      const body = await response.text();
      const sseEvents = [...body.matchAll(/^data: (.+)$/gm)].map(([, data]) => JSON.parse(data) as Record<string, unknown>);
      const logs = [...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);

      expect(runAsync).toHaveBeenCalledOnce();
      expect(sseEvents.map((event) => event.type)).toEqual(["start", "activity"]);
      expect(sseEvents[1]).toMatchObject({ status: "cancelled" });
      expect(logs).toContainEqual(expect.objectContaining({ event: "agent.execution.completed", outcome: "cancellation" }));
      expect(logs).toContainEqual(expect.objectContaining({ event: "chat.request.completed", outcome: "cancellation" }));
      expect(logs.filter((event) => event.event === "agent.execution.completed")).toHaveLength(1);
      expect(logs.filter((event) => event.event === "chat.request.completed")).toHaveLength(1);
      expect(logs.filter((event) => event.event === "chat.stage.failed")).toHaveLength(0);
      expect(JSON.stringify(logs)).not.toContain("timeout");
      expect(JSON.stringify(logs)).not.toContain("synthetic streaming cancellation");
    });

    it.each(["throw", "return"])("streams a deadline as a timeout when the runner ends via %s", async (exit) => {
      vi.stubEnv("CHAT_TIMEOUT_MS", "5");
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      let markStarted!: () => void;
      const runStarted = new Promise<void>((resolve) => { markStarted = resolve; });
      adkMocks.createRunner.mockReturnValueOnce({
        runner: {
          runAsync: async function* ({ abortSignal }: { abortSignal: AbortSignal }) {
            markStarted();
            yield { partial: true, content: { parts: [{ text: "unfinished" }] } };
            await new Promise<void>((resolve, reject) => {
              const abort = () => exit === "return" ? resolve() : reject(new DOMException("Aborted", "AbortError"));
              if (abortSignal.aborted) abort();
              else abortSignal.addEventListener("abort", abort, { once: true });
            });
          },
        },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });

      const responsePromise = POST(makeRequest({
        message: "Synthetic request content",
        sessionId: "00000000-0000-4000-8000-000000000002",
        account: "personal",
        stream: true,
      }));
      await runStarted;
      const response = await responsePromise;
      const body = await response.text();
      const logs = [...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);

      expect(body).toContain('"type":"error","error":"The agent request timed out."');
      expect(body).not.toContain('"type":"final"');
      expect(conversationRepository.appendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ role: "assistant" }));
      expect(logs).toContainEqual(expect.objectContaining({
        event: "agent.execution.completed", outcome: "timeout", errorCategory: "timeout",
      }));
      expect(logs).toContainEqual(expect.objectContaining({
        event: "chat.request.completed", outcome: "timeout", errorCategory: "timeout", statusCode: 200,
      }));
      expect(logs.filter((event) => event.event === "chat.request.completed")).toHaveLength(1);
    });

    it.each([
      ["timeout", "throw", true], ["timeout", "return", true],
      ["cancellation", "throw", true], ["cancellation", "return", true],
      ["timeout", "throw", false], ["timeout", "return", false],
      ["cancellation", "throw", false], ["cancellation", "return", false],
    ] as const)("keeps first cause %s before %s with stream=%s", async (first, exit, stream) => {
      vi.useFakeTimers();
      vi.stubEnv("CHAT_TIMEOUT_MS", "100");
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const client = new AbortController();
      const started = Promise.withResolvers<void>();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      adkMocks.createRunner.mockReturnValueOnce({
        runner: {
          async *runAsync({ abortSignal }: { abortSignal: AbortSignal }) {
            yield { partial: true, content: { parts: [{ text: "unfinished" }] } };
            started.resolve();
            await gate;
            if (exit === "throw") abortSignal.throwIfAborted();
          },
        },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
      });
      const request = makeRequest({ message: "race", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal", stream });
      const input = new Request(request, { signal: client.signal });
      const removed = vi.spyOn(input.signal, "removeEventListener");
      const response = POST(input);
      await started.promise;
      if (first === "cancellation") client.abort();
      await vi.advanceTimersByTimeAsync(101);
      if (first === "timeout") client.abort();
      release();
      if (stream) {
        const text = await (await response).text();
        expect(text).toContain(first === "timeout" ? "The agent request timed out." : '"status":"cancelled"');
        expect(text).not.toContain('"type":"final"');
      } else if (first === "timeout") {
        expect((await response).status).toBe(504);
      } else {
        await expect(response).rejects.toMatchObject({ name: "AbortError" });
      }
      expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);
      expect(conversationRepository.appendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ role: "assistant" }));
      const logs = [...info.mock.calls, ...warn.mock.calls, ...error.mock.calls].map(([line]) => JSON.parse(String(line)));
      for (const event of ["agent.execution.completed", "chat.request.completed"]) {
        expect(logs.filter((log) => log.event === event)).toEqual([expect.objectContaining({ outcome: first })]);
      }
    });

    describe.each([
      { stream: false, confirm: false },
      { stream: true, confirm: false },
      { stream: false, confirm: true },
      { stream: true, confirm: true },
    ])("assistant save with stream=$stream confirm=$confirm", ({ stream, confirm }) => {
      it.each(["cancellation", "timeout", "after commit"])("handles %s during persistence", async (first) => {
        vi.useFakeTimers();
        vi.stubEnv("CHAT_TIMEOUT_MS", "100");
        const client = new AbortController();
        const paused = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const committed: string[] = [];
        const transaction = {
          insert: () => ({ values: () => ({ returning: async () => [{ id: "assistant-id" }] }) }),
          update: () => ({ set: () => ({ where: async () => {
            if (first !== "after commit") {
              paused.resolve();
              await release.promise;
            }
          } }) }),
        };
        vi.mocked(getTransactionalDatabase).mockReturnValueOnce({
          async transaction(save: (tx: typeof transaction) => Promise<{ id: string }>) {
            const message = await save(transaction);
            committed.push(message.id);
            if (first === "after commit") {
              paused.resolve();
              await release.promise;
            }
            return message;
          },
        } as unknown as ReturnType<typeof getTransactionalDatabase>);
        const repository = await vi.importActual<typeof conversationRepository>("../../../lib/conversations");
        vi.mocked(conversationRepository.appendMessage)
          .mockResolvedValueOnce({} as Awaited<ReturnType<typeof repository.appendMessage>>)
          .mockImplementationOnce(repository.appendMessage);
        if (confirm) adkMocks.handleConfirmation.mockResolvedValueOnce({ output: "Done" });
        else mockAssistant("Done");

        const request = makeRequest({
          sessionId: "00000000-0000-4000-8000-000000000002",
          message: confirm ? "CONFIRM 00000000-0000-4000-8000-000000000003" : "Hello",
          account: "personal", stream,
        });
        const input = new Request(request, { signal: client.signal });
        const removed = vi.spyOn(input.signal, "removeEventListener");
        const response = POST(input);
        await paused.promise;
        if (first !== "timeout") client.abort();
        await vi.advanceTimersByTimeAsync(101);
        if (first === "timeout") client.abort();
        release.resolve();

        if (stream) {
          const body = await (await response).text();
          expect(body).not.toContain('"type":"final"');
          expect(body).toContain(first === "timeout" ? "timed out" : '"status":"cancelled"');
        } else if (first === "timeout") {
          expect((await response).status).toBe(504);
        } else {
          await expect(response).rejects.toMatchObject({ name: "AbortError" });
        }
        expect(committed).toEqual(first === "after commit" ? ["assistant-id"] : []);
        expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
        expect(vi.getTimerCount()).toBe(0);
      });
    });

    it("keeps client-request aborts classified as cancellation while a stream is running", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const requestController = new AbortController();
      let markStarted!: () => void;
      const runStarted = new Promise<void>((resolve) => { markStarted = resolve; });
      adkMocks.createRunner.mockReturnValueOnce({
        runner: {
          runAsync: async function* ({ abortSignal }: { abortSignal: AbortSignal }) {
            markStarted();
            await new Promise<void>((_resolve, reject) => {
              const abort = () => reject(new DOMException("Aborted", "AbortError"));
              if (abortSignal.aborted) abort();
              else abortSignal.addEventListener("abort", abort, { once: true });
            });
          },
        },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });
      const request = new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: "Synthetic request content",
          sessionId: "00000000-0000-4000-8000-000000000002",
          account: "personal",
          timezone: "America/Los_Angeles",
          stream: true,
        }),
        signal: requestController.signal,
      });
      const responsePromise = POST(request);
      await runStarted;
      requestController.abort();
      const response = await responsePromise;
      await response.text();
      const logs = [...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);

      expect(logs).toContainEqual(expect.objectContaining({ event: "agent.execution.completed", outcome: "cancellation" }));
      expect(logs).toContainEqual(expect.objectContaining({ event: "chat.request.completed", outcome: "cancellation" }));
      expect(logs.filter((event) => event.event === "chat.request.completed")).toHaveLength(1);
      expect(logs.filter((event) => event.event === "chat.stage.failed")).toHaveLength(0);
    });

    it("classifies a normally resolving streaming runner as cancellation after client abort", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const requestController = new AbortController();
      let markStarted!: () => void;
      let resolveRunner!: () => void;
      const runStarted = new Promise<void>((resolve) => { markStarted = resolve; });
      const runnerGate = new Promise<void>((resolve) => { resolveRunner = resolve; });
      const appendEvent = vi.fn();
      adkMocks.createRunner.mockReturnValueOnce({
        runner: {
          runAsync: async function* () {
            markStarted();
            await runnerGate;
          },
        },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent },
        appName: "ai-personal-assistant",
      });
      const request = new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({
          message: "Synthetic request content",
          sessionId: "00000000-0000-4000-8000-000000000002",
          account: "personal",
          timezone: "America/Los_Angeles",
          stream: true,
        }),
        signal: requestController.signal,
      });

      const responsePromise = POST(request);
      await runStarted;
      requestController.abort();
      resolveRunner();
      const response = await responsePromise;
      const body = await response.text();
      const logs = [...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);

      expect(response.headers.get("Content-Type")).toContain("text/event-stream");
      expect(body).toContain('"type":"activity"');
      expect(body).toContain('"status":"cancelled"');
      expect(appendEvent).not.toHaveBeenCalled();
      expect(logs).toContainEqual(expect.objectContaining({ event: "agent.execution.completed", outcome: "cancellation" }));
      expect(logs).toContainEqual(expect.objectContaining({ event: "chat.request.completed", outcome: "cancellation" }));
      expect(logs.filter((event) => event.event === "agent.execution.completed")).toHaveLength(1);
      expect(logs.filter((event) => event.event === "chat.request.completed")).toHaveLength(1);
    });

    it("keeps ordinary streaming errors as failures with the existing SSE error event", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      adkMocks.createRunner.mockReturnValueOnce({
        runner: { runAsync: async function* () { throw new Error("synthetic provider failure"); } },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });

      const response = await POST(makeRequest({
        message: "Synthetic request content",
        sessionId: "00000000-0000-4000-8000-000000000002",
        account: "personal",
        stream: true,
      }));
      const body = await response.text();
      const logs = [...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);

      expect(body).toContain('"type":"error","error":"The assistant could not complete your request."');
      expect(logs).toContainEqual(expect.objectContaining({ event: "agent.execution.completed", outcome: "failure" }));
      expect(logs).toContainEqual(expect.objectContaining({ event: "chat.request.completed", outcome: "failure" }));
      expect(logs.filter((event) => event.event === "chat.request.completed")).toHaveLength(1);
      expect(JSON.stringify(logs)).not.toContain("synthetic provider failure");
    });

    it("closes a pre-aborted streaming request without invoking the runner or emitting SSE events", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const runAsync = vi.fn(async function* () {});
      adkMocks.createRunner.mockReturnValueOnce({
        runner: { runAsync },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });
      const requestController = new AbortController();
      requestController.abort();
      const request = new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({
          message: "Synthetic request content",
          sessionId: "00000000-0000-4000-8000-000000000002",
          account: "personal",
          timezone: "America/Los_Angeles",
        }),
        signal: requestController.signal,
      });

      const response = await POST(request);
      expect(await response.text()).toBe("");
      const logs = [...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
      expect(runAsync).not.toHaveBeenCalled();
      expect(logs).toContainEqual(expect.objectContaining({ event: "agent.execution.completed", outcome: "cancellation" }));
      expect(logs).toContainEqual(expect.objectContaining({ event: "chat.request.completed", outcome: "cancellation" }));
      expect(logs.filter((event) => event.event === "agent.execution.completed")).toHaveLength(1);
      expect(logs.filter((event) => event.event === "chat.request.completed")).toHaveLength(1);
      expect(logs.filter((event) => event.event === "chat.stage.failed")).toHaveLength(0);
      expect(JSON.stringify(logs)).not.toContain("timeout");
    });

    it("maps non-timeout GoogleApiError in non-streaming ADK execution to sanitized 502", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      adkMocks.createRunner.mockReturnValueOnce({
        runner: {
          runAsync: async function* () {
            throw new GoogleApiError({
              category: "RATE_LIMITED",
              status: 429,
              retryable: true,
              retryAfterMs: 10_000,
              mayHaveExecuted: false,
              operation: "gmail.search",
              message: "Raw upstream 429 quota details",
            });
          },
        },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });

      const response = await POST(makeRequest({ message: "Hello", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" }));
      expect(response.status).toBe(502);
      const body = await response.json() as { error: string };
      expect(body).toEqual({ error: "The Google service could not complete the request." });
      expect(body.error).not.toContain("Raw upstream");
      expect(body.error.toLowerCase()).not.toContain("reconnect");
    });

    it("preserves GoogleInputValidationError 400 mapping in non-streaming ADK execution", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      adkMocks.createRunner.mockReturnValueOnce({
        runner: {
          runAsync: async function* () {
            throw new GoogleInputValidationError("Recipient address is invalid.");
          },
        },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });

      const response = await POST(makeRequest({ message: "Hello", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" }));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "Recipient address is invalid." });
    });

    it("maps GoogleApiError TIMEOUT in non-streaming confirmation to 504 without reconnect prompt", async () => {
      adkMocks.handleConfirmation.mockRejectedValueOnce(
        new GoogleApiError({
          category: "TIMEOUT",
          retryable: false,
          mayHaveExecuted: true,
          operation: "gmail.send",
        }),
      );

      const confirmationId = "00000000-0000-4000-8000-000000000099";
      const response = await POST(
        makeRequest({ message: `CONFIRM ${confirmationId}`, sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" }),
      );
      expect(response.status).toBe(504);
      const body = await response.json() as { error: string };
      expect(body).toEqual({ error: "The Google API request timed out." });
      expect(body.error.toLowerCase()).not.toContain("reconnect");
    });

    it.each([false, true])("requires a new proposal after reconnect, streaming=%s", async (stream) => {
      adkMocks.handleConfirmation.mockRejectedValueOnce(new ApprovalInvalidatedError());
      const response = await POST(makeRequest({
        message: "CONFIRM 00000000-0000-4000-8000-000000000099",
        sessionId: "00000000-0000-4000-8000-000000000002", account: "personal", stream,
      }));
      expect(response.status).toBe(stream ? 200 : 409);
      expect(await response.text()).toContain("Request a new proposal");
    });

    it("preserves GoogleAuthorizationError 403 mapping in non-streaming confirmation", async () => {
      adkMocks.handleConfirmation.mockRejectedValueOnce(new GoogleAuthorizationError("RECONNECT_REQUIRED"));

      const confirmationId = "00000000-0000-4000-8000-000000000099";
      const response = await POST(
        makeRequest({ message: `CONFIRM ${confirmationId}`, sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" }),
      );
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        error: "Google authorization is required. Please reconnect or grant the required access.",
      });
    });
  });

  describe("Real-time Streaming over SSE", () => {
    function parseSseEvents(text: string): Array<Record<string, unknown>> {
      const events: Array<Record<string, unknown>> = [];
      const lines = text.split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith("data:")) {
          try {
            events.push(JSON.parse(trimmed.slice(5).trim()));
          } catch {}
        }
      }
      return events;
    }

    it("streams events over SSE when requested via Accept header", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);

      const mockRunAsync = async function* () {
        yield createEvent({
          invocationId: "inv-1",
          author: "personal_assistant",
          content: { role: "model", parts: [{ text: "Hello " }] },
          partial: true,
        });
        yield createEvent({
          invocationId: "inv-2",
          author: "personal_assistant",
          content: { role: "model", parts: [{ text: "from stream!" }] },
          partial: true,
        });
        yield createEvent({
          invocationId: "inv-3",
          author: "personal_assistant",
          content: { role: "model", parts: [{ text: "Hello from stream!" }] },
          partial: false,
          turnComplete: true,
        });
      };

      adkMocks.createRunner.mockReturnValueOnce({
        runner: { runAsync: mockRunAsync },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });

      const response = await POST(
        makeRequest(
          { message: "Hi", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" },
          { Accept: "text/event-stream" },
        ),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toContain("text/event-stream");
      expect(response.headers.get("X-Request-ID")).toBeTruthy();

      const text = await response.text();
      const events = parseSseEvents(text);

      expect(events[0]).toMatchObject({ type: "start" });
      expect(events[1]).toEqual({ type: "text_delta", text: "Hello " });
      expect(events[2]).toEqual({ type: "text_delta", text: "from stream!" });
      expect(events[3]).toMatchObject({ type: "final", messageId: expect.any(String) });

      // Verify user message and final assistant message persisted
      expect(conversationRepository.appendMessage).toHaveBeenCalledWith({
        conversationId: "00000000-0000-4000-8000-000000000001",
        role: "user",
        content: "Hi",
      });
      expect(conversationRepository.appendMessage).toHaveBeenCalledWith({
        conversationId: "00000000-0000-4000-8000-000000000001",
        role: "assistant",
        signal: expect.any(AbortSignal),
        content: "Hello from stream!",
      });
    });

    it("emits tool activities and approval preview cards during streaming", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);

      const mockRunAsync = async function* () {
        // Model requests tool call
        yield createEvent({
          invocationId: "inv-call",
          author: "personal_assistant",
          content: {
            role: "model",
            parts: [{ functionCall: { id: "call-gmail", name: "personal_gmail_search", args: { query: "tax" } } }],
          },
          partial: false,
        });

        // Tool execution result
        yield createEvent({
          invocationId: "inv-resp",
          author: "personal_assistant",
          content: {
            role: "user",
            parts: [{ functionResponse: { id: "call-gmail", name: "personal_gmail_search", response: { messages: [] } } }],
          },
          partial: false,
        });

        // Model requests proposal tool
        yield createEvent({
          invocationId: "inv-prop",
          author: "personal_assistant",
          content: {
            role: "model",
            parts: [{ functionCall: { id: "call-prop", name: "personal_propose_send_email", args: { to: "a@b.com" } } }],
          },
          partial: false,
        });

        // Proposal response
        yield createEvent({
          invocationId: "inv-prop-resp",
          author: "personal_assistant",
          content: {
            role: "user",
            parts: [
              {
                functionResponse: {
                  id: "call-prop",
                  name: "personal_propose_send_email",
                  response: {
                    approvalId: "app-test-uuid",
                    expiresAt: "2026-11-15T00:00:00Z",
                    status: "pending_confirmation",
                    proposedEmail: {
                      account: "personal",
                      to: "a@b.com",
                      subject: "Draft",
                      bodyPreview: "Hello",
                    },
                  },
                },
              },
            ],
          },
          partial: false,
        });

        // Final text delta & completion
        yield createEvent({
          invocationId: "inv-text",
          author: "personal_assistant",
          content: { role: "model", parts: [{ text: "Proposal ready." }] },
          partial: true,
        });
        yield createEvent({
          invocationId: "inv-done",
          author: "personal_assistant",
          content: { role: "model", parts: [{ text: "Proposal ready." }] },
          partial: false,
          turnComplete: true,
        });
      };

      adkMocks.createRunner.mockReturnValueOnce({
        runner: { runAsync: mockRunAsync },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });

      const response = await POST(
        makeRequest(
          { message: "Search tax and send email", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" },
          { Accept: "text/event-stream" },
        ),
      );

      const events = parseSseEvents(await response.text());

      // 1. Tool 1 running & completed
      expect(events).toContainEqual({
        type: "activity",
        id: "call-gmail",
        label: "Searching Gmail",
        status: "running",
      });
      expect(events).toContainEqual({
        type: "activity",
        id: "call-gmail",
        label: "Searching Gmail",
        status: "completed",
      });

      // 2. Proposal tool running & completed
      expect(events).toContainEqual({
        type: "activity",
        id: "call-prop",
        label: "Preparing email approval",
        status: "running",
      });
      expect(events).toContainEqual({
        type: "activity",
        id: "call-prop",
        label: "Preparing email approval",
        status: "completed",
      });

      // 3. Approval preview emitted
      expect(events).toContainEqual({
        type: "approval_required",
        approvalId: "app-test-uuid",
        operation: "gmail.send",
        account: "personal",
        expiresAt: "2026-11-15T00:00:00Z",
        details: { to: "a@b.com", subject: "Draft", bodyPreview: "Hello" },
      });

      // 4. Text delta & final
      expect(events).toContainEqual({ type: "text_delta", text: "Proposal ready." });
      expect(events[events.length - 1]).toMatchObject({ type: "final" });
    });

    it("streams confirmation execution over SSE", async () => {
      adkMocks.handleConfirmation.mockResolvedValueOnce({ output: "✓ Email sent successfully." });

      const confirmationId = "00000000-0000-4000-8000-000000000099";
      const response = await POST(
        makeRequest(
          { message: `CONFIRM ${confirmationId}`, sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" },
          { Accept: "text/event-stream" },
        ),
      );

      expect(response.status).toBe(200);
      const events = parseSseEvents(await response.text());
      expect(events[0]).toMatchObject({ type: "start" });
      expect(events[1]).toEqual({ type: "text_delta", text: "✓ Email sent successfully." });
      expect(events[2]).toMatchObject({ type: "final" });
    });

    it("streams safe error event when confirmation fails", async () => {
      adkMocks.handleConfirmation.mockRejectedValueOnce(new Error("This approval has expired"));

      const confirmationId = "00000000-0000-4000-8000-000000000099";
      const response = await POST(
        makeRequest(
          { message: `CONFIRM ${confirmationId}`, sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" },
          { Accept: "text/event-stream" },
        ),
      );

      const events = parseSseEvents(await response.text());
      expect(events).toContainEqual({
        type: "error",
        error: "This approval is no longer available.",
      });
    });

    it.each(["Hello", "Search public news", "Check my email"])("streams without Google access for %s", async (message) => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([]);
      const output = message === "Check my email" ? "Connect a Google account." : "Assistant answer";
      mockAssistant(output, true);
      const response = await POST(makeRequest(
        { message, sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" },
        { Accept: "text/event-stream" },
      ));
      expect(parseSseEvents(await response.text())).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "text_delta", text: output }),
        expect.objectContaining({ type: "final" }),
      ]));
      expect(adkMocks.createRunner).toHaveBeenCalledWith(expect.objectContaining({ connectedLabels: [], message }));
    });

    it("streams sanitized GoogleApiError TIMEOUT event without reconnect prompt", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      adkMocks.createRunner.mockReturnValueOnce({
        runner: {
          runAsync: async function* () {
            throw new GoogleApiError({
              category: "TIMEOUT",
              retryable: true,
              mayHaveExecuted: false,
              operation: "gmail.search",
              message: "Internal timeout stack secret-token",
            });
          },
        },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });

      const response = await POST(
        makeRequest(
          { message: "Check email", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" },
          { Accept: "text/event-stream" },
        ),
      );

      const text = await response.text();
      const events = parseSseEvents(text);
      expect(events).toContainEqual({
        type: "error",
        error: "The Google API request timed out.",
      });
      expect(text.toLowerCase()).not.toContain("reconnect");
      expect(text).not.toContain("secret-token");
    });

    it("streams sanitized GoogleApiError event for non-timeout upstream failures", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      adkMocks.createRunner.mockReturnValueOnce({
        runner: {
          runAsync: async function* () {
            throw new GoogleApiError({
              category: "UPSTREAM_ERROR",
              status: 500,
              retryable: true,
              mayHaveExecuted: false,
              operation: "calendar.list",
              message: "Raw Google 500 trace private-secret",
            });
          },
        },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });

      const response = await POST(
        makeRequest(
          { message: "Check calendar", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" },
          { Accept: "text/event-stream" },
        ),
      );

      const text = await response.text();
      const events = parseSseEvents(text);
      expect(events).toContainEqual({
        type: "error",
        error: "The Google service could not complete the request.",
      });
      expect(text).not.toContain("private-secret");
      expect(text.toLowerCase()).not.toContain("reconnect");
    });

    it("streams GoogleApiError TIMEOUT event during confirmation without reconnect prompt", async () => {
      adkMocks.handleConfirmation.mockRejectedValueOnce(
        new GoogleApiError({
          category: "TIMEOUT",
          retryable: false,
          mayHaveExecuted: true,
          operation: "gmail.send",
        }),
      );

      const confirmationId = "00000000-0000-4000-8000-000000000099";
      const response = await POST(
        makeRequest(
          { message: `CONFIRM ${confirmationId}`, sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" },
          { Accept: "text/event-stream" },
        ),
      );

      const text = await response.text();
      const events = parseSseEvents(text);
      expect(events).toContainEqual({
        type: "error",
        error: "The Google API request timed out.",
      });
      expect(text.toLowerCase()).not.toContain("reconnect");
    });

    it("preserves streaming GoogleAuthorizationError and GoogleInputValidationError error events", async () => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValue([{ label: "personal", status: "active" }] as never);

      adkMocks.createRunner.mockReturnValueOnce({
        runner: {
          runAsync: async function* () {
            throw new GoogleAuthorizationError("RECONNECT_REQUIRED");
          },
        },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });

      const authRes = await POST(
        makeRequest(
          { message: "Check email", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" },
          { Accept: "text/event-stream" },
        ),
      );
      expect(parseSseEvents(await authRes.text())).toContainEqual({
        type: "error",
        error: "Google authorization is required. Please reconnect or grant the required access.",
      });

      adkMocks.createRunner.mockReturnValueOnce({
        runner: {
          runAsync: async function* () {
            throw new GoogleInputValidationError("Recipient address is invalid.");
          },
        },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });

      const validationRes = await POST(
        makeRequest(
          { message: "Send email", sessionId: "00000000-0000-4000-8000-000000000002", account: "personal" },
          { Accept: "text/event-stream" },
        ),
      );
      expect(parseSseEvents(await validationRes.text())).toContainEqual({
        type: "error",
        error: "Recipient address is invalid.",
      });
    });

    it.each([
      { name: "success", toolResponse: { messages: [] }, outcome: "success", errorCategory: undefined },
      {
        name: "failure",
        toolResponse: { error: "Bearer synthetic-secret and private message body", category: "UPSTREAM_AUTH" },
        outcome: "failure",
        errorCategory: "upstream_auth",
      },
    ])("logs sanitized tool execution $name", async ({ toolResponse, outcome, errorCategory }) => {
      vi.mocked(auth.listGoogleAccounts).mockResolvedValueOnce([{ label: "personal", status: "active" }] as never);
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      adkMocks.createRunner.mockReturnValueOnce({
        runner: {
          runAsync: async function* () {
            yield createEvent({
              invocationId: "tool-call",
              author: "personal_assistant",
              content: {
                role: "model",
                parts: [{
                  functionCall: {
                    id: "synthetic-tool-call-id",
                    name: "personal_gmail_search",
                    args: { query: "synthetic private subject" },
                  },
                }],
              },
            });
            yield createEvent({
              invocationId: "tool-response",
              author: "personal_assistant",
              content: {
                role: "user",
                parts: [{
                  functionResponse: {
                    id: "synthetic-tool-call-id",
                    name: "personal_gmail_search",
                    response: toolResponse,
                  },
                }],
              },
            });
            yield createEvent({
              invocationId: "agent-final",
              author: "personal_assistant",
              content: { role: "model", parts: [{ text: "Synthetic answer" }] },
              turnComplete: true,
            });
          },
        },
        sessionService: { createSession: vi.fn().mockResolvedValue({ events: [] }), appendEvent: vi.fn() },
        appName: "ai-personal-assistant",
      });

      const response = await POST(makeRequest({
        message: "Synthetic request content",
        sessionId: "00000000-0000-4000-8000-000000000002",
        account: "personal",
      }));
      const entries = [...info.mock.calls, ...warn.mock.calls]
        .map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
      const completed = entries.find((entry) => entry.event === "agent.tool.completed");

      expect(response.status).toBe(200);
      expect(completed?.requestId).toBe(response.headers.get("X-Request-ID"));
      expect(entries).toContainEqual(expect.objectContaining({
        event: "agent.tool.started",
        operation: "gmail.search",
      }));
      expect(completed).toMatchObject({
        operation: "gmail.search",
        outcome,
        durationMs: expect.any(Number),
        ...(errorCategory ? { errorCategory } : {}),
      });
      expect(JSON.stringify(entries)).not.toMatch(/synthetic private subject|Synthetic request content|synthetic-secret|private message body|synthetic-tool-call-id/);
    });
  });
});
