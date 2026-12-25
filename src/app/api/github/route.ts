import { getCurrentUser } from "../../../lib/auth";
import { readGitHubToken, removeGitHubToken, saveGitHubToken } from "../../../lib/github-connection";

async function connection(request: Request) {
  try {
    const user = await getCurrentUser();
    if (!user) return new Response(null, { status: 401 });
    if (request.method === "GET") {
      return Response.json({ connected: Boolean(await readGitHubToken(user.id)) }, {
        headers: { "Cache-Control": "private, no-store" },
      });
    }
    if (request.headers.get("origin") !== new URL(request.url).origin) {
      return new Response(null, { status: 403 });
    }
    if (request.method === "DELETE") {
      await removeGitHubToken(user.id);
    } else {
      const body = await request.json().catch(() => null);
      if (typeof body?.token !== "string" || !/^github_pat_[A-Za-z0-9_]{40,200}$/.test(body.token)) {
        return new Response(null, { status: 400 });
      }
      await saveGitHubToken(user.id, body.token);
    }
    return new Response(null, { status: 204 });
  } catch {
    return new Response(null, { status: 503 });
  }
}

export { connection as GET, connection as PUT, connection as DELETE };
