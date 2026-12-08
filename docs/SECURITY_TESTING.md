# Security Verification and Adversarial Test Plan

**Phase:** 3 — Security Verification & Continuous Assurance

## 1. Purpose

This plan turns the threat model into repeatable checks. It distinguishes automated repository evidence from production controls that must be verified in the deployed environment.

## 2. Local commands

Run with the repository's supported Node version and frozen lockfile:

```bash
pnpm install --frozen-lockfile
pnpm run test:security
pnpm biome check ./src --max-diagnostics=100
pnpm tsc --noEmit
pnpm build
```

The security suite is a focused regression suite, not a replacement for `pnpm test`. Release candidates must pass both.

## 3. Automated verification matrix

| Domain | Required adversarial cases | Expected result | Test evidence |
|---|---|---|---|
| URL policy | HTTP, credentials, fragment, IP literal, unexpected port, unapproved host | Reject | `url-safety.test.ts` |
| DNS/SSRF | Private or mixed DNS answers, reserved IPv4/IPv6, lookup failure, rebinding attempt | Reject before unsafe connection | `url-safety.test.ts`, `pinned-fetch.test.ts` |
| Outbound transport | One DNS resolution, pinned socket lookup, redirects, abort/timeout, response cap | No second lookup, no redirect follow, bounded failure | `pinned-fetch.test.ts` |
| Request boundaries | Content-Length, chunked stream, absent length, pre-parsed body, malformed JSON, over-limit body | Stable 400/413; bounded read | `request-boundary.test.ts` |
| Authentication | Missing/malformed/revoked token, query-string credential, unsupported method | Deny without secret disclosure | `api-auth-hardening.test.ts`, `api-token-security.test.ts`, `mcp-auth-hardening.test.ts` |
| Authorization | Cross-owner token access, scope mismatch, inactive grant | Deny | Existing authorization/token tests |
| Rate limiting | Concurrent identities, threshold exceeded, unavailable backend | Correct isolation and bounded retry; protected route fails closed | `rate-limit.test.ts` |
| Browser/API | Exact origin, unknown origin, wildcard, preflight, security headers | Exact allowlist only; consistent headers | `http-security.test.ts` |
| Audit | Key separation, chain verification, persistence failure, export/checkpoint integrity | Detect invalid evidence; no sensitive payload leakage | `security-audit*.test.ts` |
| Persistence integration | RLS, append-only constraints, grants, migration compatibility | Tenant isolation and least privilege | PostgreSQL integration test + deployment verification |

## 4. Adversarial test design rules

1. Use deterministic fixtures and injected transports/resolvers. Do not make tests depend on public DNS, external APIs, or production secrets.
2. Include both positive and negative cases. A suite that only proves rejection can accidentally break all legitimate traffic.
3. Test boundaries exactly at the configured limit and one byte/object beyond it.
4. Test concurrent requests with deterministic clocks or isolated test state.
5. Never commit real credentials, personal data, private source repositories, or production audit records as fixtures.
6. Do not treat mocks as evidence that cloud provider policies are correctly configured.
7. Keep security test adapters out of public package exports and production configuration paths.

## 5. Production verification (manual/controlled environment)

Before production release, capture dated evidence for:

- Supabase: RLS enabled on every tenant-scoped table; service-role key restricted to server-side secrets; grants reviewed; migrations applied; cross-tenant negative test executed.
- Upstash: REST URL/token configured as deployment secrets; shared limiter exercised across at least two serverless instances; outage behavior verified.
- Vercel: Node runtime confirmed for pinned HTTPS transport; exact CORS origins configured; preview/production environment variables separated; logs do not include secrets.
- Network: egress policy restricts outbound traffic to required destinations where feasible; metadata/private ranges blocked independently of application policy.
- Audit: actor and checkpoint HMAC keys are distinct; rotation procedure tested; signed checkpoints exported to a separately controlled archive; restore/verification drill completed.
- Operations: alert delivery tested; incident owner/on-call path documented; backup restoration and rollback rehearsed.

Record evidence in the release ticket without copying secrets or sensitive user data.

## 6. Security finding severity and response

| Severity | Examples | Required handling |
|---|---|---|
| Critical | Authentication bypass, cross-tenant data access, active secret compromise, exploitable SSRF to metadata | Stop release; contain immediately; incident process |
| High | Authorization bypass, audit forgery, unrestricted resource exhaustion, broad CORS exposure | Block release; fix and add regression test |
| Medium | Missing defense-in-depth header, limited information leak, weak operational alert | Risk owner and dated remediation; release approval required |
| Low | Hardening/documentation gap with no demonstrated exploit path | Track and schedule |

Do not downgrade based solely on the absence of a known exploit. Consider data sensitivity, reachability, required privileges, and blast radius.

## 7. Evidence record template

```text
Commit:
Environment:
Test command / procedure:
Date (UTC):
Operator:
Result:
Artifacts / CI run:
Exceptions:
Risk owner:
Approval:
```

Do not place credentials, raw user content, or full security event payloads in this record.
