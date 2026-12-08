# Email + Linux.do Auth, CDK Redemption & Admin Quota Governance Implementation Plan

> **For agentic workers:** Execute this plan task-by-task in order. Steps use checkbox (`- [ ]`) syntax for tracking. Follow TDD: write failing tests first, verify failure, implement minimal production code, and re-run tests.

**Spec Reference:** [docs/superpowers/specs/2026-12-08-auth-linuxdo-cdk-quota-design.md](../specs/2026-12-08-auth-linuxdo-cdk-quota-design.md)

**Goal:** Implement self-contained Email + Password auth, Linux.do Connect (`connect.linux.do`) OAuth2 login/binding, Linux.do CDK (`cdk.linux.do`) batch generation/export/redemption, and Admin Dashboard per-account quota management (`default_max_projects = 5`, `default_max_api_tokens = 5`, `default_query_credits = 1000`) across both Vercel Serverless + Supabase and Express (`ace mcp-http` + SQLite).

**Architecture:** Build a zero-dependency domain module under `src/account/` backed by an `AccountStore` interface with `SqliteAccountStore` (SQLite + JSON/memory fallback) and `SupabaseAccountStore` (PostgREST + PostgreSQL atomic RPCs via `fetchPinnedHttps`). Expose framework-agnostic HTTP handlers mounted identically in Vercel Serverless (`api/auth.ts`, `api/admin.ts`) and Express (`src/mcp/httpServer.ts`), propagate authenticated account context via `AsyncLocalStorage`, enforce project/token/credit quotas with `acct_<accountId>::<projectSlug>` tenant isolation, and integrate User Portal + Admin Dashboard workspaces into `public/index.html`.

**Tech Stack:** TypeScript ESM (`.js` relative imports), Node.js `node:crypto` (`scrypt`, `createHmac`, `timingSafeEqual`), `node:async_hooks` (`AsyncLocalStorage`), `better-sqlite3`, Supabase PostgREST/RPC (`SupabaseClient` + `fetchPinnedHttps`), `node:test`, `pnpm`.

## Global Constraints

- **Zero new npm dependencies**: `package.json` dependencies and `pnpm-lock.yaml` must remain unchanged so `pnpm install --frozen-lockfile` succeeds across CI and Vercel.
- **Configuration discipline**: All new environment variables (`LINUXDO_*`, `RESEND_*`, `ACE_DEFAULT_MAX_PROJECTS`, etc.) must be read exclusively through getters in `src/config.ts` (never directly via `process.env` in feature modules).
- **Code conventions**: Relative imports must end with `.js`; core logic and security/quota pipelines must include concise Chinese comments per `AGENTS.md`.
- **Outbound network security**: All HTTPS calls to `connect.linux.do` and `api.resend.com` must go through `fetchPinnedHttps` (`src/security/pinnedFetch.ts`) with `redirect: 'error'` and an injectable transport hook for unit tests.
- **Test completeness**: Register `tests/runtime/account-auth-cdk-quota.test.ts` in `package.json` `scripts.test` (and `scripts["test:security"]`) so `tests/runtime/test-script-completeness.test.ts` passes.
- **Vercel Serverless budget**: Keep total Vercel functions at 6 (`api/health.ts`, `api/mcp.ts`, `api/search.ts`, `api/tokens.ts`, `api/auth.ts`, `api/admin.ts`) with matching `excludeFiles` (< 256 chars) in `vercel.json` and validate against `https://openapi.vercel.sh/vercel.json`.

---

### Task 1: Configuration Getters, Domain Types & Cryptographic Primitives

**Files:**
- Modify: `src/config.ts`
- Create: `src/account/types.ts`
- Create: `src/account/password.ts`
- Create: `src/account/requestContext.ts`
- Create: `tests/runtime/account-auth-cdk-quota.test.ts`
- Modify: `package.json` (register `tests/runtime/account-auth-cdk-quota.test.ts` in `scripts.test` and `scripts["test:security"]`)

**Interfaces:**
- Consumes: `getRuntimeConfigValue()`, `getSessionSecret()` from `src/config.ts`.
- Produces:
  - `getLinuxDoOAuthConfig()`, `getResendEmailConfig()`, `getAccountQuotaDefaults()` (`{ maxProjects: 5, maxApiTokens: 5, queryCredits: 1000 }`) in `src/config.ts`.
  - Domain interfaces (`Account`, `AccountProject`, `AccountApiToken`, `CdkCode`, `CdkBatchSummary`, `CdkRedemption`, `SystemSettings`, `AccountQuotaSummary`) in `src/account/types.ts`.
  - `hashScryptPassword()`, `verifyScryptPassword()`, `signWebSessionToken()`, `verifyWebSessionToken()`, `signShortLivedState()`, `verifyShortLivedState()` in `src/account/password.ts`.
  - `runWithAccountContext()`, `getActiveAccountContext()` in `src/account/requestContext.ts`.

- [ ] Add initial unit tests in `tests/runtime/account-auth-cdk-quota.test.ts` covering `scrypt` password hashing/verification, tampered/expired web session HMAC rejection, `sessionVersion` mismatch detection, PKCE/state token signing, and default quota config getters (`maxProjects === 5`).
- [ ] Register `tests/runtime/account-auth-cdk-quota.test.ts` in `package.json` and run `tsx tests/runtime/account-auth-cdk-quota.test.ts` to observe initial failure.
- [ ] Implement `src/config.ts` getters, `src/account/types.ts`, `src/account/password.ts`, and `src/account/requestContext.ts`.
- [ ] Re-run `tsx tests/runtime/account-auth-cdk-quota.test.ts` and `tsx tests/runtime/test-script-completeness.test.ts` until green.

---

### Task 2: Dual-Backend AccountStore (SQLite + JSON/Memory Fallback & Supabase Migration/Adapter)

**Files:**
- Create: `supabase/migrations/20261210_account_auth_cdk_quotas.sql`
- Create: `src/account/storage.ts`
- Modify: `src/cloud/supabase/supabaseClient.ts` (add `update` / `patch` helper if not present)
- Test: `tests/runtime/account-auth-cdk-quota.test.ts`

**Interfaces:**
- Consumes: `better-sqlite3`, `SupabaseClient` (`src/cloud/supabase/supabaseClient.ts`), `getSupabaseConfig()`, `getAccountQuotaDefaults()`, `getDataBaseDir()`.
- Produces:
  - `AccountStore` interface + `SqliteAccountStore` + `SupabaseAccountStore` + `getAccountStore()` / `__setAccountStoreForTest()`.
  - Full PostgreSQL DDL + atomic stored functions (`ace_redeem_cdk_atomic`, `ace_consume_query_credit_atomic`, `ace_ensure_project_slot_atomic`) in `supabase/migrations/20261210_account_auth_cdk_quotas.sql`.

- [ ] Write storage contract tests verifying: default `ace_system_settings` (`default_max_projects = 5`), account creation (Email-only, Linux.do-only without email, dual-linked), case-insensitive unique email & `linuxdo_id`, account updates (`max_projects`, `max_api_tokens`, `query_credits`, `status`, `role`, `session_version` bump), API token CRUD, and project slot persistence.
- [ ] Run `tsx tests/runtime/account-auth-cdk-quota.test.ts` and confirm missing `storage.ts` failure.
- [ ] Author `supabase/migrations/20261210_account_auth_cdk_quotas.sql` and implement `SqliteAccountStore` (with automatic fallback when native SQLite is unavailable) and `SupabaseAccountStore` in `src/account/storage.ts`.
- [ ] Re-run `tsx tests/runtime/account-auth-cdk-quota.test.ts` and confirm all storage tests pass.

---

### Task 3: Linux.do CDK (`cdk.linux.do`) Batch Engine, Exporter & Atomic Redemption

**Files:**
- Create: `src/account/cdkService.ts`
- Test: `tests/runtime/account-auth-cdk-quota.test.ts`

**Interfaces:**
- Consumes: `AccountStore` (`src/account/storage.ts`).
- Produces:
  - `generateCdkBatch(store, options)` — generates 1..500 unique codes (`ACE-XXXX-XXXX-XXXX`, unambiguous alphabet `23456789ABCDEFGHJKLMNPQRSTUVWXYZ`), defaulting `codeType = 'both'`, `maxUses = 1`, `onePerBatchPerUser = true`.
  - `exportCdkBatch(store, batchId, format)` — outputs `1 unused active code per line` (`.txt`) for direct paste into `https://cdk.linux.do` *Batch Import*, or `.csv`.
  - `redeemCdkForAccount(store, accountId, code)` & `consumeInviteCdkForRegistration(store, code, registrationContext)` — enforces expiry, `max_uses`, `code_type`, `require_linuxdo`, `min_trust_level` (`0..4`), and `one_per_batch_per_user` (checked against both `account_id` and `linuxdo_id`).

- [ ] Add tests for batch code generation, `.txt` export format (exact 1-code-per-line, skips already-used/revoked codes), `min_trust_level` rejection (`TL1` rejected on `TL2` code, `TL2` accepted), `one_per_batch_per_user` anti-farming across same `linuxdo_id`, invite-at-signup bonus stacking (`5 + grant_projects`), and concurrent `Promise.all` redemption race (only 1 succeeds when `max_uses = 1`).
- [ ] Run tests to confirm failure, then implement `src/account/cdkService.ts`.
- [ ] Re-run tests and verify all CDK scenarios pass.

---

### Task 4: Linux.do Connect OAuth2 (`connect.linux.do`) & Optional Email OTP Service

**Files:**
- Create: `src/account/linuxdoOAuth.ts`
- Create: `src/account/emailVerification.ts`
- Test: `tests/runtime/account-auth-cdk-quota.test.ts`

**Interfaces:**
- Consumes: `getLinuxDoOAuthConfig()`, `getResendEmailConfig()`, `fetchPinnedHttps`, `AccountStore`, `cdkService`, `password.ts`.
- Produces:
  - `buildLinuxDoAuthorizationUrl()` (with PKCE `S256` + signed `state`), `exchangeLinuxDoCodeAndFetchUser()` (injectable HTTP transport for testing), `handleLinuxDoUserLoginOrBind()`.
  - `issueEmailVerificationOtp()`, `verifyEmailOtpCode()` (6-digit OTP hashed with SHA-256, max 5 attempts, 15-minute TTL, sent via Resend HTTPS API when configured).

- [ ] Write tests with a mocked pinned HTTPS transport simulating `connect.linux.do` (`/oauth2/token` + `/api/user`): existing user login refreshes `trust_level`, new user gets `max_projects = 5`, `silenced: true` or `active: false` user is denied (`LINUXDO_ACCOUNT_RESTRICTED`), invite-required mode issues pending token and completes upon valid `cdk.linux.do` invite code, and logged-in Email user binds Linux.do identity.
- [ ] Run tests to confirm failure, then implement `src/account/linuxdoOAuth.ts` and `src/account/emailVerification.ts`.
- [ ] Re-run tests and verify green.

---

### Task 5: Quota Guard, Async Auth Resolution & Multi-Tenant Project Isolation

**Files:**
- Create: `src/account/quotaGuard.ts`
- Modify: `src/auth/tokenManager.ts`
- Modify: `src/mcp/sseAuth.ts`
- Modify: `src/mcp/tools/codebaseRetrieval.ts`
- Modify: `api/tokens.ts`
- Modify: `api/search.ts`
- Modify: `api/mcp.ts`
- Test: `tests/runtime/account-auth-cdk-quota.test.ts`

**Interfaces:**
- Consumes: `AccountStore`, `getActiveAccountContext()`, `verifyWebSessionToken()`.
- Produces:
  - `resolveRequestIdentityAsync(req)` — resolves `{ userId, tokenId, account?, isBootstrap }` from `Authorization: Bearer ace_...` OR `ace_user_session` cookie (where cookie auth is allowed), rejecting disabled accounts immediately.
  - `ensureProjectSlotAndResolveStorageId(accountId, logicalProjectSlug)` — enforces `max_projects` (default `5`), records/touches `(accountId, projectSlug)` in `ace_account_projects`, and returns `acct_<accountId>::<projectSlug>` in Cloud mode so tenants cannot read each other's chunks.
  - `assertCanCreateApiToken(accountId)` — enforces `max_api_tokens` (default `5`).
  - `consumeQueryCreditIfRequired(accountId, { isByok })` — deducts `1` credit on server-key queries, exempts BYOK (`x-embeddings-api-key`), honors `-1` unlimited, and throws `QuotaExceededError` (`402`/`403`/`429`) when exhausted.

- [ ] Write tests verifying:
  1. Creating 5 API tokens succeeds; 6th returns `403 TOKEN_QUOTA_EXCEEDED`.
  2. Accessing 5 distinct `repo_path` projects succeeds; 6th returns `403 PROJECT_QUOTA_EXCEEDED`; deleting 1 project frees a slot; Admin updating `max_projects` to `8` allows projects 6–8 immediately.
  3. Two accounts querying `"shared-slug"` resolve to isolated storage IDs `acct_<idA>::shared-slug` vs `acct_<idB>::shared-slug`.
  4. Query credits decrement on standard calls, do not decrement when `x-embeddings-api-key` BYOK header is supplied, block at `0`, and allow unlimited at `-1`.
  5. Legacy `ACE_API_TOKEN` bootstrap tokens remain unaffected (`tests/runtime/vercel-supabase.test.ts` stays 100% green).
- [ ] Run tests to observe failure, implement `quotaGuard.ts` and wire into `sseAuth.ts`, `tokenManager.ts`, `codebaseRetrieval.ts`, `api/tokens.ts`, `api/search.ts`, and `api/mcp.ts`.
- [ ] Run both `tsx tests/runtime/account-auth-cdk-quota.test.ts` and `tsx tests/runtime/vercel-supabase.test.ts` to verify zero regressions.

---

### Task 6: HTTP Handlers, Serverless Entrypoints (`api/auth.ts`, `api/admin.ts`), Express Parity & `vercel.json`

**Files:**
- Create: `src/account/httpHandlers.ts`
- Create: `api/auth.ts`
- Create: `api/admin.ts`
- Modify: `vercel.json`
- Modify: `src/mcp/httpServer.ts`
- Modify: `api/health.ts` (expose `authProviders: { email: true, linuxdo: boolean }` in `/api/health` capabilities)
- Test: `tests/runtime/account-auth-cdk-quota.test.ts`

**Interfaces:**
- Produces:
  - Full `/api/auth/*` (`providers`, `register`, `login`, `logout`, `verify-email`, `resend-otp`, `linuxdo/start`, `linuxdo/callback`, `linuxdo/complete`, `me`, `redeem-cdk`, `projects`, `projects/:slug`) and `/api/admin/*` (`login`, `logout`, `overview`, `settings`, `users`, `users/:id`, `cdks`, `cdks/generate`, `cdks/export`, `cdks/:code`) with `applyApiSecurityHeaders`, `parseBoundedJsonBody`, `checkRateLimit`, and `writeSecurityAuditEvent`.
  - Routes `/api/auth(/.*)?` -> `/api/auth.ts` and `/api/admin(/.*)?` -> `/api/admin.ts` in `vercel.json` (total 6 functions, `excludeFiles` <= 256 chars, schema-valid against `https://openapi.vercel.sh/vercel.json`).

- [ ] Write end-to-end HTTP handler tests exercising `/api/auth/*` and `/api/admin/*` (Email sign-up/login, Admin login via `ACE_ADMIN_PASSWORD` and `role: 'admin'`, Admin toggling `invite_required`, Admin generating & exporting `.txt` batch for `cdk.linux.do`, User redeeming CDK, Admin editing per-user `max_projects` / `max_api_tokens` / `query_credits`, CSRF `Content-Type: application/json` enforcement on cookie POST/PATCH/DELETE).
- [ ] Implement `src/account/httpHandlers.ts`, `api/auth.ts`, `api/admin.ts`, update `vercel.json`, `api/health.ts`, and mount in `src/mcp/httpServer.ts`.
- [ ] Validate `vercel.json` against `https://openapi.vercel.sh/vercel.json` and run `tsx tests/runtime/account-auth-cdk-quota.test.ts` + `tsx tests/runtime/http-security.test.ts`.

---

### Task 7: Web UI Integration — Auth Modal, User Portal & Admin Quota/CDK Dashboard (`public/index.html`)

**Files:**
- Modify: `public/index.html`
- Modify: `tests/runtime/vercel-supabase.test.ts` (or `tests/runtime/account-auth-cdk-quota.test.ts` UI contract assertions)

**Interfaces:**
- Consumes: `/api/auth/*`, `/api/tokens`, `/api/admin/*`.
- Produces:
  - Header account bar + **Sign In / Register Modal** (Email + Password, optional/required Invite Code input, **"Continue with LINUX DO"** button, and pending Linux.do invite completion modal when `?auth=need_invite`).
  - **Account Portal panel**: Linux.do `@username` + `TL` badge & *Link Linux.do* action, 3 visual quota progress cards (`Projects x/5`, `API Keys y/5`, `Query Credits`), **Redeem Linux.do CDK** box, **My Projects** manager (list + delete slot), and **My API Keys** manager + 1-click Cloud MCP config copy.
  - **Admin Dashboard panel**: Admin login gate, System Policy & Default Quotas card (`default_max_projects = 5`, `invite_required` switch), searchable User & Quota editor table (inline edit `max_projects`, `max_api_tokens`, `query_credits`, `role`, `status`), and **Linux.do CDK Batch Studio** (generate + 1-click copy/download `.txt` for `cdk.linux.do`).

- [ ] Add HTML/JS contract tests verifying `public/index.html` renders valid inline scripts (`new Function(...)` syntax check), preserves the 22/22 Endpoint Diagnostics Suite, and wires `/api/auth/*` and `/api/admin/*` endpoints cleanly.
- [ ] Implement the Auth Modal, User Portal, and Admin Dashboard UI in `public/index.html` matching its dark glassmorphism design system and escaping all dynamic user strings against XSS.
- [ ] Run `tsx tests/runtime/vercel-supabase.test.ts` and `tsx tests/runtime/account-auth-cdk-quota.test.ts`.

---

### Task 8: Full Regression & Bundle Verification

**Files:**
- Verify only

- [ ] Run `pnpm fmt` and `pnpm exec -- biome check ./src ./api`.
- [ ] Run `pnpm tsc --noEmit`.
- [ ] Run `pnpm build`.
- [ ] Run `pnpm test` and `pnpm run test:security`.
- [ ] Verify `vercel.json` against `https://openapi.vercel.sh/vercel.json` and confirm local `vercel build` succeeds with all 6 functions well below Serverless size limits.
- [ ] Check `git status --short` and `git diff --check` to ensure a clean repository state.
