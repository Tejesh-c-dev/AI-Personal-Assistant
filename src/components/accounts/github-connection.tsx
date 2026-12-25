"use client";

import { useEffect, useState } from "react";

export function GitHubConnection() {
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/github", { signal: controller.signal })
      .then(response => response.json())
      .then(data => setConnected(data.connected))
      .catch(() => {
        if (!controller.signal.aborted) setError("GitHub settings unavailable.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, []);

  async function update(token?: string) {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/github", token === undefined ? { method: "DELETE" } : {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }),
      });
      if (response.ok) setConnected(token !== undefined);
      else if (response.status === 400) setError("Enter a fine-grained GitHub PAT.");
      else setError("Could not update GitHub settings.");
    } catch {
      setError("Could not update GitHub settings.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-xl border border-[#DCE4ED] p-4 text-xs text-[#172B4D]">
      <h3 className="font-semibold">GitHub · Read only</h3>
      <p className="my-2 text-[#64748B]">
        {connected ? "Token saved. Mention GitHub in your message to look up repositories, issues and pull requests."
          : "Use a fine-grained token with read-only access to selected repositories, issues and pull requests."}
      </p>
      <form className="flex flex-wrap gap-2" onSubmit={event => {
        event.preventDefault();
        const form = event.currentTarget;
        const token = String(new FormData(form).get("token")).trim();
        form.reset();
        void update(token);
      }}>
        <input type="password" name="token" required autoComplete="off" disabled={busy}
          aria-label="GitHub fine-grained token" placeholder="github_pat_…"
          className="min-w-0 flex-1 rounded-lg border border-[#DCE4ED] px-2 py-2" />
        <button disabled={busy} className="rounded-lg bg-[#172B4D] px-3 py-2 text-white disabled:opacity-50">
          {connected ? "Replace token" : "Save token"}
        </button>
        {connected && <button type="button" disabled={busy} className="text-[#C2413B]"
          onClick={() => void update()}>Disconnect</button>}
      </form>
      {error && <p role="alert" className="mt-2 text-[#C2413B]">{error}</p>}
    </section>
  );
}
