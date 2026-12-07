-- Security audit ledger: append-only, transactionally serialized hash chain.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS public.security_audit_events (
  sequence_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id UUID NOT NULL UNIQUE,
  occurred_at TIMESTAMPTZ NOT NULL,
  event JSONB NOT NULL,
  previous_hash TEXT NOT NULL CHECK (previous_hash ~ '^[a-f0-9]{64}$'),
  entry_hash TEXT NOT NULL CHECK (entry_hash ~ '^[a-f0-9]{64}$'),
  inserted_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS public.security_audit_chain_head (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  last_sequence_id BIGINT NOT NULL DEFAULT 0,
  last_hash TEXT NOT NULL DEFAULT repeat('0', 64)
    CHECK (last_hash ~ '^[a-f0-9]{64}$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO public.security_audit_chain_head(singleton)
VALUES (TRUE) ON CONFLICT (singleton) DO NOTHING;

ALTER TABLE public.security_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.security_audit_events FORCE ROW LEVEL SECURITY;
ALTER TABLE public.security_audit_chain_head ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.security_audit_chain_head FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.security_audit_events FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.security_audit_chain_head FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.security_audit_events_sequence_id_seq
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.reject_security_audit_mutation()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'security audit ledger is append-only';
END;
$$;

DROP TRIGGER IF EXISTS security_audit_events_immutable
  ON public.security_audit_events;
CREATE TRIGGER security_audit_events_immutable
  BEFORE UPDATE OR DELETE ON public.security_audit_events
  FOR EACH ROW EXECUTE FUNCTION public.reject_security_audit_mutation();

CREATE OR REPLACE FUNCTION public.append_security_audit_event(p_event JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_event_id UUID;
  v_occurred_at TIMESTAMPTZ;
  v_previous_hash TEXT;
  v_entry_hash TEXT;
  v_sequence_id BIGINT;
BEGIN
  IF jsonb_typeof(p_event) <> 'object'
     OR NOT (p_event ?& ARRAY[
       'schemaVersion','eventId','occurredAt','surface',
       'action','outcome','reason'
     ])
     OR (p_event - ARRAY[
       'schemaVersion','eventId','occurredAt','surface',
       'action','outcome','reason','actorRef'
     ]) <> '{}'::jsonb
     OR p_event->>'schemaVersion' <> '1'
     OR p_event->>'surface' NOT IN ('search_api','mcp_api','token_api')
     OR p_event->>'action' NOT IN (
       'authentication','authorization','rate_limit',
       'token_create','token_list','token_revoke','request_validation'
     )
     OR p_event->>'outcome' NOT IN (
       'success','denied','throttled','unavailable','failure'
     )
     OR p_event->>'reason' NOT IN (
       'missing_or_invalid_credential','authentication_succeeded',
       'identity_mismatch','rate_limit_exceeded','rate_limiter_unavailable',
       'invalid_provider_url','token_created','token_listed','token_revoked',
       'token_not_found_or_not_owned','internal_error'
     )
     OR (p_event ? 'actorRef' AND
         (jsonb_typeof(p_event->'actorRef') <> 'string'
          OR (p_event->>'actorRef') !~ '^[a-f0-9]{64}$'))
  THEN
    RAISE EXCEPTION 'invalid security audit event';
  END IF;

  v_event_id := (p_event->>'eventId')::UUID;
  v_occurred_at := (p_event->>'occurredAt')::TIMESTAMPTZ;

  -- A row lock serializes writers across all serverless instances.
  SELECT last_hash INTO v_previous_hash
  FROM public.security_audit_chain_head
  WHERE singleton = TRUE
  FOR UPDATE;

  IF v_previous_hash IS NULL THEN
    RAISE EXCEPTION 'security audit chain head is missing';
  END IF;

  v_entry_hash := encode(
    public.digest(convert_to(v_previous_hash || ':' || p_event::TEXT, 'UTF8'), 'sha256'),
    'hex'
  );

  INSERT INTO public.security_audit_events(
    event_id, occurred_at, event, previous_hash, entry_hash
  ) VALUES (
    v_event_id, v_occurred_at, p_event, v_previous_hash, v_entry_hash
  ) RETURNING sequence_id INTO v_sequence_id;

  UPDATE public.security_audit_chain_head
  SET last_sequence_id = v_sequence_id,
      last_hash = v_entry_hash,
      updated_at = clock_timestamp()
  WHERE singleton = TRUE;

  RETURN jsonb_build_object(
    'sequenceId', v_sequence_id,
    'entryHash', v_entry_hash,
    'persisted', TRUE
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.verify_security_audit_chain()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_row RECORD;
  v_expected_previous TEXT := repeat('0', 64);
  v_expected_hash TEXT;
  v_count BIGINT := 0;
  v_head_sequence BIGINT;
  v_head_hash TEXT;
BEGIN
  FOR v_row IN
    SELECT sequence_id, event, previous_hash, entry_hash
    FROM public.security_audit_events
    ORDER BY sequence_id
  LOOP
    IF v_row.previous_hash <> v_expected_previous THEN
      RETURN jsonb_build_object(
        'valid', FALSE, 'checked', v_count,
        'failedSequence', v_row.sequence_id, 'reason', 'previous_hash_mismatch'
      );
    END IF;

    v_expected_hash := encode(
      public.digest(
        convert_to(v_expected_previous || ':' || v_row.event::TEXT, 'UTF8'),
        'sha256'
      ),
      'hex'
    );
    IF v_row.entry_hash <> v_expected_hash THEN
      RETURN jsonb_build_object(
        'valid', FALSE, 'checked', v_count,
        'failedSequence', v_row.sequence_id, 'reason', 'entry_hash_mismatch'
      );
    END IF;

    v_expected_previous := v_expected_hash;
    v_count := v_count + 1;
  END LOOP;

  SELECT last_sequence_id, last_hash
  INTO v_head_sequence, v_head_hash
  FROM public.security_audit_chain_head
  WHERE singleton = TRUE;

  IF v_head_sequence <> COALESCE(
    (SELECT MAX(sequence_id) FROM public.security_audit_events), 0
  ) OR v_head_hash <> v_expected_previous THEN
    RETURN jsonb_build_object(
      'valid', FALSE, 'checked', v_count, 'reason', 'chain_head_mismatch'
    );
  END IF;

  RETURN jsonb_build_object('valid', TRUE, 'checked', v_count);
END;
$$;

REVOKE ALL ON FUNCTION public.append_security_audit_event(JSONB)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.verify_security_audit_chain()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.append_security_audit_event(JSONB)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.verify_security_audit_chain()
  TO service_role;
