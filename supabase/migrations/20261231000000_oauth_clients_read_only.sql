-- ============================================================================
-- Migration: limit OAuth clients (AI agents) to reading the collection
--
-- An access token issued by the OAuth server carries the full rights of the
-- user, and dynamic registration lets any app request one. Nothing would stop
-- an agent from skipping the MCP server and calling the write RPCs directly.
-- These tokens have a client_id claim; the app's own sessions do not.
--
-- To give agents access to a new RPC, add its path to the list below.
-- ============================================================================

-- 1. API: runs before every PostgREST request -------------------------------

CREATE OR REPLACE FUNCTION public.restrict_oauth_clients()
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
BEGIN
    IF (NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'client_id') IS NOT NULL
        AND COALESCE(current_setting('request.path', true), '') NOT IN ('/rpc/get_user_data_v4')
    THEN
        RAISE insufficient_privilege USING MESSAGE = 'not_allowed_for_oauth_clients';
    END IF;
END;
$$;

GRANT EXECUTE ON FUNCTION public.restrict_oauth_clients() TO anon, authenticated, service_role;

ALTER ROLE authenticator SET pgrst.db_pre_request = 'public.restrict_oauth_clients';
NOTIFY pgrst, 'reload config';

-- 2. Storage: does not go through PostgREST ---------------------------------

DROP POLICY IF EXISTS "no_oauth_clients" ON storage.objects;
CREATE POLICY "no_oauth_clients" ON storage.objects
    AS RESTRICTIVE FOR ALL TO authenticated
    USING ((auth.jwt() ->> 'client_id') IS NULL)
    WITH CHECK ((auth.jwt() ->> 'client_id') IS NULL);
