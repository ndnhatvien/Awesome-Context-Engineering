# ACE Multi-Account Auth (Email + Linux.do), CDK Redemption & Admin Quota Governance Design

## Summary

This spec defines multi-account authentication, **Linux.do Connect (`connect.linux.do`)** OAuth2 integration, **Linux.do CDK (`cdk.linux.do`)** invite/quota code distribution & redemption, and **Admin Dashboard per-account quota allocation** (`max_projects = 5` default, `max_api_tokens = 5` default, `query_credits = 1000` default) across both **Vercel Serverless + Supabase** and **Self-Hosted (`ace mcp-http` on Docker/Fly.io/Local SQLite)**.

Core deliverables:

1. **Shared zero-dependency account domain (`src/account/`)** supporting dual storage backends:
   - `SupabaseAccountStore` (PostgreSQL + atomic RPCs via existing `SupabaseClient` and `fetchPinnedHttps`).
   - `SqliteAccountStore` (`better-sqlite3` with JSON/in-memory fallback for read-only or binding-less environments).
2. **Email + Password registration/login** (`node:crypto` `scrypt` + optional email verification OTP via Resend HTTPS API) and **Linux.do OAuth2 (`connect.linux.do`)** login & account linking (`trust_level` 0–4 capture, active/unsilenced enforcement).
3. **Linux.do CDK (`cdk.linux.do`) batch generator, plain-text 1-code-per-line exporter, and atomic redemption engine** supporting flexible invite gating (`invite_required` toggle) and post-registration quota top-ups (`+projects`, `+api_tokens`, `+query_credits`, `require_linuxdo`, `min_trust_level`, `one_per_batch_per_user`).
4. **Per-account quota enforcement & tenant isolation** across `/api/tokens`, `/api/search`, and `/api/mcp` (`default_max_projects = 5`, `default_max_api_tokens = 5`, `default_query_credits = 1000`, `-1` for unlimited, BYOK credit exemption, and `acct_<accountId>::<projectSlug>` project namespace isolation).
5. **Unified Web Portal & Admin Dashboard (`public/index.html` + `/api/auth/*` + `/api/admin/*`)** for end-user registration/login, CDK redemption, project/token management, and administrator per-account quota management.

## Goals

- Support self-contained **Email + Password** sign-up/sign-in and **Linux.do OAuth2** (`https://connect.linux.do/oauth2/authorize`, `/oauth2/token`, `/api/user`) without adding new runtime npm dependencies (`pnpm-lock.yaml` remains frozen-lockfile clean).
- Integrate seamlessly with **`https://cdk.linux.do`** (`github.com/linux-do/cdk`):
  - Generate batches of collision-free codes (`ACE-XXXX-XXXX-XXXX`, Crockford-style unambiguous alphabet excluding `0/O/1/I`).
  - Export batches in `1 code per line` `.txt` (and `.csv`) format ready for direct *Batch Import* into a `cdk.linux.do` project.
  - Enforce Linux.do identity & `min_trust_level` (`0..4`) and `one_per_batch_per_user` during redemption so users cannot farm multiple codes from the same `cdk.linux.do` drop across alt accounts.
- Default every newly created account to **`max_projects = 5`** (configurable globally by Admin in `ace_system_settings`, plus any bonus granted by an invite CDK used during sign-up).
- Allow Admin Dashboard to view all accounts, search/filter by email or Linux.do username, edit `max_projects`, `max_api_tokens`, `query_credits`, `role`, and `status` per account, toggle `invite_required`, and manage CDK batches.
- Keep Vercel Serverless function count at **6 total** (`api/health.ts`, `api/mcp.ts`, `api/search.ts`, `api/tokens.ts`, `api/auth.ts`, `api/admin.ts` — well within Vercel Hobby's 12-function limit) and mount identical routes in Express `src/mcp/httpServer.ts`.
- Preserve 100% backward compatibility with existing `ACE_API_TOKEN` bootstrap tokens, `ACE_ADMIN_PASSWORD` admin login, and local single-user CLI/stdio workflows.

## Non-goals

- Third-party payment gateway billing (Stripe/PayPal); quota increases are handled via Admin allocation or CDK redemption.
- Direct server-to-server webhook coupling to `cdk.linux.do` private MySQL/Redis internals (batch import/export + Linux.do OAuth identity verification works with public `cdk.linux.do` out of the box).

## Architecture

```text
src/account/
  types.ts                # Account, AccountProject, ApiTokenRecord, CdkBatch, CdkCode, SystemSettings
  password.ts             # node:crypto scrypt password hashing + HMAC-SHA256 web session & OAuth state tokens
  storage.ts              # AccountStore interface + SqliteAccountStore + SupabaseAccountStore + singleton factory
  linuxdoOAuth.ts         # Linux.do Connect OAuth2 Authorization Code + PKCE & /api/user profile verifier
  emailVerification.ts    # Optional 6-digit OTP generation/verification + Resend HTTPS sender via fetchPinnedHttps
  cdkService.ts           # Batch CDK generator, cdk.linux.do .txt/.csv exporter, atomic redemption validator
  quotaGuard.ts           # Project slot allocation (default 5), API key cap, query credit deduction, tenant prefixing
  httpHandlers.ts         # Framework-agnostic (IncomingMessage/ServerResponse) handlers for /api/auth/* & /api/admin/*
api/
  auth.ts                 # Vercel Serverless entrypoint for /api/auth(/.*)? (configured in vercel.json)
  admin.ts                # Vercel Serverless entrypoint for /api/admin(/.*)? (configured in vercel.json)
supabase/migrations/
  20261210_account_auth_cdk_quotas.sql   # PostgreSQL tables, indices, and atomic RPCs for CDK & quota ops
src/config.ts             # Centralized env getters (LINUXDO_*, RESEND_*, ACE_DEFAULT_MAX_PROJECTS=5, etc.)
src/auth/tokenManager.ts  # Delegates account-bound API token quota checks & lookup to AccountStore while preserving bootstrap/stateless fallback
src/mcp/
  httpServer.ts           # Mounts /api/auth/* and /api/admin/* via httpHandlers.ts
  tools/codebaseRetrieval.ts # Passes authenticated actorId into quotaGuard for Cloud project isolation & credit check
api/
  search.ts               # Enforces project & credit quotas via quotaGuard for authenticated accounts
  mcp.ts                  # Propagates authenticated actorId into tool execution context for quota enforcement
  tokens.ts               # Enforces max_api_tokens per account on POST /api/tokens
public/
  index.html              # Adds Auth Modal (Email + Linux.do), User Portal (Quotas, Projects, Keys, Redeem CDK), and Admin Dashboard tab
tests/runtime/
  account-auth-cdk-quota.test.ts # Comprehensive unit & HTTP contract tests covering all flows and edge cases
```

## Data Model & Schema (`supabase/migrations/20261210_account_auth_cdk_quotas.sql` & SQLite)

### 1. `ace_system_settings` (single-row configuration `id = 'global'`)

| Column | Type | Default | Purpose |
|---|---|---|---|
| `id` | `TEXT PRIMARY KEY` | `'global'` | Singleton row identifier |
| `registration_enabled` | `BOOLEAN` | `true` | Master switch for new user sign-ups |
| `invite_required` | `BOOLEAN` | `false` | When `true`, new accounts (Email or Linux.do) must supply a valid invite CDK |
| `email_verification_required` | `BOOLEAN` | `false` | When `true`, Email accounts must verify a 6-digit OTP before issuing API calls |
| `default_max_projects` | `INTEGER` | **`5`** | Default project quota allocated to new accounts |
| `default_max_api_tokens` | `INTEGER` | **`5`** | Default active `ace_...` API key cap allocated to new accounts |
| `default_query_credits` | `INTEGER` | **`1000`** | Default server-key search/MCP query credits (`-1` = unlimited) |
| `updated_at` | `BIGINT` | epoch ms | Last settings update timestamp |

### 2. `ace_accounts`

| Column | Type | Constraints / Default | Purpose |
|---|---|---|---|
| `id` | `TEXT PRIMARY KEY` | UUID v4 | Immutable internal account ID |
| `email` | `TEXT UNIQUE` | nullable (lowercase trimmed) | Login email (nullable for Linux.do-only accounts without public email) |
| `password_hash` | `TEXT` | nullable | `scrypt$16384$8$1$<saltHex>$<hashHex>` |
| `email_verified` | `BOOLEAN` | `false` | Email verification state |
| `linuxdo_id` | `TEXT UNIQUE` | nullable | Immutable `id` from `https://connect.linux.do/api/user` |
| `linuxdo_username` | `TEXT` | nullable | `username` on Linux.do |
| `linuxdo_name` | `TEXT` | nullable | Display `name` on Linux.do |
| `linuxdo_trust_level` | `INTEGER` | `0` | Linux.do `trust_level` (`0..4`), refreshed on each OAuth login |
| `avatar_url` | `TEXT` | nullable | Resolved avatar URL from Linux.do `avatar_template` |
| `role` | `TEXT NOT NULL` | `'user'` (`'user' \| 'admin'`) | Account privilege role |
| `status` | `TEXT NOT NULL` | `'active'` (`'active' \| 'disabled'`) | Disabled accounts immediately fail session and API key verification |
| `session_version` | `INTEGER NOT NULL` | `1` | Incremented on password change / disable / logout-all to invalidate cookies |
| `max_projects` | `INTEGER NOT NULL` | **`5`** | Maximum distinct projects allowed (`-1` = unlimited) |
| `max_api_tokens` | `INTEGER NOT NULL` | **`5`** | Maximum active API tokens allowed (`-1` = unlimited) |
| `query_credits` | `INTEGER NOT NULL` | **`1000`** | Remaining query credits (`-1` = unlimited) |
| `used_queries` | `INTEGER NOT NULL` | `0` | Lifetime query counter |
| `invited_by_code` | `TEXT` | nullable | CDK code used at registration (if any) |
| `created_at` | `BIGINT NOT NULL` | epoch ms | Creation timestamp |
| `updated_at` | `BIGINT NOT NULL` | epoch ms | Update timestamp |
| `last_login_at` | `BIGINT` | nullable | Last web login timestamp |

### 3. `ace_account_projects`

| Column | Type | Purpose |
|---|---|---|
| `account_id` | `TEXT NOT NULL` | References `ace_accounts(id)` (`ON DELETE CASCADE`) |
| `project_slug` | `TEXT NOT NULL` | User-facing project identifier (normalized `repo_path` slug or local project hash) |
| `storage_project_id` | `TEXT NOT NULL` | Namespaced vector/memory key: `acct_<accountId>::<projectSlug>` |
| `display_name` | `TEXT NOT NULL` | Human-readable project label |
| `created_at` | `BIGINT NOT NULL` | First registration timestamp |
| `last_accessed_at` | `BIGINT NOT NULL` | Last search/index timestamp |
| Primary Key | `(account_id, project_slug)` | Enforces `COUNT(*) <= max_projects` per account |

### 4. `ace_api_tokens`

Unifies with `src/auth/tokenManager.ts` so account-created keys (`ace_...`) are persisted in Supabase (Cloud) or SQLite (Local):
- Columns: `id` (`TEXT PK`), `token_hash` (`TEXT UNIQUE`), `token_prefix` (`TEXT`), `account_id` (`TEXT`), `description` (`TEXT`), `created_at` (`BIGINT`), `expires_at` (`BIGINT`), `last_used_at` (`BIGINT`), `is_active` (`BOOLEAN DEFAULT true`).

### 5. `ace_cdk_codes` & `ace_cdk_redemptions`

`ace_cdk_codes`:
- `code` (`TEXT PRIMARY KEY`, uppercase normalized, e.g. `ACE-7K4M-9P2X-R8TW`)
- `batch_id` (`TEXT NOT NULL`, e.g. `linuxdo-tl2-20261208`)
- `batch_name` (`TEXT NOT NULL`)
- `code_type` (`TEXT NOT NULL` — `'invite' | 'quota' | 'both'`)
- `grant_projects` (`INTEGER NOT NULL DEFAULT 0`)
- `grant_api_tokens` (`INTEGER NOT NULL DEFAULT 0`)
- `grant_credits` (`INTEGER NOT NULL DEFAULT 0`)
- `max_uses` (`INTEGER NOT NULL DEFAULT 1`)
- `used_count` (`INTEGER NOT NULL DEFAULT 0`)
- `require_linuxdo` (`BOOLEAN NOT NULL DEFAULT false`)
- `min_trust_level` (`INTEGER NOT NULL DEFAULT 0`)
- `one_per_batch_per_user` (`BOOLEAN NOT NULL DEFAULT true`)
- `is_active` (`BOOLEAN NOT NULL DEFAULT true`)
- `expires_at` (`BIGINT`, nullable)
- `created_at` (`BIGINT NOT NULL`)

`ace_cdk_redemptions`:
- `id` (`TEXT PRIMARY KEY`), `code` (`TEXT NOT NULL`), `batch_id` (`TEXT NOT NULL`), `account_id` (`TEXT NOT NULL`), `linuxdo_id` (`TEXT`), `redeemed_at` (`BIGINT NOT NULL`).
- Index on `(batch_id, account_id)` and `(batch_id, linuxdo_id)` to enforce `one_per_batch_per_user` across both account ID and Linux.do identity.

### 6. `ace_email_otps` (for optional Email Verification)

- `email` (`TEXT PRIMARY KEY`), `otp_hash` (`TEXT NOT NULL`), `expires_at` (`BIGINT NOT NULL`), `attempts` (`INTEGER NOT NULL DEFAULT 0`), `created_at` (`BIGINT NOT NULL`).

## Authentication, Linux.do OAuth2 & CDK Flows

### 1. Stateless Web Session Cookie (`ace_user_session`)

- Format: `v1.<accountId>.<sessionVersion>.<expiresAtMs>.<hmacSha256Base64Url>` signed with `HKDF/HMAC("ace-web-session-v1", getSessionSecret())`.
- Cookie attributes: `HttpOnly; Path=/; SameSite=Lax; Max-Age=604800` (7 days) plus `Secure` whenever `NODE_ENV === 'production'` or `x-forwarded-proto === 'https'`.
- On every `/api/auth/*`, `/api/tokens`, or `/api/admin/*` request using cookie auth:
  - State-changing methods (`POST`, `PATCH`, `DELETE`) enforce `Content-Type: application/json` (which browsers cannot send cross-origin via HTML forms without CORS preflight, paired with exact-origin CORS in `applyApiSecurityHeaders`).
  - Lookup `accountId` in `AccountStore` to confirm `status === 'active'` and `account.session_version === token.sessionVersion`.

### 2. Email Registration & Login

- `POST /api/auth/register` (`{ email, password, inviteCode? }`):
  - Validates email format (`<= 254` chars) and password length (`8..128` chars).
  - Checks `settings.registration_enabled`.
  - If `settings.invite_required === true` and `!inviteCode`, returns `403 INVITE_CODE_REQUIRED`.
  - If `inviteCode` is provided, validates that `code_type` is `'invite'` or `'both'`, `require_linuxdo === false` (unless completing a pending Linux.do registration), and atomically consumes 1 use while adding `grant_projects`, `grant_api_tokens`, and `grant_credits` on top of `default_max_projects` (`5`), `default_max_api_tokens` (`5`), and `default_query_credits` (`1000`).
  - Hashes password with `scrypt` (`N=16384, r=8, p=1, keylen=64`) and sets `ace_user_session` cookie.
- `POST /api/auth/login` (`{ email, password }`):
  - Rate-limited via `checkRateLimit(ip + ':' + email, 'auth_login')` and logged via `writeSecurityAuditEvent`.
  - Constant-time password hash comparison; issues `ace_user_session` cookie.

### 3. Linux.do Connect OAuth2 (`connect.linux.do`)

- Configuration getters in `src/config.ts` (no direct `process.env` outside `src/config.ts`):
  - `LINUXDO_CLIENT_ID`, `LINUXDO_CLIENT_SECRET`, `LINUXDO_REDIRECT_URI` (auto-derived from request `Host` if unset), `LINUXDO_AUTHORIZE_URL` (default `https://connect.linux.do/oauth2/authorize`), `LINUXDO_TOKEN_URL` (default `https://connect.linux.do/oauth2/token`), `LINUXDO_USERINFO_URL` (default `https://connect.linux.do/api/user`).
- `GET /api/auth/linuxdo/start?invite_code=...&mode=login|bind`:
  - Generates PKCE `code_verifier` + `code_challenge` (`S256`) and random `nonce`.
  - Stores HMAC-signed short-lived cookie `ace_linuxdo_oauth` (`10 min`, `HttpOnly; SameSite=Lax`) containing `{ nonce, codeVerifier, inviteCode, bindAccountId, exp }`.
  - Redirects to `https://connect.linux.do/oauth2/authorize?client_id=...&redirect_uri=...&response_type=code&scope=user&state=<nonce>&code_challenge=...&code_challenge_method=S256`.
- `GET /api/auth/linuxdo/callback?code=...&state=...`:
  - Validates `state === cookie.nonce` and expiry.
  - Exchanges `code` via `fetchPinnedHttps` `POST https://connect.linux.do/oauth2/token` (`application/x-www-form-urlencoded`: `grant_type=authorization_code`, `client_id`, `client_secret`, `code`, `redirect_uri`, `code_verifier`).
  - Fetches profile via `fetchPinnedHttps` `GET https://connect.linux.do/api/user` with `Authorization: Bearer <access_token>`.
  - Rejects if `profile.active === false` or `profile.silenced === true` (`403 LINUXDO_ACCOUNT_RESTRICTED`).
  - **Bind mode** (`bindAccountId` present): links `linuxdo_id`, `linuxdo_username`, `linuxdo_trust_level` to the existing Email account (rejecting with `409` if `linuxdo_id` is already bound to another account).
  - **Existing user**: updates `linuxdo_trust_level`, `linuxdo_username`, `avatar_url`, `last_login_at`, sets `ace_user_session`, redirects to `/?auth=success`.
  - **New user**:
    - If `settings.invite_required === true` and no `inviteCode` was supplied, sets a 10-minute HMAC-signed `ace_pending_linuxdo` cookie with `{ linuxdoId, username, name, trustLevel, avatarUrl, exp }` and redirects to `/?auth=need_invite` so the UI prompts for the `cdk.linux.do` invite code (`POST /api/auth/linuxdo/complete` `{ inviteCode }`) without repeating OAuth.
    - Otherwise creates the account with default quotas (`max_projects = 5`, `max_api_tokens = 5`, `query_credits = 1000` + any invite CDK grants), sets `ace_user_session`, and redirects to `/?auth=success`.

### 4. Linux.do CDK (`cdk.linux.do`) Generation, Export & Redemption

- **Admin Batch Generation (`POST /api/admin/cdks/generate`)**:
  - Input: `{ count (1..500), batchName, prefix? ('ACE'), codeType ('invite'|'quota'|'both', default 'both'), grantProjects (0..1000), grantApiTokens (0..1000), grantCredits (0..10000000), maxUses (default 1), requireLinuxdo (boolean), minTrustLevel (0..4), onePerBatchPerUser (default true), expiresInDays? }`.
  - Defaulting `codeType` to `'both'` ensures a code claimed on `cdk.linux.do` works both during new-account registration and inside the signed-in User Portal.
  - Output: `{ batchId, count, codes: string[] }`.
- **Admin Export for `cdk.linux.do` (`GET /api/admin/cdks/export?batchId=...&format=txt|csv`)**:
  - `format=txt`: returns `text/plain` with **one unused active code per line** (`code1\ncode2\n...`) for direct copy-paste into `https://cdk.linux.do` project *Batch Import*.
  - `format=csv`: returns CSV with metadata columns for archival.
- **User Redemption (`POST /api/auth/redeem-cdk` `{ code }`)**:
  - Rate-limited (`checkRateLimit(accountId, 'cdk_redeem')`) to block brute-force guessing.
  - Checks:
    1. Code exists, `is_active === true`, not expired, `used_count < max_uses`.
    2. `code_type` is `'quota'` or `'both'` (pure `'invite'` codes are registration-only unless `code_type === 'both'`).
    3. If `require_linuxdo === true`: account must have `linuxdo_id` and `linuxdo_trust_level >= min_trust_level`.
    4. If `one_per_batch_per_user === true`: neither `account_id` nor `linuxdo_id` exists in `ace_cdk_redemptions` for `batch_id`.
  - Atomically increments `used_count`, inserts `ace_cdk_redemptions`, and adds `grant_projects`, `grant_api_tokens`, `grant_credits` to `ace_accounts` (if an account quota field is `-1` unlimited, it remains `-1`).

## Quota Enforcement & Multi-Tenant Project Isolation

1. **Identity Resolution**:
   - Requests authenticated via an account-owned API token (`ace_...`) or `ace_user_session` cookie resolve to `{ accountId, role }`.
   - Legacy `ACE_API_TOKEN` bootstrap tokens continue resolving to the bootstrap developer identity with unrestricted legacy behavior so existing CI/self-hosted setups do not break.
2. **Project Quota (`max_projects`, default `5`) & Namespace Isolation**:
   - When an account calls `/api/search`, `/agents/codebase-retrieval`, or `/api/mcp` (`codebase-retrieval`, `ace_memory`, `ace_status`, etc.) with logical project `P`:
     - `quotaGuard.ensureProjectAccess(accountId, P)` checks `ace_account_projects`.
     - If `(accountId, P)` already exists: updates `last_accessed_at` and returns `storageProjectId = acct_<accountId>::<P>`.
     - If `(accountId, P)` is new: checks `currentProjectCount < account.max_projects` (or `account.max_projects === -1`). If exceeded, throws `QuotaExceededError('PROJECT_QUOTA_EXCEEDED', 403)` (`"Project limit reached (5/5). Delete an unused project or redeem a CDK to add slots."`).
   - Users can list (`GET /api/auth/projects`) and remove (`DELETE /api/auth/projects/:slug`) projects from their account (which also purges `acct_<accountId>::<slug>` rows in `code_chunks` / `agent_memories` in Supabase mode and frees the project slot).
3. **API Token Quota (`max_api_tokens`, default `5`)**:
   - `POST /api/tokens` (accepting either `Authorization: Bearer <token>` or logged-in `ace_user_session` cookie) counts active tokens for `accountId`. If `activeCount >= account.max_api_tokens` (and `max_api_tokens !== -1`), returns `403 TOKEN_QUOTA_EXCEEDED`.
4. **Query Credit Quota (`query_credits`, default `1000`)**:
   - On search/retrieval calls (`/api/search`, `/agents/codebase-retrieval*`, `/api/mcp` retrieval tools):
     - If the caller supplies their own BYOK `x-embeddings-api-key` header, **0 server credits** are deducted.
     - Otherwise, if `account.query_credits === 0`, returns `402` / `429 CREDIT_QUOTA_EXCEEDED`; if `account.query_credits > 0`, atomically decrements `query_credits` by `1` and increments `used_queries` by `1` (`-1` = unlimited, only increments `used_queries`).

## HTTP API Contract

### `/api/auth/*` (`api/auth.ts` & `httpServer.ts`)

- `GET /api/auth/providers` — Public auth metadata (`{ registrationEnabled, inviteRequired, emailVerificationRequired, linuxdoEnabled }`).
- `POST /api/auth/register` — Email + password (+ optional `inviteCode`) sign-up.
- `POST /api/auth/login` — Email + password login.
- `POST /api/auth/logout` — Clears `ace_user_session` cookie.
- `POST /api/auth/verify-email` / `POST /api/auth/resend-otp` — Email OTP verification when enabled.
- `GET /api/auth/linuxdo/start` — Redirects to `connect.linux.do`.
- `GET /api/auth/linuxdo/callback` — Handles OAuth2 callback from `connect.linux.do`.
- `POST /api/auth/linuxdo/complete` — Completes new Linux.do account sign-up with `inviteCode` when `invite_required` is active.
- `GET /api/auth/me` — Returns current account profile, quotas (`maxProjects`, `usedProjects`, `maxApiTokens`, `usedApiTokens`, `queryCredits`, `usedQueries`), and linked identities.
- `POST /api/auth/redeem-cdk` — Redeems a CDK code for additional project/token/credit quotas.
- `GET /api/auth/projects` / `DELETE /api/auth/projects/:slug` — Lists or deletes user projects to manage project slots.

### `/api/admin/*` (`api/admin.ts` & `httpServer.ts`)

Authorized via **either** an authenticated account with `role === 'admin'` **or** Admin Password authentication (`POST /api/admin/login` setting `ace_session` HMAC cookie / `Authorization: Basic` with `ACE_ADMIN_PASSWORD`):

- `POST /api/admin/login` / `POST /api/admin/logout` — Admin password session login/logout on Serverless & Express.
- `GET /api/admin/overview` — Aggregate stats (total accounts, Linux.do accounts, active tokens, projects, CDK redemptions) + current `ace_system_settings`.
- `PATCH /api/admin/settings` — Updates `registration_enabled`, `invite_required`, `email_verification_required`, `default_max_projects` (`5`), `default_max_api_tokens` (`5`), `default_query_credits` (`1000`).
- `GET /api/admin/users?q=&limit=&offset=` — Paginated user list with used vs allocated quotas and Linux.do badge/TL.
- `PATCH /api/admin/users/:id` — Updates per-account `max_projects`, `max_api_tokens`, `query_credits`, `role`, or `status` (`active` / `disabled`).
- `POST /api/admin/cdks/generate` — Batch-creates CDK/invite codes.
- `GET /api/admin/cdks?batchId=` — Lists CDK batches and usage progress.
- `GET /api/admin/cdks/export?batchId=&format=txt|csv` — Exports unused codes (1 per line `.txt`) for `cdk.linux.do`.
- `PATCH /api/admin/cdks/:code` — Disables/revokes an individual code or batch (`?batchId=`).

## Web UI Design (`public/index.html`)

Adds two integrated workspaces alongside the existing Playground & Diagnostics in `public/index.html`:

1. **Account & Auth Workspace**:
   - Signed-out state: clean dual-method card with **Email Sign In / Register** tabs (auto-showing Invite Code field when `inviteRequired` is true or via *"Have an invite/CDK code?"* toggle) + **"Continue with LINUX DO"** button (when `linuxdoEnabled` is true; shows setup hint if unconfigured).
   - Signed-in state:
     - Profile header (email, Linux.do `@username` + `TL0–TL4` badge, *"Link LINUX DO"* button if not yet linked).
     - 3 Quota meters: **Projects (`used / 5`)**, **API Keys (`used / 5`)**, **Query Credits (`remaining`)**.
     - **Redeem Linux.do CDK** input bar with instant quota refresh.
     - **My Projects** list with delete button to free project slots.
     - **My API Keys (`ace_...`)** generator/revoker + 1-click copy of Cloud MCP JSON config.
2. **Admin Dashboard Workspace**:
   - Unlocks via Admin role or `ACE_ADMIN_PASSWORD` login prompt.
   - **System Defaults & Registration Policy**: toggles for *Allow Registration*, *Require Invite Code*, *Require Email OTP*, and numeric inputs for *Default Projects (`5`)*, *Default API Keys (`5`)*, *Default Credits (`1000`)*.
   - **Account & Quota Manager**: searchable table of accounts with inline quota editor (`max_projects`, `max_api_tokens`, `query_credits`, role, active/disabled toggle).
   - **Linux.do CDK Batch Studio**: form to generate batches with Trust Level rules + 1-click **"Copy / Download `.txt` for `cdk.linux.do`"** button.

## Error Handling, Security & Verification

- **SSRF & DNS Pinning**: Outbound calls to `connect.linux.do` and `api.resend.com` use `fetchPinnedHttps` (`redirect: 'error'`).
- **Brute-Force & Replay Protection**: Rate limiting on `/api/auth/login`, `/api/auth/register`, `/api/auth/redeem-cdk`, and `/api/admin/login`; single-use PKCE + `state` cookie on OAuth2; atomic `UPDATE ... WHERE used_count < max_uses` (SQLite transaction / PostgreSQL `FOR UPDATE` RPC) preventing double-redemption under concurrent requests.
- **Audit Trail**: Auth, admin quota changes, and CDK redemptions emit structured events through `writeSecurityAuditEvent`.
- **Automated Test Suite (`tests/runtime/account-auth-cdk-quota.test.ts`)**:
  1. Email sign-up receives default `max_projects = 5`, `max_api_tokens = 5`, `query_credits = 1000`; password login/logout & `session_version` invalidation.
  2. Invite-only mode blocks sign-up without code, succeeds with valid invite CDK, and stacks CDK bonus quotas on top of default `5` projects.
  3. Mocked `connect.linux.do` OAuth2 flow (authorize -> token -> `/api/user`), `silenced` user rejection, account linking, and pending-invite completion flow.
  4. CDK batch generation, 1-per-line `.txt` export for `cdk.linux.do`, `min_trust_level` enforcement, `one_per_batch_per_user` anti-farming enforcement, and concurrent double-spend prevention.
  5. Enforcement of `5`-project cap (`6th` distinct `repo_path` returns `403 PROJECT_QUOTA_EXCEEDED`, deleting a project frees slot, Admin raising `max_projects` to `10` unblocks immediately), `max_api_tokens` cap on `/api/tokens`, and `query_credits` deduction vs BYOK exemption.
