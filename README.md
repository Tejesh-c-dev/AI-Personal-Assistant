This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## GitHub read-only lookups

1. Configure a dedicated server-only `GITHUB_TOKEN_ENCRYPTION_KEY` with 32 random bytes encoded as standard base64. Generate it locally with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`. Keep it stable across instances. Replacing it requires users to enter their tokens again.
2. Include `0012_github_connections.sql` in the approved Drizzle migration rollout before saving connections.
3. In [GitHub token settings](https://github.com/settings/personal-access-tokens/new), choose the repository owner, an expiration and only the repositories needed. Use read-only Metadata, Issues and Pull requests permissions. Leave other permissions disabled. Organization approval may be required.
4. Sign in, open **Manage Accounts**, and save the token in the GitHub section. Saving checks the fine-grained token format. GitHub checks access during lookup. To remove access, disconnect here and revoke the token on GitHub.

Mention GitHub on each lookup turn, for example `Find GitHub repositories matching user:octocat` or `Summarize GitHub issue octocat/Hello-World#1`. A GitHub URL also activates the tools. The assistant can search repositories and read a specific issue or pull request by number. Results go to the configured model and summaries can be saved in chat history. Keep tokens out of chat.

## Local setup

Use Node.js 24.13.0 or newer and npm 11.8.0 or newer. The Vercel project's selected Node.js runtime still needs to be verified manually in the Vercel project settings; `.nvmrc` and `package.json` do not confirm the deployed runtime.

Copy `.env.example` to `.env.local` and set `DATABASE_URL` to the pooled Neon connection string, `DATABASE_URL_UNPOOLED` to the direct Neon connection string used for migrations, and the Google OAuth variables. In Google Cloud Console, register `GOOGLE_REDIRECT_URI` as an authorized redirect URI. Keep all values server-side and do not commit `.env.local`.

Google ADK uses Gemini by default. To route ADK inference through OpenRouter, set `LLM_PROVIDER=openrouter`, `OPENROUTER_API_KEY`, and `OPENROUTER_MODEL` on the server. `OPENROUTER_TIMEOUT_MS` defaults to 120000. Only `gemini` and `openrouter` are accepted; provider failures do not trigger a fallback. ADK continues to manage agent turns and tool calls. OpenRouter mode uses non-streaming chat completions; ADK live connections are unsupported.

OpenRouter requests require `provider.zdr=true`, `provider.data_collection="deny"`, parameter-compatible routing, and disabled provider fallbacks. These controls constrain eligible inference endpoints and cause requests to fail when no eligible endpoint is available. `provider.zdr=true` follows the OpenRouter account and guardrail Safety Retention preference: if Safety Retention is allowed, requests may use endpoints that retain prompts and responses for abuse prevention, without training; with ZDR only, those endpoints are excluded. Check the OpenRouter account privacy settings and any applicable guardrails separately before activation, including the preference for the selected model group. ZDR means no routine post-processing storage; Safety Retention permits limited abuse-prevention storage; Retention and Training may permit storage and model training under the provider's policy. These controls do not prevent request data from transiting OpenRouter, replace review of endpoint policies, or govern this application's own logging and storage. Policies can change; review OpenRouter's and each inference provider's current terms before enabling the option for sensitive data.

Run the opt-in live OpenRouter smoke tests with a model available to your account that supports text and function calling. They make real API requests and are not part of `npm test`. Set the two required variables in PowerShell, then run the script:

```powershell
$env:OPENROUTER_API_KEY = "<your OpenRouter API key>"
$env:OPENROUTER_MODEL = "<provider/model>"
npm.cmd run smoke:openrouter
```

The script checks a text response, the required privacy routing fields, and a synthetic tool call through the actual ADK Runner. It uses no Google service tools or user data and prints only test status and safe error categories.

## Chat and public search

Signed-in users can chat and search the web without connecting Gmail, Calendar or Docs. Google operations require separate account authorization. Write proposals require explicit confirmation. The internal Google broker runs in the Next.js process.

Set `GEMINI_API_KEY` for Gemini or configure OpenRouter as above. The default is [Gemini 3.6 Flash](https://ai.google.dev/gemini-api/docs/models/gemini-3.6-flash). Set `GOOGLE_GEMINI_MODEL` to override it with a supported function-calling model. Set `TAVILY_API_KEY` on the server to enable search. Use a standalone command such as `Search Berlin weather`, `Search for private schools in Boston`, or `Look up password managers`. The server accepts only complete commands for a limited vocabulary of public topics and cities in [web-search.ts](src/lib/adk/web-search.ts). It sends the exact public phrase and a five-result limit to Tavily. The model must match that phrase. Extra context, unsupported languages or topics, and reformulations require a fresh message. A refusal blocks further calls for that turn. Google write approvals cannot override this policy.

This conservative policy blocks many legitimate searches. A public term or date can still have private meaning to its author. Use only terms you intend to disclose to Tavily. OpenRouter privacy settings cover inference and do not extend to Tavily.

If a temporary OAuth failure occurs before a Google write, an unexpired approval can return to pending for explicit confirmation with a fresh capability. A verified connection mismatch retires the approval. Check the Google account before acting again if a write has an uncertain result.

`CHAT_TIMEOUT_MS` defaults to 150000. Use a positive value within the route's 180-second runtime limit. Each search has a 10-second deadline.

Server-side diagnostics are emitted as structured JSON to the deployment's standard logs. `LOG_LEVEL` supports `debug`, `info`, `warn`, and `error`; it defaults to `info`. Events include generated request IDs and sanitized operational categories, not prompts, account identifiers, credentials, or provider payloads.

After configuring both database variables, apply the checked-in Drizzle migrations with:

```bash
npm run db:migrate
```

### Isolated local chat integration test

The local chat integration test uses a dedicated PostgreSQL database and a local OpenAI-compatible stub. It creates synthetic users and sessions; it does not use Google OAuth or send prompts to OpenRouter. It runs the existing guarded database checks and migrations before starting the local app.

Start the test-only database with Docker Desktop running:

```powershell
docker compose -f compose.test.yaml up -d --wait
$env:TEST_DATABASE_URL_UNPOOLED = "postgresql://postgres:local_test_only_password@127.0.0.1:55432/ai_personal_assistant_test"
npm run test:local-chat
docker compose -f compose.test.yaml down
```

`TEST_DATABASE_URL_UNPOOLED` is required explicitly and is never loaded as an application or staging database fallback. The test script verifies the loopback database identity, and refuses a target that matches configured application or staging URLs. The app process receives a local `DATABASE_URL` override for the duration of the test. The Compose service binds only to `127.0.0.1`; its named volume keeps the isolated test schema between runs.

`OPENROUTER_BASE_URL` is an optional endpoint override intended for local test stubs. When set, the app accepts only an HTTP URL on `localhost`, `127.0.0.0/8`, or `::1`; the default remains the OpenRouter endpoint. The local test process also blocks non-loopback `fetch` requests, and the test checks the request's privacy routing fields at its stub.

The application returns a clear database-unavailable error for history and chat persistence operations when `DATABASE_URL` is empty. It does not run migrations automatically. Google is the only sign-in provider. Initial login requests only `openid`, `email`, and `profile`; Google API access for Calendar, Gmail, or Docs features must use a separate incremental authorization flow. The session cookie is HttpOnly and SameSite=Lax, and becomes Secure in production. Google client secrets and tokens stay on the server.

The ownership migration keeps existing single-user conversations and assigns any legacy rows without an owner to the first Google account that signs in. After that, all conversation reads and writes are scoped to the authenticated user.

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

For Gemini, configure `GEMINI_API_KEY` server-side in each Vercel environment and remove stale model overrides or set `GOOGLE_GEMINI_MODEL=gemini-3.6-flash`. For OpenRouter, keep the existing provider and zero-data-retention routing settings.

### Google approval binding rollout

1. Schedule a maintenance window. Stop routing traffic to every old instance, including direct deployment URLs. Drain in-flight confirmations, proposals and account reconnects before starting the migration. Keep these routes closed during the cutover.
2. Apply `0010_google_approval_binding` then `0011_require_pending_approval_binding` through the PostgreSQL migrator. If 0010 is already recorded, apply only the outstanding migration. Verify that every account has a connection ID, the pending binding constraint is validated, and no pending row lacks either ID. Historical terminal records remain valid. Legacy unbound pending rows are rejected and need fresh proposals.
3. Serve only binding-aware builds. Verify that reconnects rotate the connection ID and invalidate previous proposals, while a label rename preserves the connection. Restore traffic after confirming all old workers have drained.

**Mixed versions are unsafe.** The constraint blocks legacy pending inserts, but an old instance can still confirm a new bound proposal without checking its identity or connection. Rollback to `295e21e` is unsafe once binding-aware approvals exist. Any rollback must retain binding-aware confirmation and reconnect code. Keep traffic paused if no compatible build is available.

The random UUID default rewrites the accounts table. The approvals update and constraint validation scan existing rows. PostgreSQL can hold exclusive locks until the migration transaction commits, including during validation. Allow for blocked reads and writes, rewrite space and WAL. Duration depends on table size and competing transactions and has not been measured here.

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
