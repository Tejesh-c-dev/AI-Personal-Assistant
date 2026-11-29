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
});
