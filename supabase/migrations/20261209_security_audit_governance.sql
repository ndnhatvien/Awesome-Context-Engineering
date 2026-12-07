-- Phase 1 governance: bounded export, retention controls, and signed checkpoints.
-- The primary ledger remains immutable; retention means archive/hold policy, never deletion.

CREATE TABLE IF NOT EXISTS public.security_audit_retention_policy (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  policy_version INTEGER NOT NULL DEFAULT 1 CHECK (policy_version > 0),
  minimum_retention_days INTEGER NOT NULL DEFAULT 365 CHECK (minimum_retention_days >= 365),
  archive_after_days INTEGER NOT NULL DEFAULT 90 CHECK (archive_after_days >= 1),
  archive_required BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO public.security_audit_retention_policy(singleton)
VALUES (TRUE) ON CONFLICT (singleton) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.security_audit_checkpoints (
  checkpoint_id UUID PRIMARY KEY,
  generated_at TIMESTAMPTZ NOT NULL,
  through_sequence_id BIGINT NOT NULL CHECK (through_sequence_id >= 0),
  chain_hash TEXT NOT NULL CHECK (chain_hash ~ '^[a-f0-9]{64}$'),
  key_id TEXT NOT NULL CHECK (key_id ~ '^[A-Za-z0-9._-]{1,64}$'),
  signature TEXT NOT NULL CHECK (signature ~ '^[a-f0-9]{64}$'),
  payload JSONB NOT NULL,
  inserted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS public.security_audit_archive_receipts (
  receipt_id UUID PRIMARY KEY,
  through_sequence_id BIGINT NOT NULL CHECK (through_sequence_id >= 0),
  chain_hash TEXT NOT NULL CHECK (chain_hash ~ '^[a-f0-9]{64}$'),
  archive_uri_ref TEXT NOT NULL CHECK (length(archive_uri_ref) BETWEEN 1 AND 128),
  archived_at TIMESTAMPTZ NOT NULL,
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  inserted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

ALTER TABLE public.security_audit_retention_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.security_audit_retention_policy FORCE ROW LEVEL SECURITY;
ALTER TABLE public.security_audit_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.security_audit_checkpoints FORCE ROW LEVEL SECURITY;
ALTER TABLE public.security_audit_archive_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.security_audit_archive_receipts FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.security_audit_retention_policy FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.security_audit_checkpoints FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.security_audit_archive_receipts FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.reject_security_audit_governance_mutation()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'security audit governance records are append-only';
END;
$$;
DROP TRIGGER IF EXISTS security_audit_checkpoints_immutable
  ON public.security_audit_checkpoints;
CREATE TRIGGER security_audit_checkpoints_immutable
  BEFORE UPDATE OR DELETE ON public.security_audit_checkpoints
  FOR EACH ROW EXECUTE FUNCTION public.reject_security_audit_governance_mutation();
DROP TRIGGER IF EXISTS security_audit_archive_receipts_immutable
  ON public.security_audit_archive_receipts;
CREATE TRIGGER security_audit_archive_receipts_immutable
  BEFORE UPDATE OR DELETE ON public.security_audit_archive_receipts
  FOR EACH ROW EXECUTE FUNCTION public.reject_security_audit_governance_mutation();

-- Cursor is the last sequence ID already delivered. The caller must persist it
-- only after its destination has durably accepted the page.
CREATE OR REPLACE FUNCTION public.export_security_audit_events(
  p_after_sequence_id BIGINT DEFAULT 0,
  p_through_sequence_id BIGINT DEFAULT NULL,
  p_limit INTEGER DEFAULT 200
)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 200), 1), 500);
  v_through BIGINT;
  v_rows JSONB;
  v_next BIGINT;
  v_head_sequence BIGINT;
  v_head_hash TEXT;
  v_policy JSONB;
BEGIN
  IF p_after_sequence_id < 0 OR
     (p_through_sequence_id IS NOT NULL AND p_through_sequence_id < p_after_sequence_id)
  THEN RAISE EXCEPTION 'invalid audit export cursor'; END IF;

  SELECT last_sequence_id, last_hash INTO v_head_sequence, v_head_hash
  FROM public.security_audit_chain_head WHERE singleton = TRUE;
  v_through := LEAST(COALESCE(p_through_sequence_id, v_head_sequence), v_head_sequence);

  SELECT COALESCE(jsonb_agg(to_jsonb(page) ORDER BY page.sequence_id), '[]'::jsonb),
         MAX(page.sequence_id)
  INTO v_rows, v_next
  FROM (
    SELECT sequence_id, event_id, occurred_at, event, previous_hash, entry_hash
    FROM public.security_audit_events
    WHERE sequence_id > p_after_sequence_id AND sequence_id <= v_through
    ORDER BY sequence_id
    LIMIT v_limit
  ) AS page;

  SELECT jsonb_build_object(
    'policyVersion', policy_version,
    'minimumRetentionDays', minimum_retention_days,
    'archiveAfterDays', archive_after_days,
    'archiveRequired', archive_required
  ) INTO v_policy
  FROM public.security_audit_retention_policy WHERE singleton = TRUE;

  RETURN jsonb_build_object(
    'events', v_rows,
    'nextAfterSequenceId', COALESCE(v_next, p_after_sequence_id),
    'hasMore', COALESCE(v_next, p_after_sequence_id) < v_through,
    'throughSequenceId', v_through,
    'chainHeadSequenceId', v_head_sequence,
    'chainHeadHash', v_head_hash,
    'retentionPolicy', v_policy
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.record_security_audit_checkpoint(p_checkpoint JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id UUID;
  v_sequence BIGINT;
  v_hash TEXT;
BEGIN
  IF jsonb_typeof(p_checkpoint) <> 'object'
     OR NOT (p_checkpoint ?& ARRAY[
       'checkpointId','generatedAt','throughSequenceId','chainHash','keyId','signature'
     ])
     OR (p_checkpoint - ARRAY[
       'checkpointId','generatedAt','throughSequenceId','chainHash','keyId','signature'
     ]) <> '{}'::jsonb
     OR (p_checkpoint->>'chainHash') !~ '^[a-f0-9]{64}$'
     OR (p_checkpoint->>'signature') !~ '^[a-f0-9]{64}$'
     OR (p_checkpoint->>'keyId') !~ '^[A-Za-z0-9._-]{1,64}$'
  THEN RAISE EXCEPTION 'invalid security audit checkpoint'; END IF;

  v_id := (p_checkpoint->>'checkpointId')::UUID;
  v_sequence := (p_checkpoint->>'throughSequenceId')::BIGINT;
  v_hash := p_checkpoint->>'chainHash';

  IF NOT EXISTS (
    SELECT 1 FROM public.security_audit_chain_head
    WHERE singleton = TRUE
      AND last_sequence_id >= v_sequence
      AND (last_sequence_id <> v_sequence OR last_hash = v_hash)
  ) THEN RAISE EXCEPTION 'checkpoint does not match current chain'; END IF;

  INSERT INTO public.security_audit_checkpoints(
    checkpoint_id, generated_at, through_sequence_id, chain_hash,
    key_id, signature, payload
  ) VALUES (
    v_id, (p_checkpoint->>'generatedAt')::TIMESTAMPTZ, v_sequence,
    v_hash, p_checkpoint->>'keyId', p_checkpoint->>'signature', p_checkpoint
  )
  ON CONFLICT (checkpoint_id) DO NOTHING;

  RETURN jsonb_build_object('recorded', TRUE, 'checkpointId', v_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.record_security_audit_archive_receipt(p_receipt JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE v_id UUID;
BEGIN
  IF jsonb_typeof(p_receipt) <> 'object'
     OR NOT (p_receipt ?& ARRAY[
       'receiptId','throughSequenceId','chainHash','archiveUriRef','archivedAt','verified'
     ])
     OR (p_receipt - ARRAY[
       'receiptId','throughSequenceId','chainHash','archiveUriRef','archivedAt','verified'
     ]) <> '{}'::jsonb
     OR (p_receipt->>'chainHash') !~ '^[a-f0-9]{64}$'
     OR length(p_receipt->>'archiveUriRef') NOT BETWEEN 1 AND 128
     OR jsonb_typeof(p_receipt->'verified') <> 'boolean'
  THEN RAISE EXCEPTION 'invalid security audit archive receipt'; END IF;
  v_id := (p_receipt->>'receiptId')::UUID;
  INSERT INTO public.security_audit_archive_receipts(
    receipt_id, through_sequence_id, chain_hash, archive_uri_ref, archived_at, verified
  ) VALUES (
    v_id, (p_receipt->>'throughSequenceId')::BIGINT,
    p_receipt->>'chainHash', p_receipt->>'archiveUriRef',
    (p_receipt->>'archivedAt')::TIMESTAMPTZ, (p_receipt->>'verified')::BOOLEAN
  ) ON CONFLICT (receipt_id) DO NOTHING;
  RETURN jsonb_build_object('recorded', TRUE, 'receiptId', v_id);
END;
$$;

REVOKE ALL ON FUNCTION public.export_security_audit_events(BIGINT, BIGINT, INTEGER)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_security_audit_checkpoint(JSONB)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_security_audit_archive_receipt(JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.export_security_audit_events(BIGINT, BIGINT, INTEGER)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.record_security_audit_checkpoint(JSONB)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.record_security_audit_archive_receipt(JSONB)
  TO service_role;


-- Lock down direct service-role table access as well: callers must use
-- SECURITY DEFINER RPCs, never mutate ledger/governance tables directly.
REVOKE ALL ON public.security_audit_events FROM service_role;
REVOKE ALL ON public.security_audit_chain_head FROM service_role;
REVOKE ALL ON SEQUENCE public.security_audit_events_sequence_id_seq FROM service_role;
REVOKE ALL ON public.security_audit_retention_policy FROM service_role;
REVOKE ALL ON public.security_audit_checkpoints FROM service_role;
REVOKE ALL ON public.security_audit_archive_receipts FROM service_role;
REVOKE ALL ON FUNCTION public.reject_security_audit_mutation()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.reject_security_audit_governance_mutation()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.reject_security_audit_truncate()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'security audit ledger cannot be truncated';
END;
$$;
DROP TRIGGER IF EXISTS security_audit_events_no_truncate
  ON public.security_audit_events;
CREATE TRIGGER security_audit_events_no_truncate
  BEFORE TRUNCATE ON public.security_audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION public.reject_security_audit_truncate();
REVOKE ALL ON FUNCTION public.reject_security_audit_truncate()
  FROM PUBLIC, anon, authenticated, service_role;

-- Bind checkpoints and archive receipts to an exact ledger position, not merely
-- to a hash-shaped value or a sequence lower than the current head.
CREATE OR REPLACE FUNCTION public.record_security_audit_checkpoint(p_checkpoint JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id UUID;
  v_sequence BIGINT;
  v_hash TEXT;
  v_expected_hash TEXT;
BEGIN
  IF jsonb_typeof(p_checkpoint) <> 'object'
     OR NOT (p_checkpoint ?& ARRAY[
       'checkpointId','generatedAt','throughSequenceId','chainHash','keyId','signature'
     ])
     OR (p_checkpoint - ARRAY[
       'checkpointId','generatedAt','throughSequenceId','chainHash','keyId','signature'
     ]) <> '{}'::jsonb
     OR (p_checkpoint->>'chainHash') !~ '^[a-f0-9]{64}$'
     OR (p_checkpoint->>'signature') !~ '^[a-f0-9]{64}$'
     OR (p_checkpoint->>'keyId') !~ '^[A-Za-z0-9._-]{1,64}$'
  THEN RAISE EXCEPTION 'invalid security audit checkpoint'; END IF;

  v_id := (p_checkpoint->>'checkpointId')::UUID;
  v_sequence := (p_checkpoint->>'throughSequenceId')::BIGINT;
  v_hash := p_checkpoint->>'chainHash';

  IF v_sequence = 0 THEN
    v_expected_hash := repeat('0', 64);
  ELSE
    SELECT entry_hash INTO v_expected_hash
    FROM public.security_audit_events WHERE sequence_id = v_sequence;
  END IF;
  IF v_expected_hash IS NULL OR v_expected_hash <> v_hash THEN
    RAISE EXCEPTION 'checkpoint does not match an exact ledger position';
  END IF;

  INSERT INTO public.security_audit_checkpoints(
    checkpoint_id, generated_at, through_sequence_id, chain_hash,
    key_id, signature, payload
  ) VALUES (
    v_id, (p_checkpoint->>'generatedAt')::TIMESTAMPTZ, v_sequence,
    v_hash, p_checkpoint->>'keyId', p_checkpoint->>'signature', p_checkpoint
  ) ON CONFLICT (checkpoint_id) DO NOTHING;

  IF NOT EXISTS (
    SELECT 1 FROM public.security_audit_checkpoints
    WHERE checkpoint_id = v_id AND payload = p_checkpoint
  ) THEN RAISE EXCEPTION 'checkpoint id reused with different content'; END IF;

  RETURN jsonb_build_object('recorded', TRUE, 'checkpointId', v_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.record_security_audit_archive_receipt(p_receipt JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id UUID;
  v_sequence BIGINT;
  v_hash TEXT;
  v_expected_hash TEXT;
BEGIN
  IF jsonb_typeof(p_receipt) <> 'object'
     OR NOT (p_receipt ?& ARRAY[
       'receiptId','throughSequenceId','chainHash','archiveUriRef','archivedAt','verified'
     ])
     OR (p_receipt - ARRAY[
       'receiptId','throughSequenceId','chainHash','archiveUriRef','archivedAt','verified'
     ]) <> '{}'::jsonb
     OR (p_receipt->>'chainHash') !~ '^[a-f0-9]{64}$'
     OR length(p_receipt->>'archiveUriRef') NOT BETWEEN 1 AND 128
     OR jsonb_typeof(p_receipt->'verified') <> 'boolean'
  THEN RAISE EXCEPTION 'invalid security audit archive receipt'; END IF;
  v_id := (p_receipt->>'receiptId')::UUID;
  v_sequence := (p_receipt->>'throughSequenceId')::BIGINT;
  v_hash := p_receipt->>'chainHash';
  IF v_sequence = 0 THEN
    v_expected_hash := repeat('0', 64);
  ELSE
    SELECT entry_hash INTO v_expected_hash
    FROM public.security_audit_events WHERE sequence_id = v_sequence;
  END IF;
  IF v_expected_hash IS NULL OR v_expected_hash <> v_hash THEN
    RAISE EXCEPTION 'archive receipt does not match an exact ledger position';
  END IF;

  INSERT INTO public.security_audit_archive_receipts(
    receipt_id, through_sequence_id, chain_hash, archive_uri_ref, archived_at, verified
  ) VALUES (
    v_id, v_sequence, v_hash, p_receipt->>'archiveUriRef',
    (p_receipt->>'archivedAt')::TIMESTAMPTZ, (p_receipt->>'verified')::BOOLEAN
  ) ON CONFLICT (receipt_id) DO NOTHING;

  IF NOT EXISTS (
    SELECT 1 FROM public.security_audit_archive_receipts
    WHERE receipt_id = v_id AND through_sequence_id = v_sequence
      AND chain_hash = v_hash AND archive_uri_ref = p_receipt->>'archiveUriRef'
      AND verified = (p_receipt->>'verified')::BOOLEAN
  ) THEN RAISE EXCEPTION 'archive receipt id reused with different content'; END IF;

  RETURN jsonb_build_object('recorded', TRUE, 'receiptId', v_id);
END;
$$;
