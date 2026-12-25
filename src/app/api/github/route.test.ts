import { beforeEach, expect, it, vi } from "vitest";
import { DELETE, GET, PUT } from "./route";
import { readGitHubToken } from "../../../lib/github-connection";

const mock = vi.hoisted(() => ({
  user: "a" as string | null,
  values: vi.fn(),
  limit: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("../../../lib/auth", () => ({ getCurrentUser: () => mock.user && { id: mock.user } }));
vi.mock("../../../lib/db", () => ({
  getDatabase: () => ({
    insert: () => ({ values: mock.values }),
    select: () => ({ from: () => ({ where: () => ({ limit: mock.limit }) }) }),
    delete: () => ({ where: mock.remove }),
  }),
}));

const token = "github_pat_" + "a".repeat(70);
function request(method: string, value = token, origin = "https://app.test") {
  return new Request("https://app.test/api/github", {
    method, headers: { origin }, body: method === "PUT" ? JSON.stringify({ token: value, userId: "b" }) : undefined,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mock.user = "a";
  mock.values.mockReturnValue({ onConflictDoUpdate: vi.fn() });
  vi.stubEnv("GITHUB_TOKEN_ENCRYPTION_KEY", Buffer.alloc(32, 9).toString("base64"));
});

it("encrypts for the session owner and returns only status", async () => {
  expect((await PUT(request("PUT"))).status).toBe(204);
  const row = mock.values.mock.calls[0][0];
  expect(row.userId).toBe("a");
  expect(JSON.stringify(row)).not.toContain(token);
  mock.limit.mockResolvedValue([row]);
  expect(await readGitHubToken("a")).toBe(token);
  await expect(readGitHubToken("b")).rejects.toThrow();
  expect(await (await GET(request("GET"))).json()).toEqual({ connected: true });
  expect((await DELETE(request("DELETE"))).status).toBe(204);
  expect(mock.remove).toHaveBeenCalledOnce();
});

it("rejects classic tokens, cross-origin changes and unauthenticated requests", async () => {
  expect((await PUT(request("PUT", "ghp_classic"))).status).toBe(400);
  expect((await DELETE(request("DELETE", token, "https://other.test"))).status).toBe(403);
  mock.user = null;
  expect((await PUT(request("PUT"))).status).toBe(401);
  expect(mock.values).not.toHaveBeenCalled();
  expect(mock.remove).not.toHaveBeenCalled();
});
