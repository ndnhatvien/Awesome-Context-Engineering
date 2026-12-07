# Local Development Handoff — Phase 2 and Phase 3

**Updated:** 2026-12-07  
**Repository:** `ndnhatvien/Awesome-Context-Engineering`

## Current GitHub state

| Item | State | Details |
|---|---|---|
| Phase 2 | Open PR #8 | `phase2/runtime-security-hardening`; base for Phase 3; not merged |
| Phase 3 | Open draft PR #9 | `phase3/security-assurance`; stacked on Phase 2 |
| Phase 3 head | Committed | `498bf4e3e6ff1c9609b64ecd55dc3c186de203ba` |
| Phase 3 smoke install | Passed | Workflow run #164; Node 22 npm and pnpm jobs succeeded (one package-manager-specific step is skipped in each matrix job) |
| Phase 2 CI | Not confirmed | No workflow run was returned for the recorded Phase 2 head |
| Phase 3 security assurance workflow | Not yet verified | Must be run after Phase 2 is merged and PR #9 is retargeted to `main` |

**Important:** PR #9 includes the Phase 2 branch as its base. Do not rebase Phase 3 onto `main` while PR #8 is still open unless you intentionally want to resolve the stacked-PR dependency.

## 1. Fetch Phase 3 locally

From an existing clone:

```bash
git status --short
git fetch origin
git switch --create phase3/security-assurance --track origin/phase3/security-assurance
```

If the local branch already exists:

```bash
git switch phase3/security-assurance
git pull --ff-only
```

If the branch is not visible on your remote, fetch it explicitly:

```bash
git fetch origin phase3/security-assurance
git switch -c phase3/security-assurance FETCH_HEAD
```

Verify that you are on the expected commit:

```bash
git log -1 --oneline
git status --short
```

Expected head at handoff: `498bf4e` (later commits may exist if you continue locally).

## 2. Install and run checks

Use the Node version pinned by `.node-version` and pnpm 10 as configured by CI.

```bash
pnpm install --frozen-lockfile

# Focused security regression suite
pnpm run test:security

# Full regression suite
pnpm test

# Static checks and package build
pnpm biome check ./src --max-diagnostics=100
pnpm tsc --noEmit
pnpm build
```

Record the first failing command and complete relevant error output. Fix root causes, add a regression test, then rerun the focused suite and full checks. Do not claim production verification based on mocks.

## 3. Phase 3 work already committed

- `docs/THREAT_MODEL.md`: STRIDE, assets, trust boundaries, abuse cases, residual risks.
- `docs/SECURITY_TESTING.md`: adversarial verification matrix and production evidence checklist.
- `docs/INCIDENT_RESPONSE.md`: incident severity, containment, credential rotation, audit integrity recovery.
- `package.json`: `test:security` script.
- `.github/workflows/security-assurance.yml`: focused security tests, full tests, type check, build, lint.
- `README.md`: Phase 3 documentation links.

## 4. Recommended local execution order

1. Run `pnpm run test:security`; fix any regressions in authentication, tokens, MCP, audit, rate limiting, SSRF, request boundaries, pinned transport, CORS, or Supabase request behavior.
2. Run the full test suite, Biome, TypeScript, and build. Keep the lockfile frozen unless a dependency change is deliberate and reviewed.
3. Review audit integrity behavior: key separation, historical key verification, checkpoint export, external archive, and failure policy. Add tests where coverage is missing.
4. Review authorization and tenant isolation in a real PostgreSQL/Supabase test environment. Unit mocks are not evidence of deployed RLS.
5. Complete the production checklist in `docs/SECURITY_TESTING.md`: Upstash multi-instance behavior, Vercel runtime/configuration, egress restrictions, external checkpoint archive, backup restore, and alert delivery.
6. Update this handoff document and PR #9 body with actual commands, commit SHA, CI links, results, and unresolved risks.

## 5. PR and merge sequence

1. Finish local work on `phase3/security-assurance` and push commits to the same branch:
   ```bash
   git add <reviewed-files>
   git commit -m "security: address phase 3 verification findings"
   git push origin phase3/security-assurance
   ```
2. Resolve and merge PR #8 only after its own current CI and review requirements pass.
3. Once PR #8 is merged, retarget PR #9 from `phase2/runtime-security-hardening` to `main`.
4. Confirm the dedicated Security Assurance workflow and all required CI checks are green on the updated PR head.
5. Merge PR #9 only after review and the production release gate.

PR links:
- Phase 2: https://github.com/ndnhatvien/Awesome-Context-Engineering/pull/8
- Phase 3: https://github.com/ndnhatvien/Awesome-Context-Engineering/pull/9

## 6. Explicitly out of scope for a local green build

These require a controlled deployment or external operational system:

- Supabase RLS, grants, migration application, and cross-tenant negative tests.
- Upstash shared limiter behavior across multiple serverless instances and outage behavior.
- Vercel environment separation, runtime support, exact CORS origins, and secret hygiene.
- Network egress firewall rules and metadata/private-range blocking.
- External WORM/archive storage for signed audit checkpoints and independent verification.
- Backup restoration, incident alert delivery, and recovery drills.
- Independent penetration test and security review.

Do not store secrets or production user data in test output, evidence records, or this repository.
