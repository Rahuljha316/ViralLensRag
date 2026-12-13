-- 0008: M6 replacement/deletion privacy and reconciliation (PLAN.md §7, §11).

-- ---------------------------------------------------------------------------------------------
-- 1. A user's QUESTION can be redacted too, when it quotes content of a deleted document (or
--    content a replacement removed). It keeps role 'user' and outcome NULL, and records why in
--    redaction_reason. For assistant messages the rule is unchanged: a reason is present exactly
--    when the outcome is 'redacted'.
-- ---------------------------------------------------------------------------------------------
ALTER TABLE public.messages DROP CONSTRAINT messages_check1;
ALTER TABLE public.messages ADD CONSTRAINT messages_redaction_reason_consistent
  CHECK (outcome IS NULL OR (outcome = 'redacted') = (redaction_reason IS NOT NULL));

-- ---------------------------------------------------------------------------------------------
-- 2. maint_unsearchable_chunk_versions: versions that still hold chunks although they are not
--    their document's current version. Activation and deletion never leave such rows; this is the
--    reconciliation backstop that proves it (and cleans up if a bug ever did). Returns ids only;
--    the caller deletes inside withUser, under RLS.
--
--    app_maint gets SELECT on exactly the columns the function reads, and read-only policies.
-- ---------------------------------------------------------------------------------------------
GRANT SELECT (document_id) ON public.document_versions TO app_maint;
GRANT SELECT (id, current_version_id) ON public.documents TO app_maint;
GRANT SELECT (user_id, version_id) ON public.chunks TO app_maint;

CREATE POLICY documents_maint_read ON public.documents
  FOR SELECT TO app_maint USING (true);
CREATE POLICY chunks_maint_read ON public.chunks
  FOR SELECT TO app_maint USING (true);

CREATE FUNCTION public.maint_unsearchable_chunk_versions(p_limit integer)
RETURNS TABLE (user_id uuid, version_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT v.user_id, v.id
  FROM public.document_versions v
  JOIN public.documents d ON d.id = v.document_id
  WHERE d.current_version_id IS DISTINCT FROM v.id
    AND EXISTS (
      SELECT 1 FROM public.chunks c WHERE c.user_id = v.user_id AND c.version_id = v.id
    )
  ORDER BY v.id
  LIMIT GREATEST(p_limit, 0)
$$;

REVOKE EXECUTE ON FUNCTION public.maint_unsearchable_chunk_versions(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.maint_unsearchable_chunk_versions(integer) TO app_runtime;

GRANT CREATE ON SCHEMA public TO app_maint;
ALTER FUNCTION public.maint_unsearchable_chunk_versions(integer) OWNER TO app_maint;
REVOKE CREATE ON SCHEMA public FROM app_maint;
