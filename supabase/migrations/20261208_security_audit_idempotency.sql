-- Make audit append retries idempotent by event_id.
-- Apply after 20261207_security_audit_ledger.sql.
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

  -- Serialize all writers before checking the idempotency key.
  SELECT last_hash INTO v_previous_hash
  FROM public.security_audit_chain_head
  WHERE singleton = TRUE
  FOR UPDATE;

  IF v_previous_hash IS NULL THEN
    RAISE EXCEPTION 'security audit chain head is missing';
  END IF;

  -- A retry after a lost HTTP response returns the original ledger position.
  SELECT sequence_id, entry_hash
  INTO v_sequence_id, v_entry_hash
  FROM public.security_audit_events
  WHERE event_id = v_event_id;

  IF FOUND THEN
    IF (SELECT event FROM public.security_audit_events
        WHERE event_id = v_event_id) <> p_event THEN
      RAISE EXCEPTION 'audit event id reused with different content';
    END IF;
    RETURN jsonb_build_object(
      'sequenceId', v_sequence_id,
      'entryHash', v_entry_hash,
      'persisted', TRUE,
      'duplicate', TRUE
    );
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
    'persisted', TRUE,
    'duplicate', FALSE
  );
END;
$$;
