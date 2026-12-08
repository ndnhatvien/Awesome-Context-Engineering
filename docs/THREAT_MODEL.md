# Security Threat Model

**Status:** Phase 3 baseline  
**Review cadence:** Every release with security-sensitive changes; at least quarterly  
**Scope:** ACE CLI, local runtime, HTTP/MCP APIs, Vercel serverless APIs, provider integrations, Supabase, Upstash, and audit persistence.

This document is an engineering threat model, not a certification or a substitute for an independent penetration test.

## 1. Security objectives

1. Prevent unauthorized access to user data, API tokens, administrative operations, and protected endpoints.
2. Prevent server-side request forgery, DNS rebinding, redirect-based policy bypass, and unbounded outbound resource consumption.
3. Preserve confidentiality and integrity of secrets, provider credentials, and audit records.
4. Make abuse, privilege changes, and security-relevant failures attributable without placing credentials or sensitive payloads in logs.
5. Fail closed for security controls whose absence would otherwise expose protected operations.
6. Keep local-first operation and cloud deployment boundaries explicit; do not imply that local filesystem protections secure a hosted deployment.

## 2. Assets and security impact

| Asset | Examples | Primary impact if compromised |
|---|---|---|
| User source code and indexed chunks | Local workspace, LanceDB, Supabase chunks | Confidentiality, integrity |
| API tokens and provider keys | ACE tokens, BYOK keys, Supabase service key, Upstash token | Account takeover, cost abuse, data access |
| Identity and authorization state | Actor identity, token ownership, scopes | Privilege escalation, IDOR |
| Audit evidence | Append-only events, checkpoints, HMAC keys | Loss of accountability, repudiation |
| Runtime availability | Search, MCP, indexing, provider calls | Denial of service, cost exhaustion |
| Deployment configuration | CORS allowlist, host allowlist, secrets, RLS | Broad compromise |
| Dependency and build chain | pnpm lockfile, GitHub Actions, release artifacts | Supply-chain compromise |

## 3. Trust boundaries and data flows

- **TB-1: Local process boundary.** CLI input, workspace files, plugins, and local databases enter the ACE process. Treat repository content and tool output as untrusted data.
- **TB-2: Browser/API boundary.** Browser clients and MCP clients call serverless endpoints. Authenticate before protected actions; validate method, body size, schema, origin, and authorization independently.
- **TB-3: Provider egress boundary.** Embedding, reranking, Supabase, Upstash, audit persistence, and remote-agent calls cross the network. Enforce hostname policy, DNS validation, pinned connections, redirect denial, timeouts, and response limits.
- **TB-4: Persistence boundary.** Supabase/PostgreSQL and local storage hold user and audit data. Apply least privilege, tenant isolation, RLS where applicable, retention, backup, and restore controls.
- **TB-5: CI/CD boundary.** Pull requests, dependencies, workflow actions, secrets, and release artifacts can influence shipped code. Use least-privilege workflow permissions and protected release gates.

## 4. Threat analysis (STRIDE)

| Threat | Abuse case | Required controls | Verification evidence |
|---|---|---|---|
| Spoofing | Attacker reuses or forges an API token | Token authentication, ownership binding, revocation, no query-string credentials | API auth and token security tests |
| Tampering | Attacker modifies audit records or checkpoint material | Append-only persistence, hash chain, HMAC key separation, external checkpoint/archive | Audit persistence/governance tests and operational checkpoint verification |
| Repudiation | Operator denies a sensitive action | Structured security audit events with stable actor pseudonym and correlation ID | Audit event schema tests; external archive evidence |
| Information disclosure | Error/log leaks tokens, keys, source text, or provider responses | Redaction, bounded metadata, no raw secrets/narratives in audit events, no-store headers | Log redaction review and API header tests |
| Denial of service | Oversized bodies, repeated requests, slow providers, huge responses | Body limits, distributed rate limiting, timeouts, response ceilings, bounded concurrency | Request boundary, rate limit, pinned fetch tests |
| Elevation of privilege | Cross-user token access, scope confusion, CORS trust abuse | Server-side ownership checks, explicit scopes, exact-origin CORS, least privilege | AuthZ regression tests and deployment RLS validation |

## 5. High-priority abuse cases

### A. SSRF and DNS rebinding
- Supply a private, loopback, link-local, metadata, reserved, or mixed public/private DNS answer.
- Change DNS between validation and connection.
- Return a redirect to an untrusted host.
- Use credentials, fragments, unexpected ports, IP literals, or a deceptive hostname suffix.
- Exhaust memory with an oversized provider response.

**Expected:** reject unsafe destinations before connection; pin the validated address to the actual socket; preserve TLS hostname verification; never follow redirects; enforce response and timeout bounds.

### B. Authentication, authorization, and token lifecycle
- Call protected routes without credentials or with malformed credentials.
- Reuse a revoked token, use another user's token identifier, or enumerate token resources.
- Attempt scope escalation, cross-tenant access, or identity substitution.
- Put credentials in query parameters or referer-visible URLs.

**Expected:** deny by default, enforce ownership on every object operation, return stable errors without leaking existence, and keep credentials out of URLs and logs.

### C. Rate-limit and resource abuse
- Rotate identities, vary endpoint names, send parallel requests, or exploit missing shared storage.
- Send chunked bodies without Content-Length or framework-preparsed oversized objects.
- Cause slow DNS/provider responses or return oversized payloads.

**Expected:** distributed controls on protected hosted endpoints, bounded parser behavior, bounded outbound work, and fail-closed behavior when a required limiter is unavailable.

### D. CORS and browser security
- Use wildcard, suffix-confusion, null, or unconfigured origins.
- Attempt credentialed cross-origin access.
- Abuse preflight behavior or cache a sensitive API response.

**Expected:** exact configured origins only, no wildcard and no credentialed CORS; deny unconfigured origins and apply security/cache headers consistently.

### E. Audit evidence
- Reuse the actor pseudonymization key as checkpoint key.
- Modify, delete, reorder, truncate, or replay persisted events/checkpoints.
- Rotate a key without retaining verification material for the applicable retention window.
- Cause audit persistence to fail while protected operations continue.

**Expected:** detect chain/checkpoint mismatch; keep keys separate; document rotation overlap; apply explicit fail-open/fail-closed policy per event class; archive checkpoints outside the primary database.

## 6. Assumptions and residual risks

- DNS pinning protects the application connection path; it does not replace network egress firewalling.
- Application tests cannot prove production Supabase RLS, Vercel configuration, Upstash availability, cloud IAM, or external WORM retention.
- A hash chain stored only in the same mutable database is not independently tamper-proof. Export signed checkpoints to a separately controlled archive.
- Local filesystem permissions, local SQLite, and local process isolation are deployment-specific and are not inherited by hosted serverless execution.
- The repository does not perform emergency dispatch, continuous user monitoring, or automated risk scoring.
- No security test suite proves absence of vulnerabilities. Independent penetration testing and operational drills remain release prerequisites for production-sensitive deployments.

## 7. Change review checklist

For every security-sensitive PR, record:
- affected assets and trust boundaries;
- attacker-controlled inputs and their maximum size;
- authentication, authorization, tenant ownership, and failure behavior;
- outbound destinations, redirect behavior, DNS handling, timeout, and response ceiling;
- audit event coverage and prohibited sensitive fields;
- tests added for both rejection and legitimate behavior;
- deployment variables, migrations, permissions, rollback, and monitoring impact;
- residual risks and the owner/date for remediation.
