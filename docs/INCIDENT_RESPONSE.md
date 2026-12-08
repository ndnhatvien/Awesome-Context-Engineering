# Security Incident Response and Recovery

**Status:** Operational baseline; deployment owners must fill in named contacts and provider-specific console links before production use.

## 1. Principles

- Protect people and customer data first; preserve evidence without collecting unnecessary content.
- Contain compromised credentials and attack paths before attempting broad remediation.
- Prefer reversible, scoped actions. Record who authorized each high-impact action.
- Do not put API keys, access tokens, raw source code, or sensitive request bodies in incident tickets or chat.
- Do not claim an incident is resolved until credentials are rotated, exposure is bounded, integrity is checked, and monitoring confirms stability.

## 2. Severity and activation

- **SEV-1:** confirmed unauthorized data access, active credential compromise with privileged access, cross-tenant exposure, or exploitable critical SSRF.
- **SEV-2:** credible authorization bypass, audit integrity failure, sustained abuse, or material service disruption.
- **SEV-3:** isolated suspicious activity or a contained policy/configuration violation without evidence of data exposure.
- **SEV-4:** low-impact hardening issue or false positive.

The deployment owner assigns an incident commander and security/engineering lead. For SEV-1/2, suspend affected releases and preserve relevant audit/checkpoint evidence.

## 3. First-response checklist

1. Open an incident record; assign severity, commander, and UTC start time.
2. Identify affected service, environment, tenant scope, endpoint, time window, and suspected credentials.
3. Preserve relevant CI run IDs, deployment IDs, security event IDs, checkpoint IDs, and bounded infrastructure logs.
4. Avoid copying request bodies, provider secrets, or user source content into the incident record.
5. Decide whether to disable the affected endpoint, revoke credentials, block a hostname, or roll back a deployment.
6. Notify the designated privacy/legal/customer contacts according to the organization's obligations and contractual timelines.

## 4. Credential containment and rotation

| Credential / control | Immediate containment | Recovery |
|---|---|---|
| ACE API token | Revoke affected token(s); disable token issuance if ownership compromise is suspected | Issue least-privilege replacement; verify old token is rejected |
| Provider/BYOK key | Disable or rotate at provider; remove from deployment secret store and logs | Update secret manager; redeploy; verify provider access and billing |
| Supabase service-role key | Rotate/revoke through Supabase controls; restrict affected serverless functions if necessary | Update server-side secret only; verify grants/RLS and audit access |
| Upstash REST token | Rotate token; temporarily disable protected routes if shared limiter cannot be trusted | Update deployment secret; verify cross-instance limiter behavior |
| Actor HMAC key | Stop relying on compromised pseudonyms for new attribution; preserve old key under restricted access if policy allows | Introduce a new key ID and controlled overlap for verification; document identity discontinuity |
| Checkpoint signing key | Mark affected checkpoints as potentially untrusted; preserve public verification metadata | Rotate key ID; sign a new checkpoint; verify and archive it independently |

Never reuse the actor pseudonymization key as the checkpoint signing key. Never put secret values in this runbook.

## 5. Containment playbooks

### SSRF / outbound egress abuse
- Disable the affected provider integration or remote-agent route.
- Remove untrusted custom host entries from `ACE_ALLOWED_PROVIDER_HOSTS`.
- Block suspected destinations at the egress firewall.
- Preserve hostname, resolved address metadata, timestamp, and correlation ID; do not log authorization headers or payloads.
- Verify pinned transport, redirect denial, DNS policy, and response limits before re-enabling.

### Token or authorization compromise
- Revoke the token and related sessions/credentials.
- Review token ownership, scopes, creation/revocation events, and access logs for the exposure window.
- Run cross-owner and revoked-token regression tests.
- If tenant isolation is uncertain, suspend affected data access until RLS and server-side authorization are verified.

### Rate-limit abuse or cost exhaustion
- Confirm the distributed limiter is configured and shared across instances.
- Tighten route-specific limits and temporarily block abusive identities/IP ranges where lawful and supported.
- Do not trust process-local counters as a substitute for a distributed limiter in multi-instance production.
- Check provider billing and cap outbound concurrency/response size.

### Audit integrity incident
- Preserve database snapshots and all external checkpoints before repair.
- Verify the hash chain and signatures with the appropriate historical key IDs.
- Compare the latest independently archived checkpoint with the database chain head.
- Treat missing or mismatched evidence as an integrity incident; do not silently regenerate or overwrite history.
- Restore from a known-good backup only after preserving forensic copies and documenting the gap.

## 6. Recovery and return to service

1. Patch the root cause and add a deterministic regression test.
2. Rotate all potentially exposed credentials; verify old credentials fail.
3. Validate authorization, RLS, CORS, rate limiting, egress, and audit integrity in a staging environment.
4. Restore service gradually; monitor denied requests, rate-limit events, provider failures, and audit persistence.
5. Verify backups and run a restore/checkpoint verification drill if persistence was affected.
6. Obtain incident commander approval and document residual risk before closing.

## 7. Post-incident review

Within the organization's incident review window, document:
- timeline and affected assets/tenants;
- root cause and contributing control failures;
- confirmed and plausible data exposure (clearly distinguished);
- containment and recovery actions;
- customer/regulatory notifications made by authorized personnel;
- tests, monitoring, and architecture changes required;
- owners and due dates for corrective actions.

The review must not include secrets or unnecessary user content.

## 8. Production ownership fields

Before production use, complete and periodically validate:
- Incident commander / backup:
- Security escalation contact:
- Privacy/legal contact:
- Provider account owners:
- Supabase project owner:
- Upstash account owner:
- Vercel project owner:
- External audit archive owner:
- Backup and restore operator:
- Customer communication owner:
