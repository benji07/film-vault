-- ============================================================================
-- Migration: let AI agents change the collection, when the user allows it
--
-- Agents never get upsert_user_data_*: it replaces everything, so it can erase
-- everything. They get save_agent_changes, which can only add or modify items,
-- and only for the agents the user gave write access to.
-- ============================================================================

-- 1. Write permission, per user and agent -----------------------------------

CREATE TABLE IF NOT EXISTS public.agent_write_access (
    auth_uid UUID NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
    client_id TEXT NOT NULL,
    granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (auth_uid, client_id)
);

-- No policy: only reachable through the functions below.
ALTER TABLE public.agent_write_access ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_write_access FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.set_agent_write_access(p_client_id TEXT, p_allowed BOOLEAN)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'not_authenticated';
    END IF;
    -- An agent must never grant itself access.
    IF (auth.jwt() ->> 'client_id') IS NOT NULL THEN
        RAISE insufficient_privilege USING MESSAGE = 'not_allowed_for_oauth_clients';
    END IF;

    IF p_allowed THEN
        INSERT INTO agent_write_access (auth_uid, client_id)
        VALUES (auth.uid(), p_client_id)
        ON CONFLICT DO NOTHING;
    ELSE
        DELETE FROM agent_write_access a WHERE a.auth_uid = auth.uid() AND a.client_id = p_client_id;
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_agents_with_write_access()
RETURNS SETOF TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT a.client_id FROM agent_write_access a WHERE a.auth_uid = auth.uid();
$$;

-- 2. Add or modify items, never remove --------------------------------------

-- p_changes: { films?, cameras?, lenses?, backs? }, each an array of complete
-- items. An item with a known id replaces the stored one, others are added.
-- status: 'ok' | 'read_only' | 'conflict' (re-read and retry)
--         | 'version_mismatch' (the collection uses another schema version)
CREATE OR REPLACE FUNCTION public.save_agent_changes(
    p_changes JSONB,
    p_version INTEGER,
    p_profile_id UUID,
    p_base_revision BIGINT
)
RETURNS TABLE(status TEXT, revision BIGINT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_client_id TEXT := auth.jwt() ->> 'client_id';
    v_profile_id UUID;
    v_revision BIGINT;
    v_version INTEGER;
    v_data JSONB;
    v_kind TEXT;
    v_new JSONB;
    v_old JSONB;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'not_authenticated';
    END IF;

    IF v_client_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM agent_write_access a WHERE a.auth_uid = auth.uid() AND a.client_id = v_client_id
    ) THEN
        RETURN QUERY SELECT 'read_only'::text, NULL::bigint;
        RETURN;
    END IF;

    SELECT up.id, up.revision, up.schema_version
    INTO v_profile_id, v_revision, v_version
    FROM user_profiles up
    WHERE up.auth_uid = auth.uid()
    FOR UPDATE;

    IF v_profile_id IS NULL THEN
        RAISE EXCEPTION 'no_profile_linked';
    END IF;

    IF v_version IS DISTINCT FROM p_version THEN
        RETURN QUERY SELECT 'version_mismatch'::text, v_revision;
        RETURN;
    END IF;

    IF v_profile_id IS DISTINCT FROM p_profile_id OR v_revision IS DISTINCT FROM p_base_revision THEN
        RETURN QUERY SELECT 'conflict'::text, v_revision;
        RETURN;
    END IF;

    SELECT g.data INTO v_data FROM get_user_data_v3() g;

    FOREACH v_kind IN ARRAY ARRAY['films', 'cameras', 'lenses', 'backs']
    LOOP
        CONTINUE WHEN p_changes -> v_kind IS NULL;

        IF EXISTS (
            SELECT 1 FROM jsonb_array_elements(p_changes -> v_kind) c
            GROUP BY c ->> 'id'
            HAVING count(*) > 1 OR COALESCE(c ->> 'id', '') = ''
        ) THEN
            RAISE EXCEPTION 'invalid_ids';
        END IF;

        FOR v_new, v_old IN
            SELECT c, o
            FROM jsonb_array_elements(p_changes -> v_kind) c
            JOIN jsonb_array_elements(v_data -> v_kind) o ON o ->> 'id' = c ->> 'id'
        LOOP
            IF v_kind = 'films' THEN
                -- Past history entries stay as they are.
                IF EXISTS (
                    SELECT 1
                    FROM jsonb_array_elements(v_old -> 'history') WITH ORDINALITY h(entry, n)
                    WHERE h.entry IS DISTINCT FROM (v_new -> 'history' -> (h.n - 1)::integer)
                ) THEN
                    RAISE EXCEPTION 'history_is_append_only';
                END IF;
                -- Shot notes can be edited, but neither they nor their photo removed.
                IF EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_old -> 'shotNotes') o
                    WHERE NOT EXISTS (
                        SELECT 1 FROM jsonb_array_elements(v_new -> 'shotNotes') n
                        WHERE n ->> 'id' = o ->> 'id' AND (n ->> 'photo') IS NOT DISTINCT FROM (o ->> 'photo')
                    )
                ) THEN
                    RAISE EXCEPTION 'shot_notes_cannot_be_removed';
                END IF;
            ELSIF (v_new ->> 'photo') IS DISTINCT FROM (v_old ->> 'photo') THEN
                RAISE EXCEPTION 'photo_cannot_be_changed';
            END IF;
        END LOOP;

        v_data := jsonb_set(v_data, ARRAY[v_kind], COALESCE((
            SELECT jsonb_agg(item ORDER BY source, n)
            FROM (
                SELECT 0 AS source, o.n, COALESCE(c.item, o.item) AS item
                FROM jsonb_array_elements(v_data -> v_kind) WITH ORDINALITY o(item, n)
                LEFT JOIN jsonb_array_elements(p_changes -> v_kind) c(item) ON c.item ->> 'id' = o.item ->> 'id'
                UNION ALL
                SELECT 1, c.n, c.item
                FROM jsonb_array_elements(p_changes -> v_kind) WITH ORDINALITY c(item, n)
                WHERE NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements(v_data -> v_kind) o(item) WHERE o.item ->> 'id' = c.item ->> 'id'
                )
            ) merged
        ), '[]'::jsonb));
    END LOOP;

    PERFORM upsert_user_data_v3(v_data, v_version, clock_timestamp());

    RETURN QUERY
    SELECT 'ok'::text, up.revision FROM user_profiles up WHERE up.id = v_profile_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.set_agent_write_access(text, boolean) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.get_agents_with_write_access() FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.save_agent_changes(jsonb, integer, uuid, bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_agent_write_access(text, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_agents_with_write_access() TO authenticated;
GRANT EXECUTE ON FUNCTION public.save_agent_changes(jsonb, integer, uuid, bigint) TO authenticated;

-- 3. Open the new RPC to agents ----------------------------------------------

CREATE OR REPLACE FUNCTION public.restrict_oauth_clients()
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
BEGIN
    IF (NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'client_id') IS NOT NULL
        AND COALESCE(current_setting('request.path', true), '')
            NOT IN ('/rpc/get_user_data_v4', '/rpc/save_agent_changes')
    THEN
        RAISE insufficient_privilege USING MESSAGE = 'not_allowed_for_oauth_clients';
    END IF;
END;
$$;

NOTIFY pgrst, 'reload schema';
