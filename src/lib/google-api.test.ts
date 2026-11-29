import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const mocks = vi.hoisted(() => ({ findGoogleAccount: vi.fn(), markGoogleAccountRevoked: vi.fn(), decrypt: vi.fn(() => "refresh-secret"), fetch: vi.fn(), insertValues: vi.fn(), returning: vi.fn() }));
vi.mock("./auth", () => ({ findGoogleAccount: mocks.findGoogleAccount, markGoogleAccountRevoked: mocks.markGoogleAccountRevoked, getGoogleConfig: () => ({ clientId: "client-id", clientSecret: "client-secret", redirectUri: "https://localhost/callback" }) }));
vi.mock("./google-token-crypto", () => ({ decryptGoogleRefreshToken: mocks.decrypt }));
vi.mock("./db", () => ({ getDatabase: () => ({ insert: () => ({ values: mocks.insertValues }), update: () => ({ set: () => ({ where: () => ({ returning: mocks.returning }) }) }) }) }));

import { GoogleAuthorizationError, GoogleInputValidationError, encodeMimeSubject, encodeMimeHeaderWords, hasAsciiControlChars, isValidRecipientAddress, googleBroker, googleReadBroker, issueGoogleCapability, issueGoogleProposalCapability, verifyGoogleCapability, verifyGoogleProposalCapability } from "./google-api";

const lastFetchCall = () => {
  const apiCall = mocks.fetch.mock.calls.at(-1);
  if (apiCall === undefined) {
    throw new Error("Expected fetch to have been called");
  }
  return apiCall;
};

const scopes = ["https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/calendar.events", "https://www.googleapis.com/auth/documents", "https://www.googleapis.com/auth/drive.readonly"];
const account = (overrides: Record<string, unknown> = {}) => ({ id: "account-1", userId: "user-1", identityId: "identity-1", accountType: "personal", refreshTokenCiphertext: "ciphertext", grantedScopes: scopes, status: "active", updatedAt: new Date("2026-01-01T00:00:00.000Z"), ...overrides });

describe("Google API broker", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", mocks.fetch);
    mocks.findGoogleAccount.mockReset().mockResolvedValue(account());
    mocks.markGoogleAccountRevoked.mockReset();
    mocks.fetch.mockReset();
    mocks.insertValues.mockReset().mockResolvedValue([]);
    mocks.returning.mockReset().mockResolvedValue([{ nonce: "capability-nonce" }]);
  });

  it("rejects missing scopes before requesting credentials", async () => {
    mocks.findGoogleAccount.mockResolvedValue(account({ grantedScopes: [] }));
    await expect(googleReadBroker.searchGmail("user-1", "personal", "hello")).rejects.toMatchObject({ code: "SCOPE_REQUIRED" });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("refreshes once and reuses the access token for subsequent reads", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "access-secret", expires_in: 3600 }), { status: 200 }));
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ messages: [] }), { status: 200 }));
    await googleReadBroker.searchGmail("user-1", "personal", "hello");
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ messages: [] }), { status: 200 }));
    await googleReadBroker.searchGmail("user-1", "personal", "world");
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
    expect(mocks.fetch.mock.calls[1][1].headers.Authorization).toBe("Bearer access-secret");
  });

  it("marks an invalid grant revoked and returns a sanitized reconnect error", async () => {
    mocks.findGoogleAccount.mockResolvedValue(account({ id: "account-invalid-grant" }));
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: "invalid_grant", error_description: "private upstream detail" }), { status: 400 }));
    await expect(googleReadBroker.searchGmail("user-1", "personal", "hello")).rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    expect(mocks.markGoogleAccountRevoked).toHaveBeenCalledWith("user-1", "personal", "account-invalid-grant");
  });

  it("rejects revoked accounts", async () => {
    mocks.findGoogleAccount.mockResolvedValue(account({ status: "revoked" }));
    await expect(googleReadBroker.searchGmail("user-1", "personal", "hello")).rejects.toBeInstanceOf(GoogleAuthorizationError);
  });

  it("binds signed capabilities to user, label, operation, and expiry", async () => {
    process.env.GOOGLE_CAPABILITY_SECRET = "a-test-secret-that-is-at-least-32-characters-long";
    const token = await issueGoogleCapability("user-1", "personal", ["gmail.search"], 1);
    mocks.findGoogleAccount.mockResolvedValue(account({ id: "replacement-account" }));
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.search")).rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    mocks.findGoogleAccount.mockResolvedValue(account());
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.search")).resolves.toEqual({ accountId: "account-1" });
    mocks.returning.mockResolvedValueOnce([]);
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.search")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(verifyGoogleCapability(token, "user-2", "personal", "gmail.search")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(verifyGoogleCapability(token, "user-1", "official", "gmail.search")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.get")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.search")).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  });

  it("requires a one time write grant bound to the exact payload", async () => {
    process.env.GOOGLE_CAPABILITY_SECRET = "a-test-secret-that-is-at-least-32-characters-long";
    const payload = { to: "person@example.com", subject: "Hello", body: "Approved text" };
    const token = await issueGoogleCapability("user-1", "personal", ["gmail.send"], 60, { "gmail.send": JSON.stringify(payload) });
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.send", { ...payload, body: "changed" })).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.send", payload)).resolves.toEqual({ accountId: "account-1" });
    mocks.returning.mockResolvedValueOnce([]);
    await expect(verifyGoogleCapability(token, "user-1", "personal", "gmail.send", payload)).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
  });

  it("rejects issuing a confirmed capability after the selected account was replaced", async () => {
    process.env.GOOGLE_CAPABILITY_SECRET = "a-test-secret-that-is-at-least-32-characters-long";
    mocks.findGoogleAccount.mockResolvedValue(account({ id: "replacement-account" }));
    await expect(issueGoogleCapability("user-1", "personal", ["gmail.send"], 300, { "gmail.send": "{}" }, "original-account"))
      .rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    expect(mocks.insertValues).not.toHaveBeenCalled();
  });

  it("invalidates execution and proposal capabilities when an account row is replaced in place", async () => {
    process.env.GOOGLE_CAPABILITY_SECRET = "a-test-secret-that-is-at-least-32-characters-long";
    const originalVersion = new Date("2026-01-01T00:00:00.000Z");
    mocks.findGoogleAccount.mockResolvedValue(account({ id: "same-account-id", updatedAt: originalVersion }));
    const executionToken = await issueGoogleCapability("user-1", "personal", ["gmail.search"]);
    const proposalToken = await issueGoogleProposalCapability("user-1", "personal", "gmail.send", "conversation-1");

    mocks.findGoogleAccount.mockResolvedValue(account({ id: "same-account-id", identityId: "replacement-identity", updatedAt: originalVersion }));
    await expect(verifyGoogleCapability(executionToken, "user-1", "personal", "gmail.search"))
      .rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
    await expect(verifyGoogleProposalCapability(proposalToken, "gmail.send"))
      .rejects.toMatchObject({ code: "RECONNECT_REQUIRED" });
  });

  it("rejects execution for a confirmed write when the selected account was replaced", async () => {
    mocks.findGoogleAccount.mockResolvedValue(account({ id: "replacement-account" }));
    await expect(googleReadBroker.sendGmail("user-1", "personal", { to: "a@example.com", subject: "Hi", body: "Approved" }, "original-account"))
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
    await expect(verifyGoogleCapability(token, "user-1", "personal", "docs.search")).resolves.toEqual({ accountId: "account-1" });
    await expect(verifyGoogleCapability(token, "user-1", "personal", "docs.insert", { documentId: "DOC1", text: "change" }))
      .rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
  });
  it("builds docs.get using docs.googleapis.com, not www.googleapis.com", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "access-secret", expires_in: 3600 }), { status: 200 }));
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ documentId: "DOC1", title: "Test Doc", revisionId: "rev1" }), { status: 200 }));
    await googleReadBroker.getDocument("user-1", "personal", "DOC1");
    const apiCall = lastFetchCall();
    expect(String(apiCall[0])).toMatch(/^https:\/\/docs\.googleapis\.com\/v1\/documents\/DOC1/);
    expect(String(apiCall[0])).not.toContain("www.googleapis.com");
  });

  it("builds docs.create using docs.googleapis.com, not www.googleapis.com", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "access-secret", expires_in: 3600 }), { status: 200 }));
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ documentId: "NEWDOC1", title: "My Doc" }), { status: 200 }));
    await googleReadBroker.createDocument("user-1", "personal", "My Doc");
    const apiCall = lastFetchCall();
    expect(String(apiCall[0])).toMatch(/^https:\/\/docs\.googleapis\.com\/v1\/documents$/);
    expect(String(apiCall[0])).not.toContain("www.googleapis.com");
  });

  it("keeps docs.export using www.googleapis.com (Drive API, not Docs API)", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "access-secret", expires_in: 3600 }), { status: 200 }));
    mocks.fetch.mockResolvedValueOnce(new Response("document plain text", { status: 200 }));
    await googleReadBroker.exportDocument("user-1", "personal", "DOC1", "text/plain");
    const apiCall = lastFetchCall();
    expect(String(apiCall[0])).toMatch(/^https:\/\/www\.googleapis\.com\/drive\/v3\/files\/DOC1\/export/);
    expect(String(apiCall[0])).not.toContain("docs.googleapis.com");
  });

  it("searches exact Google Doc names with scoped fields, page size, and escaping", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ access_token: "access-secret", expires_in: 3600 }), { status: 200 }));
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ files: [{ id: "DOC1" }] }), { status: 200 }));
    await googleBroker.searchDocuments("user-1", "personal", "O'\u0027Reilly \\\\ notes", "exact", "next", "account-1");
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
    await googleBroker.searchDocuments("user-1", "personal", "budget", "partial");
    expect(new URL(String(lastFetchCall()[0])).searchParams.get("q")).toContain("name contains 'budget'");
    mocks.findGoogleAccount.mockResolvedValue(account({ grantedScopes: scopes.filter((scope) => !scope.endsWith("drive.readonly")) }));
    await expect(googleBroker.searchDocuments("user-1", "personal", "budget")).rejects.toMatchObject({ code: "SCOPE_REQUIRED" });
  });

  it("does not search through a replacement Google account", async () => {
    mocks.findGoogleAccount.mockResolvedValue(account({ id: "other-account" }));
    await expect(googleBroker.searchDocuments("user-1", "personal", "budget", "exact", undefined, "account-1"))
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
      });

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
        }).catch((e: unknown) => e);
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
        }).catch((e: unknown) => e);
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
        }).catch((e: unknown) => e);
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
          })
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
      });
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
      await googleBroker.sendGmail("user-1", "personal", { to: "r@example.com", subject, body: "b" });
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
      });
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
      });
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
      });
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
          googleBroker.sendGmail("user-1", "personal", { to, subject: "Test", body: "Body" })
        ).resolves.toEqual({ id: "msg-123" });
      }
    });

    it("rejects display names with unescaped interior quotes", async () => {
      const invalidCases = [
        "\"un\"escaped\" <user@example.com>",          // unescaped interior "
        "\"dangling\\ <user@example.com>",             // trailing backslash (closes quote early or malformed)
      ];
      for (const to of invalidCases) {
        const err = await googleBroker.sendGmail("user-1", "personal", { to, subject: "Test", body: "Body" })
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
});
