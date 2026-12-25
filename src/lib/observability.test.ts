import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  createRequestId,
  getConfiguredLogLevel,
  getRequestLogContext,
  logEvent,
  runWithRequestContext,
  sanitizeErrorCategory,
} from "./observability";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("server observability", () => {
  it("writes structured events with request correlation and allowlisted fields", async () => {
    const write = vi.spyOn(console, "info").mockImplementation(() => {});
    const requestId = createRequestId();

    await runWithRequestContext({ requestId, startedAt: Date.now() }, async () => {
      await Promise.resolve();
      expect(getRequestLogContext()?.requestId).toBe(requestId);
      logEvent("info", "chat.request.completed", {
        operation: "chat",
        outcome: "success",
        durationMs: 42.2,
        statusCode: 200,
        prompt: "synthetic private prompt",
      } as never);
    });

    const entry = JSON.parse(String(write.mock.calls[0][0])) as Record<string, unknown>;
    expect(entry).toMatchObject({
      severity: "info",
      event: "chat.request.completed",
      requestId,
      operation: "chat",
      outcome: "success",
      durationMs: 42,
      statusCode: 200,
    });
    expect(entry.timestamp).toEqual(expect.any(String));
    expect(JSON.stringify(entry)).not.toContain("synthetic private prompt");
  });

  it("defaults to info and honors configured log levels", () => {
    vi.stubEnv("LOG_LEVEL", "");
    expect(getConfiguredLogLevel()).toBe("info");
    vi.stubEnv("LOG_LEVEL", "ERROR");
    expect(getConfiguredLogLevel()).toBe("error");

    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    logEvent("info", "test.filtered", { operation: "chat" });
    expect(info).not.toHaveBeenCalled();
  });

  it("maps known upstream failures to categories without retaining exception messages", () => {
    const write = vi.spyOn(console, "error").mockImplementation(() => {});
    logEvent("error", "google.api.failed", {
      operation: "google.api",
      errorCategory: sanitizeErrorCategory({
        name: "GoogleApiError",
        category: "UPSTREAM_AUTH",
        message: "Bearer secret-token synthetic@example.test",
      }),
    });

    expect(sanitizeErrorCategory(new Error("synthetic private details"))).toBe("unknown");
    expect(write.mock.calls[0][0]).toContain('"errorCategory":"upstream_auth"');
    expect(String(write.mock.calls[0][0])).not.toContain("secret-token");
    expect(String(write.mock.calls[0][0])).not.toContain("synthetic@example.test");
  });

  it("normalizes unsupported-operation category spellings and rejects unknown categories", () => {
    expect(sanitizeErrorCategory("unsupported_operation")).toBe("unsupported_operation");
    expect(sanitizeErrorCategory("unsupported operation")).toBe("unsupported_operation");
    expect(sanitizeErrorCategory("unsupported operation details")).toBe("unknown");
  });

  it("accepts only explicitly defined aliases and canonical categories", () => {
    expect(sanitizeErrorCategory("constructor")).toBe("unknown");
    expect(sanitizeErrorCategory("toString")).toBe("unknown");
    expect(sanitizeErrorCategory("__proto__")).toBe("unknown");
    expect(sanitizeErrorCategory("ordinary_unknown_value")).toBe("unknown");
    expect(sanitizeErrorCategory("timeout")).toBe("timeout");
    expect(sanitizeErrorCategory("UPSTREAM_AUTH")).toBe("upstream_auth");
  });

  it("falls back safely when an error object has throwing diagnostic properties", () => {
    const error = Object.defineProperty({}, "name", {
      get() {
        throw new Error("synthetic diagnostic failure");
      },
    });

    expect(sanitizeErrorCategory(error)).toBe("unknown");
  });

  it("does not allow console failures to escape", () => {
    vi.spyOn(console, "info").mockImplementation(() => {
      throw new Error("logging sink failed");
    });

    expect(() => logEvent("info", "test.event", { operation: "chat" })).not.toThrow();
  });
});
