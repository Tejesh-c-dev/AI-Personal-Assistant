import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({
  verifyAny: vi.fn(),
  verifyProposal: vi.fn(),
  search: vi.fn(),
  send: vi.fn(),
  createApproval: vi.fn(),
}));
vi.mock("../../../../lib/google-api", () => ({
  GOOGLE_OPERATIONS: [
    "gmail.search",
    "gmail.get",
    "gmail.send",
    "calendar.list",
    "calendar.get",
    "calendar.create",
    "docs.get",
    "docs.create",
    "docs.insert",
    "docs.export",
  ],
  GoogleAuthorizationError: class GoogleAuthorizationError extends Error {
    constructor(public code: string) {
      super(code);
    }
  },
  GoogleInputValidationError: class GoogleInputValidationError extends Error {
    public readonly code = "INVALID_INPUT" as const;
    constructor(message: string) {
      super(message);
      this.name = "GoogleInputValidationError";
    }
  },
  GoogleApiError: class GoogleApiError extends Error {
    public readonly code = "GOOGLE_API_ERROR" as const;
    public readonly category: string;
    public readonly status?: number;
    public readonly retryable: boolean;
    public readonly retryAfterMs?: number;
    public readonly mayHaveExecuted: boolean;
    public readonly operation?: string;
    constructor(options: {
      category: string;
      status?: number;
      retryable: boolean;
      retryAfterMs?: number;
      mayHaveExecuted: boolean;
      operation?: string;
      message?: string;
    }) {
      super(options.message ?? `Google API error: ${options.category}`);
      this.name = "GoogleApiError";
      this.category = options.category;
      this.status = options.status;
      this.retryable = options.retryable;
      this.retryAfterMs = options.retryAfterMs;
      this.mayHaveExecuted = options.mayHaveExecuted;
      this.operation = options.operation;
    }
  },
  googleBroker: { searchGmail: mocks.search, sendGmail: mocks.send },
  verifyAnyGoogleCapability: mocks.verifyAny,
  verifyGoogleProposalCapability: mocks.verifyProposal,
}));
vi.mock("../../../../lib/google-write-approvals", () => ({
  createGoogleWriteApproval: mocks.createApproval,
}));

import { POST } from "./route";

function makeRequest(body: unknown, authorization?: string) {
  return new Request("http://localhost/api/google/broker", {
    method: "POST",
    headers: authorization ? { authorization } : {},
    body: JSON.stringify(body),
  });
}

describe("POST /api/google/broker", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verifyAny.mockResolvedValue({
      userId: "server-user",
      label: "personal",
      accountId: "account-1",
    });
    mocks.verifyProposal.mockResolvedValue({
      userId: "server-user",
      label: "personal",
      conversationId: "server-conversation",
      accountId: "google-account-1",
    });
    mocks.search.mockResolvedValue({ messages: [] });
    mocks.createApproval.mockResolvedValue({
      approvalId: "approval-1",
      expiresAt: "2030-01-01T00:00:00.000Z",
    });
  });

  it("uses only the signed capability identity and executes its mapped read operation", async () => {
    const response = await POST(
      makeRequest(
        {
          userId: "attacker",
          account: "official",
          operation: "gmail.search",
          input: { query: "hello" },
        },
        "Bearer signed-capability",
      ),
    );
    expect(response.status).toBe(200);
    expect(mocks.verifyAny).toHaveBeenCalledWith(
      "signed-capability",
      "gmail.search",
      { query: "hello" },
    );
    expect(mocks.search).toHaveBeenCalledWith(
      "server-user",
      "personal",
      "hello",
      20,
      "account-1",
    );
    await expect(response.json()).resolves.toEqual({
      result: { messages: [] },
    });
  });

  it("rejects a missing capability before accessing Google", async () => {
    const response = await POST(
      makeRequest({ operation: "gmail.search", input: { query: "hello" } }),
    );
    expect(response.status).toBe(401);
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it("stores write proposals against the server capability account and conversation", async () => {
    const input = {
      to: "person@example.com",
      subject: "Hello",
      body: "Exact approved text",
    };
    const response = await POST(
      makeRequest(
        { action: "propose", operation: "gmail.send", input },
        "Bearer proposal-capability",
      ),
    );
    expect(response.status).toBe(201);
    expect(mocks.verifyProposal).toHaveBeenCalledWith(
      "proposal-capability",
      "gmail.send",
    );
    expect(mocks.createApproval).toHaveBeenCalledWith({
      userId: "server-user",
      conversationId: "server-conversation",
      label: "personal",
      googleAccountId: "google-account-1",
      operation: "gmail.send",
      payload: input,
    });
    await expect(response.json()).resolves.toMatchObject({
      result: { approvalId: "approval-1" },
    });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  // ── Defect 2: GoogleInputValidationError → HTTP 400, NOT 401/403 ──

  it("returns HTTP 400 with INVALID_INPUT code when sendGmail throws GoogleInputValidationError", async () => {
    const { GoogleInputValidationError } = await import("../../../../lib/google-api");
    mocks.send.mockRejectedValueOnce(new GoogleInputValidationError("Recipient address contains illegal control characters."));
    const response = await POST(
      makeRequest(
        { operation: "gmail.send", input: { to: "user@example.com\x00", subject: "Hi", body: "Body" } },
        "Bearer signed-capability",
      ),
    );
    expect(response.status).toBe(400);
    const body = await response.json() as { code: string; error: string };
    expect(body.code).toBe("INVALID_INPUT");
    expect(body.error).toContain("control characters");
    // Must NOT trigger reconnect paths
    expect(response.status).not.toBe(401);
    expect(response.status).not.toBe(403);
  });

  it("returns HTTP 400 for invalid propose action value", async () => {
    const response = await POST(
      makeRequest(
        { action: "badaction", operation: "gmail.send", input: { to: "u@e.com", subject: "s", body: "b" } },
        "Bearer signed-capability",
      ),
    );
    expect(response.status).toBe(400);
    const body = await response.json() as { code: string };
    expect(body.code).toBe("INVALID_INPUT");
  });

  it("returns HTTP 400 for null input on propose action", async () => {
    const response = await POST(
      makeRequest(
        { action: "propose", operation: "gmail.send", input: null },
        "Bearer proposal-capability",
      ),
    );
    expect(response.status).toBe(400);
    const body = await response.json() as { code: string };
    expect(body.code).toBe("INVALID_INPUT");
    expect(mocks.createApproval).not.toHaveBeenCalled();
  });

  it("preserves HTTP 403 for RECONNECT_REQUIRED auth errors (not reclassified as 400)", async () => {
    const { GoogleAuthorizationError } = await import("../../../../lib/google-api");
    mocks.verifyAny.mockRejectedValueOnce(new GoogleAuthorizationError("RECONNECT_REQUIRED"));
    const response = await POST(
      makeRequest({ operation: "gmail.search", input: { query: "test" } }, "Bearer cap"),
    );
    expect(response.status).toBe(403);
    const body = await response.json() as { code: string };
    expect(body.code).toBe("RECONNECT_REQUIRED");
  });

  it("preserves SCOPE_REQUIRED (403), CONFIRMATION_REQUIRED (409), and other GoogleAuthorizationError (401) mappings", async () => {
    const { GoogleAuthorizationError } = await import("../../../../lib/google-api");

    mocks.verifyAny.mockRejectedValueOnce(new GoogleAuthorizationError("SCOPE_REQUIRED"));
    const scopeRes = await POST(makeRequest({ operation: "gmail.search", input: { query: "test" } }, "Bearer cap"));
    expect(scopeRes.status).toBe(403);
    await expect(scopeRes.json()).resolves.toMatchObject({ code: "SCOPE_REQUIRED" });

    mocks.verifyAny.mockRejectedValueOnce(new GoogleAuthorizationError("CONFIRMATION_REQUIRED"));
    const confirmRes = await POST(makeRequest({ operation: "gmail.send", input: { to: "a@b.com", subject: "s", body: "b" } }, "Bearer cap"));
    expect(confirmRes.status).toBe(409);
    await expect(confirmRes.json()).resolves.toMatchObject({ code: "CONFIRMATION_REQUIRED" });

    mocks.verifyAny.mockRejectedValueOnce(new GoogleAuthorizationError("INVALID_REQUEST"));
    const invalidRes = await POST(makeRequest({ operation: "gmail.search", input: { query: "test" } }, "Bearer cap"));
    expect(invalidRes.status).toBe(401);
    await expect(invalidRes.json()).resolves.toMatchObject({ code: "INVALID_REQUEST" });
  });

  // ── GoogleApiError status and code mappings ──

  it("returns HTTP 504 with TIMEOUT code when GoogleApiError TIMEOUT is thrown", async () => {
    const { GoogleApiError } = await import("../../../../lib/google-api");
    mocks.search.mockRejectedValueOnce(
      new GoogleApiError({
        category: "TIMEOUT",
        retryable: true,
        mayHaveExecuted: false,
        operation: "gmail.search",
        message: "The Google API request timed out.",
      }),
    );

    const response = await POST(
      makeRequest({ operation: "gmail.search", input: { query: "hello" } }, "Bearer signed-capability"),
    );
    expect(response.status).toBe(504);
    await expect(response.json()).resolves.toEqual({
      error: "The Google API request timed out.",
      code: "TIMEOUT",
    });
  });

  it("returns HTTP 429 with RATE_LIMITED code when GoogleApiError RATE_LIMITED is thrown", async () => {
    const { GoogleApiError } = await import("../../../../lib/google-api");
    mocks.search.mockRejectedValueOnce(
      new GoogleApiError({
        category: "RATE_LIMITED",
        status: 429,
        retryable: true,
        retryAfterMs: 30_000,
        mayHaveExecuted: false,
        operation: "gmail.search",
        message: "Google API rate limit exceeded (HTTP 429).",
      }),
    );

    const response = await POST(
      makeRequest({ operation: "gmail.search", input: { query: "hello" } }, "Bearer signed-capability"),
    );
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      error: "Google API rate limit exceeded (HTTP 429).",
      code: "RATE_LIMITED",
    });
  });

  it("returns HTTP 404 with NOT_FOUND code when GoogleApiError NOT_FOUND is thrown", async () => {
    const { GoogleApiError } = await import("../../../../lib/google-api");
    mocks.search.mockRejectedValueOnce(
      new GoogleApiError({
        category: "NOT_FOUND",
        status: 404,
        retryable: false,
        mayHaveExecuted: false,
        operation: "gmail.search",
        message: "The requested Google resource was not found (HTTP 404).",
      }),
    );

    const response = await POST(
      makeRequest({ operation: "gmail.search", input: { query: "hello" } }, "Bearer signed-capability"),
    );
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      error: "The requested Google resource was not found (HTTP 404).",
      code: "NOT_FOUND",
    });
  });

  it.each([
    { category: "UPSTREAM_ERROR", status: 500, message: "Google service returned an error (HTTP 500)." },
    { category: "NETWORK_ERROR", status: undefined, message: "A network error occurred while contacting Google." },
    { category: "INVALID_RESPONSE", status: 200, message: "Google returned an invalid response." },
    { category: "UPSTREAM_AUTH", status: 401, message: "Google rejected the access credential (HTTP 401)." },
    { category: "UPSTREAM_PERMISSION", status: 403, message: "Google denied permission for this operation (HTTP 403)." },
  ] as const)("returns HTTP 502 with $category code for other upstream GoogleApiError failures", async ({ category, status, message }) => {
    const { GoogleApiError } = await import("../../../../lib/google-api");
    mocks.search.mockRejectedValueOnce(
      new GoogleApiError({
        category,
        status,
        retryable: false,
        mayHaveExecuted: false,
        operation: "gmail.search",
        message,
      }),
    );

    const response = await POST(
      makeRequest({ operation: "gmail.search", input: { query: "hello" } }, "Bearer signed-capability"),
    );
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      error: message,
      code: category,
    });
  });
});
