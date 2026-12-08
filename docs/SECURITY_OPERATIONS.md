# Security Operations Runbook

## Secret storage and rotation

Store production secrets only in the deployment platform's encrypted environment-variable store or an approved secret manager. Never commit .env files, credentials, signed URLs, access tokens, or production dumps.

| Secret | Rotation procedure |
|---|---|
| API access token | Issue a replacement token, update the consuming client, verify successful use, then revoke the old token. Tokens are high-entropy random values; only SHA-256 hashes are persisted. Use an expiry of at most 365 days and prefer shorter lifetimes. |
| Embedding/Reranker BYOK key | Replace the key in the owning provider account and client secret store; validate a test request; revoke the previous key. Per-request overrides are isolated with AsyncLocalStorage and must not be written to process.env. |
| Supabase service-role key | Rotate in Supabase, update the deployment secret, verify RPC access and audit persistence, then revoke the old key. Restrict its use to server-side code. |
| Upstash REST token | Rotate in Upstash, update the deployment secret, verify all protected endpoints can reach the shared limiter, then revoke the old token. Missing limiter configuration intentionally fails closed. |
| Audit actor HMAC key | Generate a new independent random key of at least 32 characters and update the deployment secret. Actor pseudonyms change after rotation; do not expect cross-key correlation. |
| Audit checkpoint HMAC key | Generate a separate random key of at least 32 characters, update ACE_AUDIT_CHECKPOINT_KEY_ID, and preserve the prior verification key in a restricted offline verifier until all checkpoints signed by it no longer need verification. Never reuse the actor HMAC key. |

For an emergency exposure, revoke/rotate the compromised secret first, invalidate affected API tokens, inspect the audit ledger and deployment logs, then document the incident without copying secret material into the incident record.

## Required deployment configuration

- UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN for distributed rate limiting.
- SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY for persistence.
- ACE_AUDIT_ACTOR_HMAC_KEY, ACE_AUDIT_CHECKPOINT_HMAC_KEY, and ACE_AUDIT_CHECKPOINT_KEY_ID; the two HMAC keys must be distinct.
- ACE_ALLOWED_PROVIDER_HOSTS only for explicitly approved custom provider or remote-agent hostnames.
- ACE_CORS_ALLOWED_ORIGINS for exact browser origins that require cross-origin access. Leave unset to deny cross-origin browser access.
- Network egress policy permitting only required provider, Supabase, and Upstash destinations while denying private, loopback, link-local, metadata-service, multicast, and reserved ranges.

## Audit ledger rollout

1. Apply migrations in order: 20261207_security_audit_ledger.sql, 20261208_security_audit_idempotency.sql, 20261209_security_audit_governance.sql.
2. Verify service-role RPC permissions and run the PostgreSQL integration test against a dedicated test project.
3. Confirm append and full-chain verification succeed.
4. Schedule periodic verification and signed checkpoint export to an independently administered immutable destination.
5. Configure encrypted backups, retention, alert delivery, and perform a restore drill.
6. Only then consider ACE_AUDIT_PERSISTENCE_REQUIRED=true.

Hash chaining and database triggers do not protect against a privileged database owner rewriting both data and metadata. External checkpoints are required for independent tamper evidence. The repository does not provision the external archive, scheduler, alert destination, or production firewall.

## Token persistence caveat

The token manager stores token hashes in SQLite when available and falls back to JSON/memory when SQLite is unavailable. A JSON/memory fallback is not a substitute for durable shared storage in multi-instance/serverless production. Before enabling token-management APIs in such a deployment, verify that the configured persistence mode is durable, backed up, access-restricted, and shared consistently across instances.

## Release gate

- Fresh CI, TypeScript check, build, and full tests are green.
- Dependency review, production dependency audit, and CodeQL findings are triaged.
- CORS origins and custom provider hosts are least-privilege.
- SSRF egress rules are deployed and tested independently of application validation.
- Supabase migrations, audit verification, external checkpoints, backups, and restore drill are complete.
- Token, provider-key, HMAC-key, and Upstash rotation owners are assigned.
- No unresolved critical/high security findings remain without a documented exception.
