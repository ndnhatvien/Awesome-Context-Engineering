-- ============================================================================
-- ACE Multi-Account Auth (Email + Linux.do), CDK Redemption & Quota Governance
-- ============================================================================

-- 1. Global System Settings (singleton row id = 'global')
CREATE TABLE IF NOT EXISTS public.ace_system_settings (
  id TEXT PRIMARY KEY DEFAULT 'global',
  registration_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  invite_required BOOLEAN NOT NULL DEFAULT FALSE,
  email_verification_required BOOLEAN NOT NULL DEFAULT FALSE,
  default_max_projects INTEGER NOT NULL DEFAULT 5,
  default_max_api_tokens INTEGER NOT NULL DEFAULT 5,
  default_query_credits INTEGER NOT NULL DEFAULT 1000,
  updated_at BIGINT NOT NULL DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
);

INSERT INTO public.ace_system_settings (
  id, registration_enabled, invite_required, email_verification_required,
  default_max_projects, default_max_api_tokens, default_query_credits
) VALUES ('global', TRUE, FALSE, FALSE, 5, 5, 1000)
ON CONFLICT (id) DO NOTHING;

-- 2. User Accounts (Email + Linux.do Connect OAuth2)
CREATE TABLE IF NOT EXISTS public.ace_accounts (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE,
  password_hash TEXT,
  email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  linuxdo_id TEXT UNIQUE,
  linuxdo_username TEXT,
  linuxdo_name TEXT,
  linuxdo_trust_level INTEGER NOT NULL DEFAULT 0,
  avatar_url TEXT,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  session_version INTEGER NOT NULL DEFAULT 1,
  max_projects INTEGER NOT NULL DEFAULT 5,
  max_api_tokens INTEGER NOT NULL DEFAULT 5,
  query_credits INTEGER NOT NULL DEFAULT 1000,
  used_queries INTEGER NOT NULL DEFAULT 0,
  invited_by_code TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  last_login_at BIGINT
);

CREATE INDEX IF NOT EXISTS idx_ace_accounts_email ON public.ace_accounts(email);
CREATE INDEX IF NOT EXISTS idx_ace_accounts_linuxdo_id ON public.ace_accounts(linuxdo_id);
CREATE INDEX IF NOT EXISTS idx_ace_accounts_created_at ON public.ace_accounts(created_at DESC);

-- 3. Per-Account Projects (Quota Enforcement & Tenant Namespace Isolation)
CREATE TABLE IF NOT EXISTS public.ace_account_projects (
  account_id TEXT NOT NULL REFERENCES public.ace_accounts(id) ON DELETE CASCADE,
  project_slug TEXT NOT NULL,
  storage_project_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  last_accessed_at BIGINT NOT NULL,
  PRIMARY KEY (account_id, project_slug)
);

CREATE INDEX IF NOT EXISTS idx_ace_account_projects_storage
  ON public.ace_account_projects(storage_project_id);

-- 4. Account-Scoped API Tokens (ace_...)
CREATE TABLE IF NOT EXISTS public.ace_api_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES public.ace_accounts(id) ON DELETE CASCADE,
  description TEXT,
  created_at BIGINT NOT NULL,
  expires_at BIGINT,
  last_used_at BIGINT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE INDEX IF NOT EXISTS idx_ace_api_tokens_account ON public.ace_api_tokens(account_id);
CREATE INDEX IF NOT EXISTS idx_ace_api_tokens_hash ON public.ace_api_tokens(token_hash);

-- 5. Linux.do CDK / Invite Codes & Redemptions
CREATE TABLE IF NOT EXISTS public.ace_cdk_codes (
  code TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  batch_name TEXT NOT NULL,
  code_type TEXT NOT NULL DEFAULT 'both' CHECK (code_type IN ('invite', 'quota', 'both')),
  grant_projects INTEGER NOT NULL DEFAULT 0,
  grant_api_tokens INTEGER NOT NULL DEFAULT 0,
  grant_credits INTEGER NOT NULL DEFAULT 0,
  max_uses INTEGER NOT NULL DEFAULT 1,
  used_count INTEGER NOT NULL DEFAULT 0,
  require_linuxdo BOOLEAN NOT NULL DEFAULT FALSE,
  min_trust_level INTEGER NOT NULL DEFAULT 0,
  one_per_batch_per_user BOOLEAN NOT NULL DEFAULT TRUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  expires_at BIGINT,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ace_cdk_codes_batch ON public.ace_cdk_codes(batch_id);

CREATE TABLE IF NOT EXISTS public.ace_cdk_redemptions (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL REFERENCES public.ace_cdk_codes(code) ON DELETE CASCADE,
  batch_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES public.ace_accounts(id) ON DELETE CASCADE,
  linuxdo_id TEXT,
  redeemed_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ace_cdk_redemptions_batch_acct
  ON public.ace_cdk_redemptions(batch_id, account_id);
CREATE INDEX IF NOT EXISTS idx_ace_cdk_redemptions_batch_ld
  ON public.ace_cdk_redemptions(batch_id, linuxdo_id);

-- 6. Optional Email Verification OTPs
CREATE TABLE IF NOT EXISTS public.ace_email_otps (
  email TEXT PRIMARY KEY,
  otp_hash TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
);
