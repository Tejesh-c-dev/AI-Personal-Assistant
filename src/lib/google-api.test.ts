import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ findGoogleAccount: vi.fn(), markGoogleAccountRevoked: vi.fn(), decrypt: vi.fn(() => "refresh-secret"), fetch: vi.fn(), insertValues: vi.fn(), returning: vi.fn() }));
vi.mock("./auth", () => ({ findGoogleAccount: mocks.findGoogleAccount, markGoogleAccountRevoked: mocks.markGoogleAccountRevoked, getGoogleConfig: () => ({ clientId: "client-id", clientSecret: "client-secret", redirectUri: "https://localhost/callback" }) }));
vi.mock("./google-token-crypto", () => ({ decryptGoogleRefreshToken: mocks.decrypt }));
vi.mock("./db", () => ({ getDatabase: () => ({ insert: () => ({ values: mocks.insertValues }), update: () => ({ set: () => ({ where: () => ({ returning: mocks.returning }) }) }) }) }));

import { GoogleApiError, GOOGLE_API_TIMEOUTS, GoogleAuthorizationError, GoogleInputValidationError, encodeMimeSubject, encodeMimeHeaderWords, hasAsciiControlChars, isValidRecipientAddress, googleBroker, googleReadBroker, issueGoogleCapability, issueGoogleProposalCapability, verifyGoogleCapability, verifyGoogleProposalCapability } from "./google-api";

const lastFetchCall = () => {
  const apiCall = mocks.fetch.mock.calls.at(-1);
  if (apiCall === undefined) {
    throw new Error("Expected fetch to have been called");
  }
  return apiCall;
};

const scopes = ["https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/calendar.events", "https://www.googleapis.com/auth/documents", "https://www.googleapis.com/auth/drive.readonly"];
const account = (overrides: Record<string, unknown> = {}) => ({ id: "account-1", userId: "user-1", identityId: "identity-1", connectionId: "connection-1", accountType: "personal", refreshTokenCiphertext: "ciphertext", grantedScopes: scopes, status: "active", updatedAt: new Date("2026-01-01T00:00:00.000Z"), ...overrides });

describe("Google API broker", () => {
  let binding = account();
  function setAccountFixture(row: ReturnType<typeof account>) {
    binding = row;
    mocks.findGoogleAccount.mockResolvedValue(row);
  }

  beforeEach(() => {
    vi.stubGlobal("fetch", mocks.fetch);
    mocks.findGoogleAccount.mockReset();
    mocks.decrypt.mockClear();
    setAccountFixture(account());
    mocks.markGoogleAccountRevoked.mockReset();
    mocks.fetch.mockReset();
    mocks.insertValues.mockReset().mockResolvedValue([]);
    mocks.returning.mockReset().mockResolvedValue([{ nonce: "capability-nonce" }]);
  });

  const brokerCases = [
    ["searchDocuments", ["doc", "exact", undefined]],
    ["searchGmail", ["q", 5]],
    ["getGmailMessage", ["m"]],
    ["getGmailMessageMetadata", ["m"]],
    ["listCalendarEvents", ["primary", undefined, undefined]],
    ["getCalendarEvent", ["event", "primary"]],
    ["getDocument", ["doc"]],
    ["exportDocument", ["doc", "text/plain"]],
    ["sendGmail", [{ to: "test@example.org", subject: "Subject", body: "Body" }]],
    ["createCalendarEvent", [{ summary: "Meeting" }, "primary"]],
    ["createDocument", ["Title"]],
    ["insertDocumentText", ["doc", "text"]],
  ] as const;

  it.each(brokerCases)("requires a full binding before acquiring credentials for %s", async (method, args) => {
    const original = account();
    const replacement = { ...original, identityId: "B", connectionId: "new" };
    // Invoke as an untyped caller to exercise runtime validation as well.
    const call = (...extra: unknown[]) =>
      Reflect.apply(googleBroker[method], googleBroker, ["user-1", "personal", ...args, ...extra]);
    for (const extra of [[], [original.id], [{ id: original.id, identityId: original.identityId }]]) {
      await expect(call(...extra)).rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    }
    expect(mocks.findGoogleAccount).not.toHaveBeenCalled();
    mocks.findGoogleAccount.mockResolvedValueOnce(original).mockResolvedValue(replacement);
    await expect(call(original)).rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    expect(mocks.decrypt).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("blocks a reconnect between approval consumption and write token acquisition", async () => {
    const expected = { id: "account-1", identityId: "identity-1", connectionId: "connection-1" };
    const payload = { to: "friend@example.test", subject: "Test", body: "Test" };
    setAccountFixture(account({ connectionId: "connection-2" }));
    await expect(issueGoogleCapability("user-1", "personal", ["gmail.send"], 60,
      { "gmail.send": JSON.stringify(payload) }, expected)).rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    mocks.findGoogleAccount.mockResolvedValueOnce(account());
    await expect(googleBroker.sendGmail("user-1", "personal", payload, expected))
      .rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("pins verified reads and metadata to the original connection and rejects legacy string IDs", async () => {
    vi.stubEnv("GOOGLE_CAPABILITY_SECRET", "synthetic-test-only-32-character-secret");
    const original = account({ id: "read-reconnect" });
    mocks.findGoogleAccount.mockResolvedValue(original);
    const token = await issueGoogleCapability("user-1", "personal", ["gmail.search"]);
    const verified = await verifyGoogleCapability(token, "user-1", "personal", "gmail.search");
    expect(verified).toEqual({ id: original.id, identityId: original.identityId, connectionId: original.connectionId });
    setAccountFixture(account({ id: original.id, identityId: "B", connectionId: "new" }));
    await expect(googleBroker.searchGmail("user-1", "personal", "test", 5, verified))
      .rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    await expect(googleBroker.getGmailMessageMetadata("user-1", "personal", "m", verified))
      .rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    await expect(googleBroker.searchGmail("user-1", "personal", "test", 5, original.id as never))
      .rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    expect(mocks.fetch).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });

  it.each(["before refresh", "during refresh"])("rejects a connection change %s on a read 401", async (phase) => {
    const a = account({ id: "retry-" + phase });
    const b = { ...a, identityId: "B", connectionId: "new" };
    mocks.findGoogleAccount.mockResolvedValue(a);
    mocks.fetch.mockResolvedValueOnce(Response.json({ access_token: "first" }))
      .mockImplementationOnce(async () => {
        if (phase === "before refresh") mocks.findGoogleAccount.mockResolvedValue(b);
        return Response.json({}, { status: 401 });
      }).mockImplementationOnce(async () => {
        mocks.findGoogleAccount.mockResolvedValue(b);
        return Response.json({ access_token: "second" });
      });
    await expect(googleBroker.getDocument("user-1", "personal", "doc", a))
      .rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    expect(mocks.fetch).toHaveBeenCalledTimes(phase === "before refresh" ? 2 : 3);
  });

  it("preserves B's cached token when A's refresh succeeds late at the same timestamp", async () => {
    const a = account({ id: "same-time-refresh" });
    const b = { ...a, identityId: "B", connectionId: "new" };
    const delayed = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    setAccountFixture(a);
    mocks.fetch.mockImplementationOnce(() => {
      started.resolve();
      return delayed.promise;
    }).mockResolvedValueOnce(Response.json({ access_token: "token-B" }))
      .mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({}));
    const old = googleBroker.getDocument("user-1", "personal", "doc", a);
    await started.promise;
    setAccountFixture(b);
    await googleBroker.getDocument("user-1", "personal", "doc", b);
    delayed.resolve(Response.json({ access_token: "late-A" }));
    await expect(old).rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    await googleBroker.getDocument("user-1", "personal", "doc", b);
    expect(mocks.fetch).toHaveBeenCalledTimes(4);
    for (const [, init] of mocks.fetch.mock.calls.slice(2)) {
      expect(init.headers.Authorization).toBe("Bearer token-B");
    }
  });

  it("does not revoke B or evict its token when A's delayed refresh fails", async () => {
    const a = account({ id: "stale-grant" });
    const b = { ...a, identityId: "B", connectionId: "new" };
    let current = a;
    mocks.findGoogleAccount.mockImplementation(async () => current);
    mocks.markGoogleAccountRevoked.mockImplementation(async (_user, _label, id, connectionId) => {
      if (id === current.id && connectionId === current.connectionId) current.status = "revoked";
    });
    let finish!: (response: Response) => void;
    const delayed = new Promise<Response>((resolve) => { finish = resolve; });
    mocks.fetch.mockReturnValueOnce(delayed)
      .mockResolvedValueOnce(Response.json({ access_token: "B-token", expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({}));
    const oldRead = googleBroker.getDocument("user-1", "personal", "doc", a);
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1));
    current = b;
    await googleBroker.getDocument("user-1", "personal", "doc", b);
    finish(Response.json({ error: "invalid_grant" }, { status: 400 }));
    await expect(oldRead).rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    expect(mocks.markGoogleAccountRevoked).toHaveBeenCalledWith("user-1", "personal", a.id, a.connectionId);
    expect(current.status).toBe("active");
    await googleBroker.getDocument("user-1", "personal", "doc", b);
    expect(mocks.fetch).toHaveBeenCalledTimes(4);
    expect(lastFetchCall()[1].headers.Authorization).toBe("Bearer B-token");
  });

  it("rejects missing scopes before requesting credentials", async () => {
    setAccountFixture(account({ grantedScopes: [] }));
    await expect(googleReadBroker.searchGmail("user-1", "personal", "hello", undefined, binding)).rejects.toMatchObject({ code: "SCOPE_REQUIRED" });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("refreshes once and reuses the access token for subsequent reads", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "access-secret", expires_in: 3600 }), { status: 200 }));
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ messages: [] }), { status: 200 }));
    await googleReadBroker.searchGmail("user-1", "personal", "hello", undefined, binding);
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ messages: [] }), { status: 200 }));
    await googleReadBroker.searchGmail("user-1", "personal", "world", undefined, binding);
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
    expect(mocks.fetch.mock.calls[1][1].headers.Authorization).toBe("Bearer access-secret");
  });

  it("logs Google retries and sanitized final API failures without request data", async () => {
    const makeToken = () => Response.json({ access_token: "synthetic-access-secret", expires_in: 3600 });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const random = vi.spyOn(Math, "random").mockReturnValue(0);

    try {
      setAccountFixture(account({ id: "account-observability-retry" }));
      mocks.fetch
        .mockResolvedValueOnce(makeToken())
        .mockResolvedValueOnce(new Response("private response body", { status: 429 }))
        .mockResolvedValueOnce(Response.json({ messages: [] }));
      await googleBroker.searchGmail("synthetic-user-id", "personal", "synthetic private subject", undefined, binding);

      setAccountFixture(account({ id: "account-observability-failure" }));
      mocks.fetch.mockReset()
        .mockResolvedValueOnce(makeToken())
        .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "private response body" } }), { status: 403 }));
      await googleBroker.searchGmail("synthetic-user-id", "personal", "synthetic private subject", undefined, binding).catch((failure: unknown) => failure);

      const retries = warn.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
      const failures = error.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
      expect(retries).toContainEqual(expect.objectContaining({
        event: "google.api.retry",
        operation: "gmail.search",
        retryAttempt: 2,
        errorCategory: "rate_limited",
      }));
      expect(failures).toContainEqual(expect.objectContaining({
        event: "google.api.completed",
        operation: "gmail.search",
        outcome: "failure",
        errorCategory: "upstream_permission",
        statusCode: 403,
      }));
      expect(JSON.stringify([...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]))
        .not.toMatch(/synthetic-user-id|synthetic private subject|private response body|access-secret|Bearer/);
    } finally {
      info.mockRestore();
      warn.mockRestore();
      error.mockRestore();
      random.mockRestore();
    }
  });

  it("marks an invalid grant revoked and returns a sanitized reconnect error", async () => {
    setAccountFixture(account({ id: "account-invalid-grant" }));
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: "invalid_grant", error_description: "private upstream detail" }), { status: 400 }));
    await expect(googleReadBroker.searchGmail("user-1", "personal", "hello", undefined, binding)).rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    expect(mocks.markGoogleAccountRevoked).toHaveBeenCalledWith("user-1", "personal", "account-invalid-grant", "connection-1");
  });

  it("rejects revoked accounts", async () => {
    setAccountFixture(account({ status: "revoked" }));
    await expect(googleReadBroker.searchGmail("user-1", "personal", "hello", undefined, binding)).rejects.toBeInstanceOf(GoogleAuthorizationError);
  });

  it("rejects missing or malformed credentials before resolving an account", async () => {
    process.env.GOOGLE_CAPABILITY_SECRET = "a-test-secret-that-is-at-least-32-characters-long";
    mocks.findGoogleAccount.mockClear();
    for (const token of ["", "invalid"]) {
      await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.search"))
        .rejects.toMatchObject({ code: "INVALID_REQUEST" });
      await expect(verifyGoogleProposalCapability(token, "gmail.send"))
        .rejects.toBeInstanceOf(Error);
    }
    expect(mocks.findGoogleAccount).not.toHaveBeenCalled();
  });

  it("binds signed capabilities to user, label, operation, and expiry", async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));
    process.env.GOOGLE_CAPABILITY_SECRET = "a-test-secret-that-is-at-least-32-characters-long";
    const token = await issueGoogleCapability("user-1", "personal", ["gmail.search"], 1);
    setAccountFixture(account({ id: "replacement-account" }));
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.search")).rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    setAccountFixture(account());
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.search")).resolves.toEqual({ id: "account-1", identityId: "identity-1", connectionId: "connection-1" });
    mocks.returning.mockResolvedValueOnce([]);
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.search")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(verifyGoogleCapability(token, "user-2", "personal", "gmail.search")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(verifyGoogleCapability(token, "user-1", "official", "gmail.search")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.get")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    vi.setSystemTime(Date.now() + 1000);
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.search")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  });

  it("requires a one time write grant bound to the exact payload", async () => {
    process.env.GOOGLE_CAPABILITY_SECRET = "a-test-secret-that-is-at-least-32-characters-long";
    const payload = { to: "person@example.com", subject: "Hello", body: "Approved text" };
    const grant = { "gmail.send": JSON.stringify(payload) };
    await expect(issueGoogleCapability("user-1", "personal", ["gmail.send"], 60, grant))
      .rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    const token = await issueGoogleCapability("user-1", "personal", ["gmail.send"], 60, grant, binding);
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.send", { ...payload, body: "changed" })).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.send", payload)).resolves.toEqual({ id: "account-1", identityId: "identity-1", connectionId: "connection-1" });
    mocks.returning.mockResolvedValueOnce([]);
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.send", payload)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
  });

  it("rejects issuing a confirmed capability after the selected account was replaced", async () => {
    process.env.GOOGLE_CAPABILITY_SECRET = "a-test-secret-that-is-at-least-32-characters-long";
    setAccountFixture(account({ id: "replacement-account" }));
    await expect(issueGoogleCapability("user-1", "personal", ["gmail.send"], 300, { "gmail.send": "{}" }, account({ id: "original-account" })))
      .rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });

  it("invalidates execution and proposal capabilities when an account row is replaced in place", async () => {
    process.env.GOOGLE_CAPABILITY_SECRET = "a-test-secret-that-is-at-least-32-characters-long";
    const originalVersion = new Date("2026-01-01T00:00:00.000Z");
    setAccountFixture(account({ id: "same-account-id", updatedAt: originalVersion }));
    const executionToken = await issueGoogleCapability("user-1", "personal", ["gmail.search"]);
    const proposalToken = await issueGoogleProposalCapability("user-1", "personal", "gmail.send", "conversation-1");

    setAccountFixture(account({ id: "same-account-id", identityId: "replacement-identity", updatedAt: originalVersion }));
    await expect(verifyGoogleCapability(executionToken, "user-1", "personal", "gmail.search"))
      .rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    await expect(verifyGoogleProposalCapability(proposalToken, "gmail.send"))
      .rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
  });

  it("rejects execution for a confirmed write when the selected account was replaced", async () => {
    setAccountFixture(account({ id: "replacement-account" }));
    await expect(googleReadBroker.sendGmail("user-1", "personal", { to: "a@example.com", subject: "Hi", body: "Approved" }, account({ id: "original-account" })))
      .rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("does not let a read capability authorize a write", async () => {
    process.env.GOOGLE_CAPABILITY_SECRET = "a-test-secret-that-is-at-least-32-characters-long";
    const token = await issueGoogleCapability("user-1", "personal", ["gmail.search"]);
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.send", { to: "x", subject: "x", body: "x" })).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
  });

  it("keeps docs.search read-only and binds its capability to the expected account", async () => {
    process.env.GOOGLE_CAPABILITY_SECRET = "a-test-secret-that-is-at-least-32-characters-long";
    const token = await issueGoogleCapability("user-1", "personal", ["docs.search"]);
    await expect(verifyGoogleCapability(token, "user-1", "personal", "docs.search")).resolves.toEqual({ id: "account-1", identityId: "identity-1", connectionId: "connection-1" });
    await expect(verifyGoogleCapability(token, "user-1", "personal", "docs.insert", { documentId: "DOC1", text: "change" }))
      .rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
  });
  it("builds docs.get using docs.googleapis.com, not www.googleapis.com", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "access-secret", expires_in: 3600 }), { status: 200 }));
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ documentId: "DOC1", title: "Test Doc", revisionId: "rev1" }), { status: 200 }));
    await googleReadBroker.getDocument("user-1", "personal", "DOC1", binding);
    const apiCall = lastFetchCall();
    expect(String(apiCall[0])).toMatch(/^https:\/\/docs\.googleapis\.com\/v1\/documents\/DOC1/);
    expect(String(apiCall[0])).not.toContain("www.googleapis.com");
  });

  it("builds docs.create using docs.googleapis.com, not www.googleapis.com", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "access-secret", expires_in: 3600 }), { status: 200 }));
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ documentId: "NEWDOC1", title: "My Doc" }), { status: 200 }));
    await googleReadBroker.createDocument("user-1", "personal", "My Doc", binding);
    const apiCall = lastFetchCall();
    expect(String(apiCall[0])).toMatch(/^https:\/\/docs\.googleapis\.com\/v1\/documents$/);
    expect(String(apiCall[0])).not.toContain("www.googleapis.com");
  });

  it("keeps docs.export using www.googleapis.com (Drive API, not Docs API)", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "access-secret", expires_in: 3600 }), { status: 200 }));
    mocks.fetch.mockResolvedValueOnce(new Response("document plain text", { status: 200 }));
    await googleReadBroker.exportDocument("user-1", "personal", "DOC1", "text/plain", binding);
    const apiCall = lastFetchCall();
    expect(String(apiCall[0])).toMatch(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/DOC1\/export/);
    expect(String(apiCall[0])).not.toContain("docs.googleapis.com");
  });

  it("searches exact Google Doc names with scoped fields, page size, and escaping", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "access-secret", expires_in: 3600 }), { status: 200 }));
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ files: [{ id: "DOC1" }] }), { status: 200 }));
    await googleBroker.searchDocuments("user-1", "personal", "O'\u0027Reilly \\\\ notes", "exact", "next", account());
    const url = new URL(String(lastFetchCall()[0]));
    expect(url.origin + url.pathname).toBe("https://www.googleapis.com/drive/v3/files");
    expect(url.searchParams.get("q")).toContain("mimeType = 'application/vnd.google-apps.document' and trashed = false");
    expect(url.searchParams.get("q")).toContain("name = 'O\\'\\'Reilly \\\\\\\\ notes'");
    expect(url.searchParams.get("pageSize")).toBe("10");
    expect(url.searchParams.get("pageToken")).toBe("next");
    expect(url.searchParams.get("fields")).toBe("nextPageToken,files(id,name,mimeType,modifiedTime,webViewLink)");
  });

  it("uses partial name match and requires persisted drive.readonly", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "access-secret", expires_in: 3600 }), { status: 200 }));
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ files: [] }), { status: 200 }));
    await googleBroker.searchDocuments("user-1", "personal", "budget", "partial", undefined, binding);
    expect(new URL(String(lastFetchCall()[0])).searchParams.get("q")).toContain("name contains 'budget'");
    setAccountFixture(account({ grantedScopes: scopes.filter((scope) => !scope.endsWith("drive.readonly")) }));
    await expect(googleBroker.searchDocuments("user-1", "personal", "budget", undefined, undefined, binding)).rejects.toMatchObject({ code: "SCOPE_REQUIRED" });
  });

  it("does not search through a replacement Google account", async () => {
    setAccountFixture(account({ id: "other-account" }));
    await expect(googleBroker.searchDocuments("user-1", "personal", "budget", "exact", undefined, account()))
      .rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  describe("sendGmail MIME hardening", () => {
    beforeEach(() => {
      mocks.fetch.mockImplementation((url: string | URL) => {
        const urlStr = String(url);
        if (urlStr.includes("oauth2.googleapis.com/token")) {
          return Promise.resolve(new Response(JSON.stringify({ access_token: "access-secret", expires_in: 3600 }), { status: 200 }));
        }
        return Promise.resolve(new Response(JSON.stringify({ id: "msg-123" }), { status: 200 }));
      });
    });

    it("successfully sends normal email with ASCII subject and builds standard MIME message", async () => {
      const result = await googleBroker.sendGmail("user-1", "personal", {
        to: "alice@example.com",
        subject: "Meeting Tomorrow",
        body: "Hello Alice,\r\nLooking forward to catching up.",
      }, binding);

      expect(result).toEqual({ id: "msg-123" });
      const apiCall = lastFetchCall();
      expect(String(apiCall[0])).toBe("https://www.googleapis.com/gmail/v1/users/me/messages/send");
      expect(apiCall[1].method).toBe("POST");

      const parsedPayload = JSON.parse(apiCall[1].body);
      const mime = Buffer.from(parsedPayload.raw, "base64url").toString("utf-8");
      expect(mime).toContain("To: alice@example.com\r\n");
      expect(mime).toContain("Subject: Meeting Tomorrow\r\n");
      expect(mime).toContain("MIME-Version: 1.0\r\n");
      expect(mime).toContain("Content-Type: text/plain; charset=UTF-8\r\n\r\n");
      expect(mime).toContain("Hello Alice,\r\nLooking forward to catching up.");
    });

    // ── Defect 2: Input validation must throw GoogleInputValidationError, not GoogleAuthorizationError ──

    it("rejects CR/LF/NUL/TAB and other ASCII control characters in recipient — throws INVALID_INPUT not INVALID_REQUEST", async () => {
      mocks.fetch.mockClear();
      const controlCharCases = [
        // CR and LF (original injection vectors)
        "victim@example.com\r\nBcc: evil@example.com",
        "victim@example.com\nBcc: evil@example.com",
        "victim@example.com\rBcc: evil@example.com",
        "victim@example.com\r\n",
        "\nuser@example.com",
        // Defect 3: other ASCII control characters
        "user@example.com\x00",           // NUL
        "\x09user@example.com",           // TAB
        "user@example.com\x0B",           // VT
        "user@example.com\x1F",           // US
        "user@example.com\x7F",           // DEL
        // Control char in display name
        "Bad\x01Name <user@example.com>",
      ];

      for (const to of controlCharCases) {
        const err = await googleBroker.sendGmail("user-1", "personal", {
          to,
          subject: "Normal Subject",
          body: "Normal Body",
        }, binding).catch((e: unknown) => e);
        expect(err, `expected GoogleInputValidationError for to=${JSON.stringify(to)}`).toBeInstanceOf(GoogleInputValidationError);
        expect((err as GoogleInputValidationError).code).toBe("INVALID_INPUT");
      }
      expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it("rejects CR/LF/NUL/TAB and other ASCII control characters in subject — throws INVALID_INPUT not INVALID_REQUEST", async () => {
      mocks.fetch.mockClear();
      const controlCharCases = [
        "Normal Subject\r\nBcc: evil@example.com",
        "Normal Subject\nInjected-Header: evil",
        "Normal Subject\rInjected-Header: evil",
        "Subject\r\n\r\nInjected Body",
        // Defect 3: other ASCII control characters
        "Subject\x00with-nul",            // NUL
        "Subject\x09with-tab",            // TAB
        "Subject\x0B",                    // VT
        "Subject\x1F",                    // US
        "Subject\x7F",                    // DEL
      ];

      for (const subject of controlCharCases) {
        const err = await googleBroker.sendGmail("user-1", "personal", {
          to: "victim@example.com",
          subject,
          body: "Normal Body",
        }, binding).catch((e: unknown) => e);
        expect(err, `expected GoogleInputValidationError for subject=${JSON.stringify(subject)}`).toBeInstanceOf(GoogleInputValidationError);
        expect((err as GoogleInputValidationError).code).toBe("INVALID_INPUT");
      }
      expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it("rejects malformed recipient addresses — throws INVALID_INPUT not INVALID_REQUEST", async () => {
      mocks.fetch.mockClear();
      const malformedAddresses = [
        "not-an-email",
        "@example.com",
        "user@",
        "user@example",
        "user@.com",
        "user@example..com",
        "user @example.com",
        "user@example .com",
        "",
        "   ",
        "user@example.com,",
        ",user@example.com",
        "user@example.com,,other@example.com",
        "John <john@example.com",
        "john@example.com>",
        "<invalid-no-at>",
      ];

      for (const to of malformedAddresses) {
        const err = await googleBroker.sendGmail("user-1", "personal", {
          to,
          subject: "Normal Subject",
          body: "Normal Body",
        }, binding).catch((e: unknown) => e);
        expect(err, `expected GoogleInputValidationError for to=${JSON.stringify(to)}`).toBeInstanceOf(GoogleInputValidationError);
        expect((err as GoogleInputValidationError).code).toBe("INVALID_INPUT");
      }
      expect(mocks.fetch).not.toHaveBeenCalled();
    });

    it("accepts valid address formats including display names and multiple recipients", async () => {
      const validRecipients = [
        "User <user@example.com>",
        "\"Doe, Jane\" <jane.doe@example.com>",
        "user1@example.com, user2@example.com",
        "First <first@example.com>, Second <second@example.com>",
        "user+tag@sub.domain.org",
      ];

      for (const to of validRecipients) {
        await expect(
          googleBroker.sendGmail("user-1", "personal", {
            to,
            subject: "Valid Recipient Test",
            body: "Body",
          }, binding)
        ).resolves.toEqual({ id: "msg-123" });
      }
    });

    // ── Defect 1: RFC 2047 subject encoding with per-word 75-char limit ──

    it("returns ASCII subjects unchanged (no encoding)", async () => {
      const { encodeMimeSubject: encode } = await import("./google-api");
      expect(encode("Hello, World!")).toBe("Hello, World!");
      expect(encode("Meeting Tomorrow @ 3pm")).toBe("Meeting Tomorrow @ 3pm");
      expect(encode("")).toBe("");
    });

    it("encodes short Unicode subjects as a single valid encoded-word ≤ 75 chars", async () => {
      const cases = [
        "こんにちは",    // Japanese
        "Héllo",         // accented
        "🚀",            // emoji (4-byte UTF-8)
        "Ü",             // 2-byte
      ];
      for (const subject of cases) {
        const encoded = encodeMimeSubject(subject);
        // Must be a single encoded-word
        expect(encoded).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/]+=*\?=$/);
        // Must be ≤ 75 chars
        expect(encoded.length).toBeLessThanOrEqual(75);
        // Must round-trip
        const b64 = encoded.slice(10, -2);
        expect(Buffer.from(b64, "base64").toString("utf-8")).toBe(subject);
      }
    });

    it("splits long Unicode subjects into multiple encoded-words each ≤ 75 chars, joined by CRLF-space", async () => {
      // 50 Japanese characters → well over 45 bytes per chunk → must split
      const longJapanese = "あ".repeat(50);
      const encoded = encodeMimeSubject(longJapanese);
      const words = encoded.split("\r\n ");
      expect(words.length).toBeGreaterThan(1);
      for (const word of words) {
        expect(word).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/]+=*\?=$/);
        expect(word.length).toBeLessThanOrEqual(75);
      }
      // Round-trip: concatenate all decoded chunks
      const decoded = words
        .map((w) => Buffer.from(w.slice(10, -2), "base64").toString("utf-8"))
        .join("");
      expect(decoded).toBe(longJapanese);
    });

    it("splits long emoji subjects correctly (never mid-surrogate-pair)", async () => {
      const emojiSubject = "🎉".repeat(20); // 4 bytes each × 20 = 80 bytes, must split
      const encoded = encodeMimeSubject(emojiSubject);
      const words = encoded.split("\r\n ");
      expect(words.length).toBeGreaterThan(1);
      const decoded = words.map((w) => Buffer.from(w.slice(10, -2), "base64").toString("utf-8")).join("");
      expect(decoded).toBe(emojiSubject);
    });

    it("does not encode pure ASCII subjects that happen to contain non-ASCII-looking escapes", async () => {
      const ascii = "Re: [JIRA-123] Fix the bug (urgent)";
      expect(encodeMimeSubject(ascii)).toBe(ascii);
    });

    it("correctly encodes short non-ASCII subjects in a single encoded-word and round-trips", async () => {
      await googleBroker.sendGmail("user-1", "personal", {
        to: "recipient@example.com",
        subject: "こんにちは世界",
        body: "Unicode test body",
      }, binding);
      const mime = Buffer.from(JSON.parse(lastFetchCall()[1].body).raw, "base64url").toString("utf-8");
      const match = mime.match(/Subject: (=\?UTF-8\?B\?[^\r]+?)(?:\r\n)/);
      expect(match).not.toBeNull();
      // Each encoded-word must be ≤ 75 chars
      const words = match![1].split("\r\n ");
      for (const w of words) expect(w.length).toBeLessThanOrEqual(75);
      // Round-trip
      const decoded = words.map((w) => Buffer.from(w.slice(10, -2), "base64").toString("utf-8")).join("");
      expect(decoded).toBe("こんにちは世界");
    });

    it("correctly encodes a mixed ASCII+Unicode subject via sendGmail and round-trips", async () => {
      const subject = "Café au lait & Crème brûlée";
      await googleBroker.sendGmail("user-1", "personal", { to: "r@example.com", subject, body: "b" }, binding);
      const mime = Buffer.from(JSON.parse(lastFetchCall()[1].body).raw, "base64url").toString("utf-8");
      const match = mime.match(/Subject: (=\?UTF-8\?B\?[A-Za-z0-9+/]+=*\?=)/);
      expect(match).not.toBeNull();
      const decoded = Buffer.from(match![1].slice(10, -2), "base64").toString("utf-8");
      expect(decoded).toBe(subject);
    });

    // ── Defect 4: Non-ASCII display names must be RFC 2047 encoded in To header ──

    it("RFC 2047 encodes non-ASCII display names in the To header", async () => {
      await googleBroker.sendGmail("user-1", "personal", {
        to: "Jürgen <jurgen@example.com>",
        subject: "Hello",
        body: "Body",
      }, binding);
      const mime = Buffer.from(JSON.parse(lastFetchCall()[1].body).raw, "base64url").toString("utf-8");
      // Display name must be encoded; raw 'ü' must NOT appear in To header
      const toLine = mime.split("\r\n").find((l) => l.startsWith("To:"))!;
      expect(toLine).not.toContain("Jürgen");
      expect(toLine).toContain("=?UTF-8?B?");
      expect(toLine).toContain("<jurgen@example.com>");
    });

    it("RFC 2047 encodes non-ASCII quoted display names in the To header", async () => {
      await googleBroker.sendGmail("user-1", "personal", {
        to: "\"Jürgen, Jr.\" <jurgen@example.com>",
        subject: "Hello",
        body: "Body",
      }, binding);
      const mime = Buffer.from(JSON.parse(lastFetchCall()[1].body).raw, "base64url").toString("utf-8");
      const toLine = mime.split("\r\n").find((l) => l.startsWith("To:"))!;
      expect(toLine).not.toContain("ü");
      expect(toLine).toContain("=?UTF-8?B?");
    });

    it("preserves pure ASCII display names verbatim in the To header", async () => {
      await googleBroker.sendGmail("user-1", "personal", {
        to: "Alice Smith <alice@example.com>",
        subject: "Hello",
        body: "Body",
      }, binding);
      const mime = Buffer.from(JSON.parse(lastFetchCall()[1].body).raw, "base64url").toString("utf-8");
      const toLine = mime.split("\r\n").find((l) => l.startsWith("To:"))!;
      expect(toLine).toContain("Alice Smith <alice@example.com>");
    });

    // ── Defect 4: Escaped quotes in quoted display names ──

    it("accepts valid backslash-escaped quotes and commas inside quoted display names", async () => {
      const validCases = [
        "\"Doe, \\\"Jane\\\"\" <jane@example.com>",   // "Doe, \"Jane\""
        "\"\\\"Bob\\\", Alice\" <alice@example.com>",  // "\"Bob\", Alice"
      ];
      for (const to of validCases) {
        await expect(
          googleBroker.sendGmail("user-1", "personal", { to, subject: "Test", body: "Body" }, binding)
        ).resolves.toEqual({ id: "msg-123" });
      }
    });

    it("rejects display names with unescaped interior quotes", async () => {
      const invalidCases = [
        "\"un\"escaped\" <user@example.com>",          // unescaped interior "
        "\"dangling\\ <user@example.com>",             // trailing backslash (closes quote early or malformed)
      ];
      for (const to of invalidCases) {
        const err = await googleBroker.sendGmail("user-1", "personal", { to, subject: "Test", body: "Body" }, binding)
          .catch((e: unknown) => e);
        expect(err, `expected GoogleInputValidationError for: ${to}`).toBeInstanceOf(GoogleInputValidationError);
        expect((err as GoogleInputValidationError).code).toBe("INVALID_INPUT");
      }
    });

    // ── hasAsciiControlChars utility ──

    it("hasAsciiControlChars detects NUL, CR, LF, TAB, VT, DEL and other C0 controls", () => {
      expect(hasAsciiControlChars("\x00")).toBe(true);  // NUL
      expect(hasAsciiControlChars("\r")).toBe(true);    // CR
      expect(hasAsciiControlChars("\n")).toBe(true);    // LF
      expect(hasAsciiControlChars("\t")).toBe(true);    // TAB
      expect(hasAsciiControlChars("\x0B")).toBe(true);  // VT
      expect(hasAsciiControlChars("\x1F")).toBe(true);  // US
      expect(hasAsciiControlChars("\x7F")).toBe(true);  // DEL
      expect(hasAsciiControlChars("hello")).toBe(false);
      expect(hasAsciiControlChars("Jürgen")).toBe(false);
      expect(hasAsciiControlChars("")).toBe(false);
    });

    // ── isValidRecipientAddress rejects control characters at all positions ──

    it("isValidRecipientAddress rejects control characters in display names and addresses", () => {
      expect(isValidRecipientAddress("Bad\x00Name <user@example.com>")).toBe(false);
      expect(isValidRecipientAddress("user@example.com\x09")).toBe(false);  // trailing TAB
      expect(isValidRecipientAddress("user@example.com\x7F")).toBe(false);  // DEL
      expect(isValidRecipientAddress("Good <user@example.com>")).toBe(true);
    });

    // ── encodeMimeHeaderWords: exact encoded-word length limit ──

    it("each encoded-word from encodeMimeHeaderWords is at most 75 characters", () => {
      // A string requiring many chunks
      const input = "α".repeat(100); // 2 bytes each × 100 = 200 bytes
      const encoded = encodeMimeHeaderWords(input);
      const words = encoded.split("\r\n ");
      for (const word of words) {
        expect(word.length).toBeLessThanOrEqual(75);
      }
    });
  });

  describe("Google API Error Classification, Timeouts & Write Safety", () => {
    const tokenOk = () => new Response(JSON.stringify({ access_token: "access-secret", expires_in: 3600 }), { status: 200 });

    it.each([
      { status: 403, category: "UPSTREAM_PERMISSION", retryable: false, body: { error: { message: "secret upstream 403 detail" } } },
      { status: 404, category: "NOT_FOUND", retryable: false, body: { error: { message: "secret upstream 404 detail" } } },
    ] as const)("classifies HTTP $status (non-retryable) read errors into GoogleApiError without exposing upstream bodies", async ({ status, category, retryable, body }) => {
      setAccountFixture(account({ id: `account-read-${status}` }));
      mocks.fetch
        .mockResolvedValueOnce(tokenOk())
        .mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));

      const err = await googleBroker.searchGmail("user-1", "personal", "hello", undefined, binding).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GoogleApiError);
      expect(err).not.toBeInstanceOf(GoogleAuthorizationError);
      const apiErr = err as GoogleApiError;
      expect(apiErr.status).toBe(status);
      expect(apiErr.category).toBe(category);
      expect(apiErr.retryable).toBe(retryable);
      expect(apiErr.mayHaveExecuted).toBe(false);
      expect(apiErr.message).not.toContain("secret");
      expect(mocks.markGoogleAccountRevoked).not.toHaveBeenCalled();
    });

    it.each([
      { status: 429, category: "RATE_LIMITED", retryable: true, headers: { "Retry-After": "42" }, retryAfterMs: 42_000, body: { error: { message: "secret quota detail" } } },
      { status: 500, category: "UPSTREAM_ERROR", retryable: true, body: { error: { message: "secret 500 stack" } } },
      { status: 503, category: "UPSTREAM_ERROR", retryable: true, headers: { "Retry-After": "15" }, retryAfterMs: 15_000, body: { error: { message: "secret 503 detail" } } },
    ] as const)("classifies HTTP $status (retryable) read errors into GoogleApiError; exhausts retries and preserves error metadata", async ({ status, category, retryable, body, ...rest }) => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0); // zero jitter → zero backoff delay
      try {
        setAccountFixture(account({ id: `account-read-retry-${status}` }));
        const errResponse = () => new Response(JSON.stringify(body), { status, headers: "headers" in rest ? rest.headers : undefined });
        // 1 token + 3 error responses (exhausts maxAttempts=3 for reads)
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockResolvedValueOnce(errResponse())
          .mockResolvedValueOnce(errResponse())
          .mockResolvedValueOnce(errResponse());

        const promise = googleBroker.searchGmail("user-1", "personal", "hello", undefined, binding).catch((e: unknown) => e);
        // Advance timers past maximum possible Retry-After delay (3,600,000ms) to cover all retries
        await vi.advanceTimersByTimeAsync(3_600_001 * 3);
        const err = await promise;
        expect(err).toBeInstanceOf(GoogleApiError);
        expect(err).not.toBeInstanceOf(GoogleAuthorizationError);
        const apiErr = err as GoogleApiError;
        expect(apiErr.status).toBe(status);
        expect(apiErr.category).toBe(category);
        expect(apiErr.retryable).toBe(retryable);
        expect(apiErr.mayHaveExecuted).toBe(false);
        if ("retryAfterMs" in rest) {
          expect(apiErr.retryAfterMs).toBe(rest.retryAfterMs);
        }
        expect(apiErr.message).not.toContain("secret");
        expect(mocks.markGoogleAccountRevoked).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    }, 10_000);

    it("classifies HTTP 401 read errors: evicts token, refreshes, retries once, then throws UPSTREAM_AUTH on second 401", async () => {
      setAccountFixture(account({ id: "account-read-401" }));
      mocks.fetch
        .mockResolvedValueOnce(tokenOk())          // initial token fetch
        .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "secret 401" } }), { status: 401 }))  // attempt 1 → 401
        .mockResolvedValueOnce(tokenOk())          // token refresh after eviction
        .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "secret 401 again" } }), { status: 401 })); // attempt 2 → 401 again → throw

      const err = await googleBroker.searchGmail("user-1", "personal", "hello", undefined, binding).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GoogleApiError);
      expect(err).not.toBeInstanceOf(GoogleAuthorizationError);
      const apiErr = err as GoogleApiError;
      expect(apiErr.status).toBe(401);
      expect(apiErr.category).toBe("UPSTREAM_AUTH");
      expect(apiErr.retryable).toBe(false);
      expect(apiErr.mayHaveExecuted).toBe(false);
      expect(apiErr.message).not.toContain("secret");
      expect(mocks.markGoogleAccountRevoked).not.toHaveBeenCalled();
    });

    it("classifies network failures and invalid JSON responses as GoogleApiError", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0); // zero jitter
      try {
        setAccountFixture(account({ id: "account-net-invalid" }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          // 3 network failures exhaust maxAttempts=3 for reads (backoff is 0 due to Math.random=0)
          .mockRejectedValueOnce(new TypeError("fetch failed: ECONNRESET"))
          .mockRejectedValueOnce(new TypeError("fetch failed: ECONNRESET"))
          .mockRejectedValueOnce(new TypeError("fetch failed: ECONNRESET"));

        const netPromise = googleBroker.searchGmail("user-1", "personal", "hello", undefined, binding).catch((e: unknown) => e);
        // Advance timers to settle zero-delay backoff sleeps between retries
        await vi.advanceTimersByTimeAsync(10);
        const netErr = await netPromise;
        expect(netErr).toBeInstanceOf(GoogleApiError);
        expect((netErr as GoogleApiError).category).toBe("NETWORK_ERROR");
        expect((netErr as GoogleApiError).retryable).toBe(true);
        expect((netErr as GoogleApiError).mayHaveExecuted).toBe(false);

        mocks.fetch.mockResolvedValueOnce(new Response("<html>not json</html>", { status: 200 }));
        const invalidErr = await googleBroker.searchGmail("user-1", "personal", "hello", undefined, binding).catch((e: unknown) => e);
        expect(invalidErr).toBeInstanceOf(GoogleApiError);
        expect((invalidErr as GoogleApiError).category).toBe("INVALID_RESPONSE");
        expect((invalidErr as GoogleApiError).status).toBe(200);
        expect((invalidErr as GoogleApiError).retryable).toBe(false);
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    });

    it("enforces bounded timeouts on accessToken and apiRequest and distinguishes TIMEOUT from API errors", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0); // zero jitter so backoff sleeps are 0ms
      try {
        setAccountFixture(account({ id: "account-timeout-token" }));
        mocks.fetch.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
        }));

        const tokenPromise = googleBroker.searchGmail("user-1", "personal", "hello", undefined, binding).catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(GOOGLE_API_TIMEOUTS.tokenMs + 1);
        const tokenErr = await tokenPromise;
        expect(tokenErr).toBeInstanceOf(GoogleApiError);
        expect((tokenErr as GoogleApiError).category).toBe("TIMEOUT");
        expect((tokenErr as GoogleApiError).mayHaveExecuted).toBe(false);
        expect((tokenErr as GoogleApiError).operation).toBe("oauth.token");

        // For the read timeout test, provide 3 hanging fetches (one per retry attempt) so all 3
        // attempts can be timed out in sequence; advance timers past readMs * 3 to exhaust retries.
        const hangingFetch = (_url: unknown, init: { signal?: AbortSignal } | undefined) => new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
        });
        setAccountFixture(account({ id: "account-timeout-read" }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockImplementation(hangingFetch);

        const readPromise = googleBroker.searchGmail("user-1", "personal", "hello", undefined, binding).catch((e: unknown) => e);
        // Advance enough for all 3 timeout+backoff cycles (readMs + small buffer for 0ms backoffs)
        await vi.advanceTimersByTimeAsync((GOOGLE_API_TIMEOUTS.readMs + 1) * 3 + 100);
        const readErr = await readPromise;
        expect(readErr).toBeInstanceOf(GoogleApiError);
        expect((readErr as GoogleApiError).category).toBe("TIMEOUT");
        expect((readErr as GoogleApiError).mayHaveExecuted).toBe(false);
        expect((readErr as GoogleApiError).operation).toBe("gmail.search");
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    });

    it("prevents a Google write cancelled while waiting for OAuth refresh", async () => {
      const { UndispatchedWriteAbort } = await import("./google-api");
      setAccountFixture(account({ id: "cancel-write-refresh" }));
      const caller = new AbortController();
      const refresh = Promise.withResolvers<Response>();
      mocks.fetch.mockReturnValueOnce(refresh.promise);
      const write = googleBroker.createDocument("user-1", "personal", "Title", binding, caller.signal);
      try {
        await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce());
        caller.abort();
        await expect(write).rejects.toBeInstanceOf(UndispatchedWriteAbort);
      } finally {
        refresh.resolve(tokenOk());
      }
      expect(mocks.fetch).toHaveBeenCalledOnce();
    });

    it("propagates caller cancellation signals to fetch and cleans up abort listeners", async () => {
      setAccountFixture(account({ id: "account-cancel-signal" }));
      const caller = new AbortController();
      const removeSpy = vi.spyOn(caller.signal, "removeEventListener");

      mocks.fetch
        .mockResolvedValueOnce(tokenOk())
        .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
        }));

      const promise = googleBroker.searchGmail("user-1", "personal", "hello", 10, binding, caller.signal).catch((e: unknown) => e);
      await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
      caller.abort();
      const err = await promise;
      expect(err).toBeInstanceOf(DOMException);
      expect((err as DOMException).name).toBe("AbortError");
      expect(err).not.toBeInstanceOf(GoogleApiError);
      expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    });

    it("never automatically retries write operations and sets mayHaveExecuted accurately", async () => {
      const writeOps = [
        { name: "gmail.send", run: () => googleBroker.sendGmail("user-1", "personal", { to: "a@example.com", subject: "Hi", body: "Body" }, binding) },
        { name: "calendar.create", run: () => googleBroker.createCalendarEvent("user-1", "personal", { summary: "Sync" }, undefined, binding) },
        { name: "docs.create", run: () => googleBroker.createDocument("user-1", "personal", "Notes", binding) },
        { name: "docs.insert", run: () => googleBroker.insertDocumentText("user-1", "personal", "doc-1", "Hello", binding) },
      ] as const;

      for (const op of writeOps) {
        // 503 -> mayHaveExecuted: true, retryable: false, fetch called once for token + once for write
        mocks.fetch.mockReset();
        setAccountFixture(account({ id: `account-write-503-${op.name}` }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockResolvedValueOnce(new Response("unavailable", { status: 503 }));

        const err503 = await op.run().catch((e: unknown) => e);
        expect(err503, op.name).toBeInstanceOf(GoogleApiError);
        expect((err503 as GoogleApiError).mayHaveExecuted, op.name).toBe(true);
        expect((err503 as GoogleApiError).retryable, op.name).toBe(false);
        expect(mocks.fetch).toHaveBeenCalledTimes(2);

        // 429 -> definitive rejection: mayHaveExecuted: false, retryable: false, never retried
        mocks.fetch.mockReset();
        setAccountFixture(account({ id: `account-write-429-${op.name}` }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockResolvedValueOnce(new Response("rate limit", { status: 429, headers: { "Retry-After": "10" } }));

        const err429 = await op.run().catch((e: unknown) => e);
        expect(err429, op.name).toBeInstanceOf(GoogleApiError);
        expect((err429 as GoogleApiError).mayHaveExecuted, op.name).toBe(false);
        expect((err429 as GoogleApiError).retryable, op.name).toBe(false);
        expect(mocks.fetch).toHaveBeenCalledTimes(2);
      }
    });

    it("marks timed-out writes as mayHaveExecuted: true and never retries them", async () => {
      vi.useFakeTimers();
      try {
        setAccountFixture(account({ id: "account-write-timeout" }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
          }));

        const promise = googleBroker.sendGmail("user-1", "personal", { to: "a@example.com", subject: "Hi", body: "Body" }, binding).catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(GOOGLE_API_TIMEOUTS.writeMs + 1);
        const err = await promise;
        expect(err).toBeInstanceOf(GoogleApiError);
        expect((err as GoogleApiError).category).toBe("TIMEOUT");
        expect((err as GoogleApiError).mayHaveExecuted).toBe(true);
        expect((err as GoogleApiError).retryable).toBe(false);
        expect(mocks.fetch).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("marks NETWORK_ERROR on write operations as mayHaveExecuted: true and never retries them", async () => {
      const writeOps = [
        { name: "gmail.send", run: () => googleBroker.sendGmail("user-1", "personal", { to: "a@example.com", subject: "Hi", body: "Body" }, binding) },
        { name: "calendar.create", run: () => googleBroker.createCalendarEvent("user-1", "personal", { summary: "Sync" }, undefined, binding) },
        { name: "docs.create", run: () => googleBroker.createDocument("user-1", "personal", "Notes", binding) },
        { name: "docs.insert", run: () => googleBroker.insertDocumentText("user-1", "personal", "doc-1", "Hello", binding) },
      ] as const;

      for (const op of writeOps) {
        mocks.fetch.mockReset();
        setAccountFixture(account({ id: `account-write-net-${op.name}` }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockRejectedValueOnce(new TypeError("Failed to fetch"));

        const err = await op.run().catch((e: unknown) => e);
        expect(err, op.name).toBeInstanceOf(GoogleApiError);
        expect((err as GoogleApiError).category, op.name).toBe("NETWORK_ERROR");
        expect((err as GoogleApiError).mayHaveExecuted, op.name).toBe(true);
        expect((err as GoogleApiError).retryable, op.name).toBe(false);
        expect(mocks.fetch).toHaveBeenCalledTimes(2);
      }
    });

    it("marks INVALID_RESPONSE on write operations as mayHaveExecuted: true when execution is ambiguous", async () => {
      const writeOps = [
        { name: "gmail.send", run: () => googleBroker.sendGmail("user-1", "personal", { to: "a@example.com", subject: "Hi", body: "Body" }, binding) },
        { name: "calendar.create", run: () => googleBroker.createCalendarEvent("user-1", "personal", { summary: "Sync" }, undefined, binding) },
        { name: "docs.create", run: () => googleBroker.createDocument("user-1", "personal", "Notes", binding) },
        { name: "docs.insert", run: () => googleBroker.insertDocumentText("user-1", "personal", "doc-1", "Hello", binding) },
      ] as const;

      for (const op of writeOps) {
        mocks.fetch.mockReset();
        setAccountFixture(account({ id: `account-write-invalid-${op.name}` }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockResolvedValueOnce(new Response("not-valid-json", { status: 200 }));

        const err = await op.run().catch((e: unknown) => e);
        expect(err, op.name).toBeInstanceOf(GoogleApiError);
        expect((err as GoogleApiError).category, op.name).toBe("INVALID_RESPONSE");
        expect((err as GoogleApiError).status, op.name).toBe(200);
        expect((err as GoogleApiError).mayHaveExecuted, op.name).toBe(true);
        expect((err as GoogleApiError).retryable, op.name).toBe(false);
        expect(mocks.fetch).toHaveBeenCalledTimes(2);
      }
    });

    it("parses HTTP-date Retry-After headers into retryAfterMs", async () => {      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0); // zero jitter
      try {
        vi.setSystemTime(new Date("2026-11-29T12:00:00.000Z"));

        // Future HTTP-date (+45 seconds): retryAfterFloor=45_000 > 25_000 budget → throws immediately
        setAccountFixture(account({ id: "account-retry-date-future" }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockResolvedValueOnce(new Response("rate limit", { status: 429, headers: { "Retry-After": "Sun, 29 Nov 2026 12:00:45 GMT" } }));
        const futureErr = await googleBroker.searchGmail("user-1", "personal", "q", undefined, binding).catch((e: unknown) => e);
        expect(futureErr).toBeInstanceOf(GoogleApiError);
        expect((futureErr as GoogleApiError).category).toBe("RATE_LIMITED");
        expect((futureErr as GoogleApiError).retryAfterMs).toBe(45_000);

        // Past HTTP-date clamps to 0: retryAfterMs=0, delay=0 → retries fire immediately
        setAccountFixture(account({ id: "account-retry-date-past" }));
        const pastResponse = () => new Response("rate limit", { status: 429, headers: { "Retry-After": "Sun, 29 Nov 2026 11:59:00 GMT" } });
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockResolvedValueOnce(pastResponse())
          .mockResolvedValueOnce(pastResponse())
          .mockResolvedValueOnce(pastResponse()); // 3 attempts (exhausts retries)
        const pastPromise = googleBroker.searchGmail("user-1", "personal", "q", undefined, binding).catch((e: unknown) => e);
        // Advance to allow zero-delay backoff sleeps to settle
        await vi.advanceTimersByTimeAsync(10);
        const pastErr = await pastPromise;
        expect(pastErr).toBeInstanceOf(GoogleApiError);
        expect((pastErr as GoogleApiError).retryAfterMs).toBe(0);

        // Far-future HTTP-date (> 1 hour) caps at 3,600,000 ms → budget exceeded, throws immediately
        setAccountFixture(account({ id: "account-retry-date-cap" }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockResolvedValueOnce(new Response("rate limit", { status: 429, headers: { "Retry-After": "Sun, 29 Nov 2026 15:00:00 GMT" } }));
        const capErr = await googleBroker.searchGmail("user-1", "personal", "q", undefined, binding).catch((e: unknown) => e);
        expect(capErr).toBeInstanceOf(GoogleApiError);
        expect((capErr as GoogleApiError).retryAfterMs).toBe(3_600_000);
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    });
  });

  describe("Round 2 — OAuth Refresh Coalescing", () => {
    const tokenOk = (token = "access-secret") =>
      new Response(JSON.stringify({ access_token: token, expires_in: 3600 }), { status: 200 });

    it("coalesces 5 concurrent requests for the same account/version into exactly 1 refresh request and populates tokenCache", async () => {
      setAccountFixture(account({ id: "account-coalesce-5", updatedAt: new Date("2026-02-01T00:00:00.000Z") }));

      let tokenCalls = 0;
      let resolveToken!: (res: Response) => void;
      const tokenGate = new Promise<Response>((resolve) => { resolveToken = resolve; });

      mocks.fetch.mockImplementation((url: string | URL) => {
        if (String(url).includes("oauth2.googleapis.com/token")) {
          tokenCalls++;
          return tokenGate;
        }
        return Promise.resolve(new Response(JSON.stringify({ messages: [] }), { status: 200 }));
      });

      const requests = Array.from({ length: 5 }, (_, i) =>
        googleBroker.searchGmail("user-1", "personal", `q-${i}`, undefined, binding),
      );

      await vi.waitFor(() => expect(tokenCalls).toBe(1));
      resolveToken(tokenOk("coalesced-token-1"));

      await Promise.all(requests);
      expect(tokenCalls).toBe(1);
      // 1 token fetch + 5 gmail.search fetches
      expect(mocks.fetch).toHaveBeenCalledTimes(6);

      // Subsequent request reuses tokenCache without another refresh
      await googleBroker.searchGmail("user-1", "personal", "q-cached", undefined, binding);
      expect(tokenCalls).toBe(1);
      expect(mocks.fetch).toHaveBeenCalledTimes(7);
      expect(mocks.fetch.mock.calls[6][1].headers.Authorization).toBe("Bearer coalesced-token-1");
    });

    it("triggers independent refreshes for concurrent requests on different accounts", async () => {
      const acctA = account({ id: "account-iso-a", userId: "user-a", updatedAt: new Date("2026-02-01T00:00:00.000Z") });
      const acctB = account({ id: "account-iso-b", userId: "user-b", updatedAt: new Date("2026-02-01T00:00:00.000Z") });
      mocks.findGoogleAccount.mockImplementation(async (userId: string) => (userId === "user-a" ? acctA : acctB));

      let tokenCalls = 0;
      mocks.fetch.mockImplementation((url: string | URL, init?: RequestInit) => {
        if (String(url).includes("oauth2.googleapis.com/token")) {
          tokenCalls++;
          const token = tokenCalls === 1 ? "token-for-a" : "token-for-b";
          return Promise.resolve(tokenOk(token));
        }
        return Promise.resolve(new Response(JSON.stringify({ messages: [], auth: init?.headers }), { status: 200 }));
      });

      const [resA, resB] = await Promise.all([
        googleBroker.searchGmail("user-a", "personal", "a", undefined, acctA),
        googleBroker.searchGmail("user-b", "personal", "b", undefined, acctB),
      ]);

      expect(tokenCalls).toBe(2);
      expect(resA).toBeDefined();
      expect(resB).toBeDefined();

      // Verify neither user received the other's token
      const apiCalls = mocks.fetch.mock.calls.filter(([url]) => !String(url).includes("oauth2.googleapis.com/token"));
      const authHeaders = apiCalls.map(([, init]) => (init?.headers as Record<string, string>)?.Authorization);
      expect(authHeaders).toContain("Bearer token-for-a");
      expect(authHeaders).toContain("Bearer token-for-b");
    });

    it("removes rejected refresh promises from refreshInFlight so subsequent requests retry", async () => {
      setAccountFixture(account({ id: "account-refresh-reject", updatedAt: new Date("2026-02-01T00:00:00.000Z") }));

      mocks.fetch
        .mockResolvedValueOnce(new Response("upstream down", { status: 503 }))
        .mockResolvedValueOnce(tokenOk("recovered-token"))
        .mockResolvedValueOnce(new Response(JSON.stringify({ messages: [] }), { status: 200 }));

      await expect(googleBroker.searchGmail("user-1", "personal", "first", undefined, binding)).rejects.toBeInstanceOf(GoogleApiError);
      await googleBroker.searchGmail("user-1", "personal", "second", undefined, binding);
      expect(mocks.fetch).toHaveBeenCalledTimes(3);
      expect(mocks.fetch.mock.calls[2][1].headers.Authorization).toBe("Bearer recovered-token");
    });

    it("does not reuse stale refresh promises after account replacement and prevents stale overwrites in tokenCache", async () => {
      const v1 = new Date("2026-02-01T00:00:00.000Z");
      const v2 = new Date("2026-02-01T01:00:00.000Z");
      const acctV1 = account({ id: "account-version-race", updatedAt: v1 });
      const acctV2 = account({ id: "account-version-race", updatedAt: v2 });

      let currentAccount = acctV1;
      mocks.findGoogleAccount.mockImplementation(async () => currentAccount);

      let resolveV1!: (res: Response) => void;
      const v1Gate = new Promise<Response>((resolve) => { resolveV1 = resolve; });
      let tokenCall = 0;

      mocks.fetch.mockImplementation((url: string | URL) => {
        if (String(url).includes("oauth2.googleapis.com/token")) {
          tokenCall++;
          if (tokenCall === 1) return v1Gate;
          return Promise.resolve(tokenOk("fresh-v2-token"));
        }
        return Promise.resolve(new Response(JSON.stringify({ messages: [] }), { status: 200 }));
      });

      // Start v1 refresh (stays pending)
      const p1 = googleBroker.searchGmail("user-1", "personal", "v1", undefined, currentAccount).catch((e: unknown) => e);
      await vi.waitFor(() => expect(tokenCall).toBe(1));

      // Account is replaced in place (newer updatedAt -> new accountVersion)
      currentAccount = acctV2;
      await googleBroker.searchGmail("user-1", "personal", "v2", undefined, currentAccount);
      expect(tokenCall).toBe(2);

      // Now stale v1 refresh resolves after v2 already populated tokenCache
      resolveV1(tokenOk("stale-v1-token"));
      await p1;

      // Subsequent v2 read MUST still get fresh-v2-token, not stale-v1-token
      await googleBroker.searchGmail("user-1", "personal", "v2-again", undefined, currentAccount);
      expect(tokenCall).toBe(2);
      const lastCall = lastFetchCall();
      expect(lastCall[1].headers.Authorization).toBe("Bearer fresh-v2-token");
    });

    it("stops an aborted caller's wait during shared refresh while other callers complete and cleans up abort listeners", async () => {
      setAccountFixture(account({ id: "acct-shared-abort", updatedAt: new Date("2026-02-01T00:00:00.000Z") }));

      let tokenCalls = 0;
      let resolveToken!: (res: Response) => void;
      const tokenGate = new Promise<Response>((resolve) => { resolveToken = resolve; });

      mocks.fetch.mockImplementation((url: string | URL) => {
        if (String(url).includes("oauth2.googleapis.com/token")) {
          tokenCalls++;
          return tokenGate;
        }
        return Promise.resolve(new Response(JSON.stringify({ messages: [] }), { status: 200 }));
      });

      const abortedCaller = new AbortController();
      const healthyCaller = new AbortController();
      const healthyRemoveSpy = vi.spyOn(healthyCaller.signal, "removeEventListener");

      const pAborted = googleBroker.searchGmail("user-1", "personal", "aborted", 10, binding, abortedCaller.signal).catch((e: unknown) => e);
      const pHealthy = googleBroker.searchGmail("user-1", "personal", "healthy", 10, binding, healthyCaller.signal);

      await vi.waitFor(() => expect(tokenCalls).toBe(1));

      // Abort only the first caller while the shared refresh is still pending
      abortedCaller.abort();
      const abortedErr = await pAborted;
      expect(abortedErr).toBeInstanceOf(DOMException);
      expect((abortedErr as DOMException).name).toBe("AbortError");

      // Shared refresh was NOT cancelled: resolving it completes the other caller
      resolveToken(tokenOk("shared-ok-token"));
      await expect(pHealthy).resolves.toEqual({ messages: [] });
      expect(tokenCalls).toBe(1);
      expect(lastFetchCall()[1].headers.Authorization).toBe("Bearer shared-ok-token");
      expect(healthyRemoveSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    });
  });

  describe("Round 2 — Safe Retries for Eligible Read Operations", () => {
    const tokenOk = () => new Response(JSON.stringify({ access_token: "access-secret", expires_in: 3600 }), { status: 200 });
    const readOps = [
      { name: "gmail.search", run: () => googleBroker.searchGmail("user-1", "personal", "hello", undefined, binding), okBody: () => JSON.stringify({ messages: [] }) },
      { name: "gmail.get", run: () => googleBroker.getGmailMessage("user-1", "personal", "msg-1", binding), okBody: () => JSON.stringify({ id: "msg-1" }) },
      { name: "calendar.list", run: () => googleBroker.listCalendarEvents("user-1", "personal", undefined, undefined, undefined, binding), okBody: () => JSON.stringify({ items: [] }) },
      { name: "calendar.get", run: () => googleBroker.getCalendarEvent("user-1", "personal", "ev-1", undefined, binding), okBody: () => JSON.stringify({ id: "ev-1" }) },
      { name: "docs.search", run: () => googleBroker.searchDocuments("user-1", "personal", "notes", undefined, undefined, binding), okBody: () => JSON.stringify({ files: [] }) },
      { name: "docs.get", run: () => googleBroker.getDocument("user-1", "personal", "doc-1", binding), okBody: () => JSON.stringify({ documentId: "doc-1" }) },
      { name: "docs.export", run: () => googleBroker.exportDocument("user-1", "personal", "doc-1", undefined, binding), okBody: () => "plain text" },
    ] as const;

    it.each(readOps)("retries $name on 429, 503, NETWORK_ERROR, and TIMEOUT (within budget) and succeeds", async (op) => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0.5); // deterministic 50% jitter
      try {
        // 1. 429 -> success
        mocks.fetch.mockReset();
        setAccountFixture(account({ id: `acct-retry-429-${op.name}` }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockResolvedValueOnce(new Response("rate limited", { status: 429 }))
          .mockResolvedValueOnce(new Response(op.okBody(), { status: 200 }));
        const p429 = op.run();
        await vi.advanceTimersByTimeAsync(500);
        await expect(p429).resolves.toBeDefined();
        expect(mocks.fetch).toHaveBeenCalledTimes(3);

        // 2. 503 -> success
        mocks.fetch.mockReset();
        setAccountFixture(account({ id: `acct-retry-503-${op.name}` }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
          .mockResolvedValueOnce(new Response(op.okBody(), { status: 200 }));
        const p503 = op.run();
        await vi.advanceTimersByTimeAsync(500);
        await expect(p503).resolves.toBeDefined();
        expect(mocks.fetch).toHaveBeenCalledTimes(3);

        // 3. Network failure -> success
        mocks.fetch.mockReset();
        setAccountFixture(account({ id: `acct-retry-net-${op.name}` }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockRejectedValueOnce(new TypeError("ECONNRESET"))
          .mockResolvedValueOnce(new Response(op.okBody(), { status: 200 }));
        const pNet = op.run();
        await vi.advanceTimersByTimeAsync(500);
        await expect(pNet).resolves.toBeDefined();
        expect(mocks.fetch).toHaveBeenCalledTimes(3);

        // 4. Timeout -> success (15s timeout + 250ms backoff = 15.25s < 25s budget)
        mocks.fetch.mockReset();
        setAccountFixture(account({ id: `acct-retry-timeout-${op.name}` }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
          }))
          .mockResolvedValueOnce(new Response(op.okBody(), { status: 200 }));
        const pTimeout = op.run();
        await vi.advanceTimersByTimeAsync(GOOGLE_API_TIMEOUTS.readMs + 500);
        await expect(pTimeout).resolves.toBeDefined();
        expect(mocks.fetch).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    });

    it("honors Retry-After seconds and HTTP-date as minimum delay floors, caps at 2 retries, and respects 25s budget", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      try {
        vi.setSystemTime(new Date("2026-11-29T12:00:00.000Z"));

        // Retry-After seconds (2s)
        setAccountFixture(account({ id: "acct-retry-after-sec" }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockResolvedValueOnce(new Response("slow down", { status: 429, headers: { "Retry-After": "2" } }))
          .mockResolvedValueOnce(new Response(JSON.stringify({ messages: [] }), { status: 200 }));

        const pSec = googleBroker.searchGmail("user-1", "personal", "sec", undefined, binding);
        await vi.advanceTimersByTimeAsync(1999);
        expect(mocks.fetch).toHaveBeenCalledTimes(2); // still sleeping
        await vi.advanceTimersByTimeAsync(1);
        await expect(pSec).resolves.toEqual({ messages: [] });
        expect(mocks.fetch).toHaveBeenCalledTimes(3);

        // Retry-After HTTP-date (+3s)
        vi.setSystemTime(new Date("2026-11-29T12:00:00.000Z"));
        mocks.fetch.mockReset();
        setAccountFixture(account({ id: "acct-retry-after-httpdate" }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockResolvedValueOnce(new Response("slow down", { status: 503, headers: { "Retry-After": "Sun, 29 Nov 2026 12:00:03 GMT" } }))
          .mockResolvedValueOnce(new Response(JSON.stringify({ messages: [] }), { status: 200 }));

        const pDate = googleBroker.searchGmail("user-1", "personal", "date", undefined, binding);
        await vi.advanceTimersByTimeAsync(2999);
        expect(mocks.fetch).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(1);
        await expect(pDate).resolves.toEqual({ messages: [] });

        // Max 2 retries (3 attempts total)
        mocks.fetch.mockReset();
        setAccountFixture(account({ id: "acct-max-2-retries" }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockResolvedValueOnce(new Response("err1", { status: 503 }))
          .mockResolvedValueOnce(new Response("err2", { status: 503 }))
          .mockResolvedValueOnce(new Response("err3", { status: 503 }))
          .mockResolvedValueOnce(new Response(JSON.stringify({ messages: [] }), { status: 200 }));

        const pMax = googleBroker.searchGmail("user-1", "personal", "max", undefined, binding).catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(100);
        const maxErr = await pMax;
        expect(maxErr).toBeInstanceOf(GoogleApiError);
        expect((maxErr as GoogleApiError).status).toBe(503);
        expect(mocks.fetch).toHaveBeenCalledTimes(4); // 1 token + 3 attempts

        // Total 25s retry budget respected (Retry-After: 26s exceeds budget on attempt 1 -> no retry)
        mocks.fetch.mockReset();
        setAccountFixture(account({ id: "acct-budget-cap" }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockResolvedValueOnce(new Response("quota", { status: 429, headers: { "Retry-After": "26" } }));
        const budgetErr = await googleBroker.searchGmail("user-1", "personal", "budget", undefined, binding).catch((e: unknown) => e);
        expect(budgetErr).toBeInstanceOf(GoogleApiError);
        expect((budgetErr as GoogleApiError).category).toBe("RATE_LIMITED");
        expect((budgetErr as GoogleApiError).status).toBe(429);
        expect(mocks.fetch).toHaveBeenCalledTimes(2); // 1 token + 1 attempt
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    });

    it.each([400, 403, 404])("does not retry permanent HTTP %i errors", async (status) => {
      setAccountFixture(account({ id: `acct-perm-${status}` }));
      mocks.fetch
        .mockResolvedValueOnce(tokenOk())
        .mockResolvedValueOnce(new Response("client error", { status }));
      const err = await googleBroker.searchGmail("user-1", "personal", "perm", undefined, binding).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GoogleApiError);
      expect((err as GoogleApiError).status).toBe(status);
      expect((err as GoogleApiError).retryable).toBe(false);
      expect(mocks.fetch).toHaveBeenCalledTimes(2);
    });

    it("immediately stops retries when callerSignal aborts during backoff sleep", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(1); // 500ms backoff
      try {
        setAccountFixture(account({ id: "acct-abort-backoff" }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk())
          .mockResolvedValueOnce(new Response("err", { status: 503 }));

        const caller = new AbortController();
        const promise = googleBroker.searchGmail("user-1", "personal", "abort", 10, binding, caller.signal).catch((e: unknown) => e);
        await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));

        // Abort while sleeping in backoff (before 500ms elapses)
        caller.abort();
        const err = await promise;
        expect(err).toBeInstanceOf(DOMException);
        expect((err as DOMException).name).toBe("AbortError");
        expect(mocks.fetch).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    });
  });

  describe("Round 2 — HTTP 401 Recovery & Write Safety", () => {
    const tokenOk = (token = "access-secret") =>
      new Response(JSON.stringify({ access_token: token, expires_in: 3600 }), { status: 200 });

    it("evicts cached token on 401, fetches a fresh token, and retries the read exactly once", async () => {
      setAccountFixture(account({ id: "acct-401-recover" }));
      mocks.fetch
        .mockResolvedValueOnce(tokenOk("stale-token"))
        .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))
        .mockResolvedValueOnce(tokenOk("fresh-token"))
        .mockResolvedValueOnce(new Response(JSON.stringify({ messages: [{ id: "m1" }] }), { status: 200 }));

      const res = await googleBroker.searchGmail("user-1", "personal", "hello", undefined, binding);
      expect(res).toEqual({ messages: [{ id: "m1" }] });
      expect(mocks.fetch).toHaveBeenCalledTimes(4);
      expect(mocks.fetch.mock.calls[1][1].headers.Authorization).toBe("Bearer stale-token");
      expect(mocks.fetch.mock.calls[3][1].headers.Authorization).toBe("Bearer fresh-token");
    });

    it("coalesces concurrent 401 responses into a single token refresh without a refresh storm", async () => {
      setAccountFixture(account({ id: "acct-401-concurrent", updatedAt: new Date("2026-02-01T00:00:00.000Z") }));

      let tokenCalls = 0;
      const apiCallsByToken: string[] = [];
      let resolveSecondToken!: (res: Response) => void;
      const secondTokenGate = new Promise<Response>((resolve) => { resolveSecondToken = resolve; });

      mocks.fetch.mockImplementation((url: string | URL, init?: RequestInit) => {
        if (String(url).includes("oauth2.googleapis.com/token")) {
          tokenCalls++;
          if (tokenCalls === 1) return Promise.resolve(tokenOk("old-token"));
          return secondTokenGate;
        }
        const auth = (init?.headers as Record<string, string>)?.Authorization ?? "";
        apiCallsByToken.push(auth);
        if (auth === "Bearer old-token") {
          return Promise.resolve(new Response("expired", { status: 401 }));
        }
        return Promise.resolve(new Response(JSON.stringify({ messages: [] }), { status: 200 }));
      });

      // Prime cache with old-token
      // Wait: both concurrent requests start with old-token, both get 401
      const p1 = googleBroker.searchGmail("user-1", "personal", "q1", undefined, binding);
      const p2 = googleBroker.searchGmail("user-1", "personal", "q2", undefined, binding);

      await vi.waitFor(() => expect(tokenCalls).toBe(2));
      resolveSecondToken(tokenOk("new-coalesced-token"));

      await Promise.all([p1, p2]);
      expect(tokenCalls).toBe(2); // 1 initial + 1 coalesced 401 refresh
      expect(apiCallsByToken.filter((a) => a === "Bearer new-coalesced-token").length).toBe(2);
    });

    it("evicts cached token on 401 for write operations without retrying or resending writes", async () => {
      const writeOps = [
        { name: "gmail.send", run: () => googleBroker.sendGmail("user-1", "personal", { to: "a@example.com", subject: "Hi", body: "Body" }, binding) },
        { name: "calendar.create", run: () => googleBroker.createCalendarEvent("user-1", "personal", { summary: "Sync" }, undefined, binding) },
        { name: "docs.create", run: () => googleBroker.createDocument("user-1", "personal", "Notes", binding) },
        { name: "docs.insert", run: () => googleBroker.insertDocumentText("user-1", "personal", "doc-1", "Hello", binding) },
      ] as const;

      for (const op of writeOps) {
        mocks.fetch.mockReset();
        setAccountFixture(account({ id: `acct-write-401-${op.name}` }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk("cached-write-token"))
          .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));

        const err = await op.run().catch((e: unknown) => e);
        expect(err, op.name).toBeInstanceOf(GoogleApiError);
        expect((err as GoogleApiError).status, op.name).toBe(401);
        expect((err as GoogleApiError).category, op.name).toBe("UPSTREAM_AUTH");
        expect((err as GoogleApiError).mayHaveExecuted, op.name).toBe(false);
        expect(mocks.fetch).toHaveBeenCalledTimes(2); // 1 token + 1 write attempt, never retried

        // Verify token was evicted (next read must re-fetch token)
        mocks.fetch
          .mockResolvedValueOnce(tokenOk("refreshed-after-write-401"))
          .mockResolvedValueOnce(new Response(JSON.stringify({ messages: [] }), { status: 200 }));
        await googleBroker.searchGmail("user-1", "personal", "check", undefined, binding);
        expect(mocks.fetch).toHaveBeenCalledTimes(4);
      }
    });

    it("does not trigger another refresh on a second 401 and evicts the second rejected token", async () => {
      setAccountFixture(account({ id: "acct-401-twice-evict" }));
      mocks.fetch
        .mockResolvedValueOnce(tokenOk("tok-1"))
        .mockResolvedValueOnce(new Response("unauthorized 1", { status: 401 }))
        .mockResolvedValueOnce(tokenOk("tok-2"))
        .mockResolvedValueOnce(new Response("unauthorized 2", { status: 401 }));

      const err = await googleBroker.searchGmail("user-1", "personal", "hello", undefined, binding).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GoogleApiError);
      expect((err as GoogleApiError).status).toBe(401);
      expect((err as GoogleApiError).category).toBe("UPSTREAM_AUTH");
      // 1st token + 1st API (401) + 2nd token + 2nd API (401) = 4 fetches (no 3rd refresh)
      expect(mocks.fetch).toHaveBeenCalledTimes(4);

      // tok-2 was evicted on the second 401, so the next request must refresh again
      mocks.fetch
        .mockResolvedValueOnce(tokenOk("tok-3"))
        .mockResolvedValueOnce(new Response(JSON.stringify({ messages: [] }), { status: 200 }));
      await googleBroker.searchGmail("user-1", "personal", "after", undefined, binding);
      expect(mocks.fetch).toHaveBeenCalledTimes(6);
      expect(lastFetchCall()[1].headers.Authorization).toBe("Bearer tok-3");
    });

    it("second 401 never evicts a newer cached token belonging to another concurrent refresh", async () => {
      const v1 = new Date("2026-02-01T00:00:00.000Z");
      const v2 = new Date("2026-02-01T01:00:00.000Z");
      let currentAccount = account({ id: "acct-401-newer-preserved", updatedAt: v1 });
      mocks.findGoogleAccount.mockImplementation(async () => currentAccount);

      let tokenCalls = 0;
      let resolveSecond401!: (res: Response) => void;
      const second401Gate = new Promise<Response>((resolve) => { resolveSecond401 = resolve; });

      mocks.fetch.mockImplementation((url: string | URL, init?: RequestInit) => {
        if (String(url).includes("oauth2.googleapis.com/token")) {
          tokenCalls++;
          if (tokenCalls === 1) return Promise.resolve(tokenOk("tok-v1-a"));
          if (tokenCalls === 2) return Promise.resolve(tokenOk("tok-v1-b"));
          return Promise.resolve(tokenOk("tok-v2-newer"));
        }
        const auth = (init?.headers as Record<string, string>)?.Authorization;
        if (auth === "Bearer tok-v1-a") {
          return Promise.resolve(new Response("unauthorized 1", { status: 401 }));
        }
        if (auth === "Bearer tok-v1-b") {
          return second401Gate;
        }
        return Promise.resolve(new Response(JSON.stringify({ messages: [] }), { status: 200 }));
      });

      const pA = googleBroker.searchGmail("user-1", "personal", "req-a", undefined, currentAccount).catch((e: unknown) => e);
      await vi.waitFor(() => expect(tokenCalls).toBe(2));

      // Account updates to v2 and a concurrent request populates tokenCache with tok-v2-newer
      currentAccount = account({ id: "acct-401-newer-preserved", updatedAt: v2 });
      await googleBroker.searchGmail("user-1", "personal", "req-b", undefined, currentAccount);
      expect(tokenCalls).toBe(3);

      // Now request A's second attempt fails with 401; it must NOT evict tok-v2-newer
      resolveSecond401(new Response("unauthorized 2", { status: 401 }));
      const errA = await pA;
      expect(errA).toBeInstanceOf(GoogleApiError);
      expect((errA as GoogleApiError).status).toBe(401);

      // Subsequent v2 request reuses tok-v2-newer without another refresh
      await googleBroker.searchGmail("user-1", "personal", "req-c", undefined, currentAccount);
      expect(tokenCalls).toBe(3);
      expect(lastFetchCall()[1].headers.Authorization).toBe("Bearer tok-v2-newer");
    });

    it("401 followed by 503 respects the retry budget", async () => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      try {
        // Attempt budget: 1st attempt 401 -> refresh -> 2nd attempt 503 -> retry -> 3rd attempt 503 -> throws (maxAttempts=3)
        setAccountFixture(account({ id: "acct-401-then-503-attempts" }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk("tok-1"))
          .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))
          .mockResolvedValueOnce(tokenOk("tok-2"))
          .mockResolvedValueOnce(new Response("unavailable 1", { status: 503 }))
          .mockResolvedValueOnce(new Response("unavailable 2", { status: 503 }))
          .mockResolvedValueOnce(new Response(JSON.stringify({ messages: [] }), { status: 200 }));

        const pAttempts = googleBroker.searchGmail("user-1", "personal", "budget-attempts", undefined, binding).catch((e: unknown) => e);
        await vi.advanceTimersByTimeAsync(100);
        const errAttempts = await pAttempts;
        expect(errAttempts).toBeInstanceOf(GoogleApiError);
        expect((errAttempts as GoogleApiError).status).toBe(503);
        // 2 token fetches + 3 API attempts (401, 503, 503) = 5 fetches
        expect(mocks.fetch).toHaveBeenCalledTimes(5);

        // Time budget: 401 -> refresh -> 503 with Retry-After: 26s (> 25s budget) -> throws immediately
        mocks.fetch.mockReset();
        setAccountFixture(account({ id: "acct-401-then-503-time" }));
        mocks.fetch
          .mockResolvedValueOnce(tokenOk("tok-a"))
          .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))
          .mockResolvedValueOnce(tokenOk("tok-b"))
          .mockResolvedValueOnce(new Response("unavailable", { status: 503, headers: { "Retry-After": "26" } }));

        const errTime = await googleBroker.searchGmail("user-1", "personal", "budget-time", undefined, binding).catch((e: unknown) => e);
        expect(errTime).toBeInstanceOf(GoogleApiError);
        expect((errTime as GoogleApiError).status).toBe(503);
        expect(mocks.fetch).toHaveBeenCalledTimes(4);
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    });

    it("fetches Gmail message metadata with format=metadata and metadataHeaders", async () => {
      setAccountFixture(account({ id: "acct-gmail-meta" }));
      mocks.fetch
        .mockResolvedValueOnce(tokenOk("tok-meta"))
        .mockResolvedValueOnce(new Response(JSON.stringify({ id: "m1", threadId: "t1", snippet: "hi" }), { status: 200 }));

      const result = await googleBroker.getGmailMessageMetadata("user-1", "personal", "m1", binding);
      expect(result).toEqual({ id: "m1", threadId: "t1", snippet: "hi" });
      const apiUrl = new URL(String(mocks.fetch.mock.calls[1][0]));
      expect(apiUrl.pathname).toBe("/gmail/v1/users/me/messages/m1");
      expect(apiUrl.searchParams.get("format")).toBe("metadata");
      expect(apiUrl.searchParams.getAll("metadataHeaders")).toEqual(["Subject", "From", "To", "Date"]);
    });
  });
});
