-- ============================================================================
-- Migration: conflict-safe sync
-- - Adds user_profiles.revision, bumped by a trigger on every data write, so a
--   client can detect that the cloud changed since it last read it.
-- - Adds get_user_data_v4 / upsert_user_data_v4 (optimistic concurrency).
-- - Persists fields the normalized schema silently dropped: films.tags,
--   cameras.has_interchangeable_lens, cameras.has_manual_controls.
-- - v3 RPCs keep working for installed PWAs that have not updated yet.
--
-- Any future server-side writer (MCP, widget...) must update
-- user_profiles.updated_at in the same transaction, BEFORE touching the data
-- tables: this takes the row lock and bumps the revision.
-- ============================================================================

-- 1. Missing columns --------------------------------------------------------

ALTER TABLE public.films ADD COLUMN IF NOT EXISTS tags TEXT[];
ALTER TABLE public.cameras
    ADD COLUMN IF NOT EXISTS has_interchangeable_lens BOOLEAN,
    ADD COLUMN IF NOT EXISTS has_manual_controls BOOLEAN;

-- Recover the dropped values from user_data, which holds the raw JSON of the
-- last push.
UPDATE public.films f
SET tags = ARRAY(SELECT jsonb_array_elements_text(src.film->'tags'))
FROM (
    SELECT up.id AS user_id, film
    FROM public.user_data ud
    JOIN public.user_profiles up ON up.recovery_code = ud.recovery_code
    CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(ud.data->'films') = 'array' THEN ud.data->'films' ELSE '[]'::jsonb END
    ) AS film
    WHERE jsonb_typeof(film->'tags') = 'array'
) src
WHERE f.user_id = src.user_id AND f.id = src.film->>'id';

UPDATE public.cameras c
SET has_interchangeable_lens = (src.cam->>'hasInterchangeableLens')::boolean,
    has_manual_controls = (src.cam->>'hasManualControls')::boolean
FROM (
    SELECT up.id AS user_id, cam
    FROM public.user_data ud
    JOIN public.user_profiles up ON up.recovery_code = ud.recovery_code
    CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(ud.data->'cameras') = 'array' THEN ud.data->'cameras' ELSE '[]'::jsonb END
    ) AS cam
) src
WHERE c.user_id = src.user_id AND c.id = src.cam->>'id';

-- 2. Revision counter -------------------------------------------------------

ALTER TABLE public.user_profiles ADD COLUMN IF NOT EXISTS revision BIGINT NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION public.bump_profile_revision()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
    NEW.revision := OLD.revision + 1;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_user_profiles_revision ON public.user_profiles;
CREATE TRIGGER trg_user_profiles_revision
    BEFORE UPDATE OF updated_at ON public.user_profiles
    FOR EACH ROW EXECUTE FUNCTION public.bump_profile_revision();

-- 3. v3 RPCs, now persisting the missing columns ----------------------------

CREATE OR REPLACE FUNCTION public.upsert_user_data_v3(
    p_data JSONB,
    p_version INTEGER,
    p_updated_at TIMESTAMPTZ
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_user_id UUID;
    v_recovery_code TEXT;
    v_cam JSONB;
    v_lens JSONB;
    v_back JSONB;
    v_film JSONB;
    v_hist JSONB;
    v_note JSONB;
    v_photo TEXT;
    v_sort INTEGER;
    v_hist_id BIGINT;
    v_photo_sort INTEGER;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'not_authenticated';
    END IF;

    SELECT id, recovery_code INTO v_user_id, v_recovery_code
    FROM user_profiles
    WHERE auth_uid = auth.uid()
    LIMIT 1;

    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'no_profile_linked';
    END IF;

    UPDATE user_profiles
    SET schema_version = p_version, updated_at = p_updated_at
    WHERE id = v_user_id;

    -- ---- CAMERAS ----
    DELETE FROM cameras WHERE user_id = v_user_id;
    FOR v_cam IN SELECT * FROM jsonb_array_elements(COALESCE(p_data->'cameras', '[]'::jsonb))
    LOOP
        INSERT INTO cameras (id, user_id, brand, model, nickname, serial, format, mount,
            has_interchangeable_back, photo_path, shutter_speed_min, shutter_speed_max,
            shutter_speed_stops, aperture_stops, sold_at,
            has_interchangeable_lens, has_manual_controls)
        VALUES (
            v_cam->>'id', v_user_id,
            COALESCE(v_cam->>'brand', ''),
            COALESCE(v_cam->>'model', ''),
            COALESCE(v_cam->>'nickname', ''),
            COALESCE(v_cam->>'serial', ''),
            COALESCE(v_cam->>'format', '35mm'),
            v_cam->>'mount',
            COALESCE((v_cam->>'hasInterchangeableBack')::boolean, false),
            v_cam->>'photo',
            v_cam->>'shutterSpeedMin',
            v_cam->>'shutterSpeedMax',
            v_cam->>'shutterSpeedStops',
            v_cam->>'apertureStops',
            (v_cam->>'soldAt')::timestamptz,
            (v_cam->>'hasInterchangeableLens')::boolean,
            (v_cam->>'hasManualControls')::boolean
        );
    END LOOP;

    -- ---- LENSES ----
    DELETE FROM lenses WHERE user_id = v_user_id;
    FOR v_lens IN SELECT * FROM jsonb_array_elements(COALESCE(p_data->'lenses', '[]'::jsonb))
    LOOP
        INSERT INTO lenses (id, user_id, brand, model, nickname, serial, photo_path, mount,
            is_zoom, focal_length_min, focal_length_max, max_aperture_at_min, max_aperture_at_max,
            aperture_min, aperture_max, aperture_stops,
            shutter_speed_min, shutter_speed_max, shutter_speed_stops, sold_at)
        VALUES (
            v_lens->>'id', v_user_id,
            COALESCE(v_lens->>'brand', ''),
            COALESCE(v_lens->>'model', ''),
            v_lens->>'nickname',
            v_lens->>'serial',
            v_lens->>'photo',
            v_lens->>'mount',
            COALESCE((v_lens->>'isZoom')::boolean, false),
            (v_lens->>'focalLengthMin')::numeric,
            (v_lens->>'focalLengthMax')::numeric,
            v_lens->>'maxApertureAtMin',
            v_lens->>'maxApertureAtMax',
            v_lens->>'apertureMin',
            v_lens->>'apertureMax',
            v_lens->>'apertureStops',
            v_lens->>'shutterSpeedMin',
            v_lens->>'shutterSpeedMax',
            v_lens->>'shutterSpeedStops',
            (v_lens->>'soldAt')::timestamptz
        );
    END LOOP;

    -- ---- BACKS ----
    DELETE FROM backs WHERE user_id = v_user_id;
    FOR v_back IN SELECT * FROM jsonb_array_elements(COALESCE(p_data->'backs', '[]'::jsonb))
    LOOP
        INSERT INTO backs (id, user_id, name, nickname, ref, serial, photo_path, format,
            compatible_camera_ids, sold_at)
        VALUES (
            v_back->>'id', v_user_id,
            COALESCE(v_back->>'name', ''),
            v_back->>'nickname',
            v_back->>'ref',
            v_back->>'serial',
            v_back->>'photo',
            COALESCE(v_back->>'format', '35mm'),
            COALESCE(
                ARRAY(SELECT jsonb_array_elements_text(v_back->'compatibleCameraIds')),
                '{}'::text[]
            ),
            (v_back->>'soldAt')::timestamptz
        );
    END LOOP;

    -- ---- FILMS + HISTORY + SHOT NOTES ----
    DELETE FROM shot_notes WHERE user_id = v_user_id;
    DELETE FROM film_history WHERE user_id = v_user_id;
    DELETE FROM films WHERE user_id = v_user_id;

    FOR v_film IN SELECT * FROM jsonb_array_elements(COALESCE(p_data->'films', '[]'::jsonb))
    LOOP
        INSERT INTO films (id, user_id, brand, model, custom_name, iso, type, format,
            state, exp_date, comment, price, dev_cost, scan_cost, dev_scan_package,
            added_date, quantity, shoot_iso, camera_id, back_id, lens, lens_id,
            start_date, end_date, poses_shot, poses_total,
            lab, lab_ref, dev_date, scan_ref, storage_location, tags)
        VALUES (
            v_film->>'id', v_user_id,
            v_film->>'brand', v_film->>'model', v_film->>'customName',
            (v_film->>'iso')::integer,
            v_film->>'type', v_film->>'format',
            COALESCE(v_film->>'state', 'stock'),
            v_film->>'expDate', v_film->>'comment',
            (v_film->>'price')::numeric,
            (v_film->>'devCost')::numeric,
            (v_film->>'scanCost')::numeric,
            COALESCE((v_film->>'devScanPackage')::boolean, false),
            COALESCE(v_film->>'addedDate', ''),
            (v_film->>'quantity')::integer,
            (v_film->>'shootIso')::integer,
            v_film->>'cameraId', v_film->>'backId',
            v_film->>'lens', v_film->>'lensId',
            v_film->>'startDate', v_film->>'endDate',
            (v_film->>'posesShot')::integer, (v_film->>'posesTotal')::integer,
            v_film->>'lab', v_film->>'labRef', v_film->>'devDate',
            v_film->>'scanRef', v_film->>'storageLocation',
            CASE WHEN jsonb_typeof(v_film->'tags') = 'array'
                THEN ARRAY(SELECT jsonb_array_elements_text(v_film->'tags'))
            END
        );

        v_sort := 0;
        FOR v_hist IN SELECT * FROM jsonb_array_elements(COALESCE(v_film->'history', '[]'::jsonb))
        LOOP
            INSERT INTO film_history (user_id, film_id, date, action, action_code, params, sort_order)
            VALUES (
                v_user_id,
                v_film->>'id',
                COALESCE(v_hist->>'date', ''),
                COALESCE(v_hist->>'action', ''),
                v_hist->>'actionCode',
                v_hist->'params',
                v_sort
            )
            RETURNING id INTO v_hist_id;

            v_photo_sort := 0;
            IF v_hist->'photos' IS NOT NULL AND jsonb_typeof(v_hist->'photos') = 'array' THEN
                FOR v_photo IN SELECT jsonb_array_elements_text(v_hist->'photos')
                LOOP
                    INSERT INTO film_history_photos (history_id, photo_path, sort_order)
                    VALUES (v_hist_id, v_photo, v_photo_sort);
                    v_photo_sort := v_photo_sort + 1;
                END LOOP;
            END IF;

            v_sort := v_sort + 1;
        END LOOP;

        FOR v_note IN SELECT * FROM jsonb_array_elements(COALESCE(v_film->'shotNotes', '[]'::jsonb))
        LOOP
            INSERT INTO shot_notes (id, user_id, film_id, frame_number, aperture, shutter_speed,
                lens, lens_id, location, latitude, longitude, notes, date, photo_path)
            VALUES (
                v_note->>'id', v_user_id, v_film->>'id',
                (v_note->>'frameNumber')::integer,
                v_note->>'aperture', v_note->>'shutterSpeed',
                v_note->>'lens', v_note->>'lensId',
                v_note->>'location',
                (v_note->>'latitude')::double precision,
                (v_note->>'longitude')::double precision,
                v_note->>'notes', v_note->>'date',
                v_note->>'photo'
            );
        END LOOP;
    END LOOP;

    INSERT INTO user_data (recovery_code, data, version, updated_at)
    VALUES (v_recovery_code, p_data, p_version, p_updated_at)
    ON CONFLICT (recovery_code)
    DO UPDATE SET data = EXCLUDED.data, version = EXCLUDED.version, updated_at = EXCLUDED.updated_at;

    BEGIN
        PERFORM enrich_catalogs_from_user_data(v_user_id);
    EXCEPTION WHEN undefined_function THEN
        NULL;
    END;
END;
$$;

GRANT EXECUTE ON FUNCTION public.upsert_user_data_v3(jsonb, integer, timestamptz) TO authenticated;

CREATE OR REPLACE FUNCTION public.get_user_data_v3()
RETURNS TABLE(data JSONB, version INTEGER, updated_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_user_id UUID;
    v_version INTEGER;
    v_updated TIMESTAMPTZ;
    v_cameras JSONB;
    v_lenses JSONB;
    v_backs JSONB;
    v_films JSONB;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'not_authenticated';
    END IF;

    SELECT up.id, up.schema_version, up.updated_at
    INTO v_user_id, v_version, v_updated
    FROM user_profiles up
    WHERE up.auth_uid = auth.uid()
    LIMIT 1;

    IF v_user_id IS NULL THEN
        RETURN;
    END IF;

    -- Cameras
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', c.id,
            'brand', c.brand,
            'model', c.model,
            'nickname', c.nickname,
            'serial', c.serial,
            'format', c.format,
            'mount', c.mount,
            'hasInterchangeableBack', c.has_interchangeable_back,
            'photo', c.photo_path,
            'shutterSpeedMin', c.shutter_speed_min,
            'shutterSpeedMax', c.shutter_speed_max,
            'shutterSpeedStops', c.shutter_speed_stops,
            'apertureStops', c.aperture_stops,
            'soldAt', c.sold_at,
            'hasInterchangeableLens', c.has_interchangeable_lens,
            'hasManualControls', c.has_manual_controls
        )
        ORDER BY c.created_at, c.id
    ), '[]'::jsonb)
    INTO v_cameras
    FROM cameras c WHERE c.user_id = v_user_id;

    -- Lenses
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', l.id,
            'brand', l.brand,
            'model', l.model,
            'nickname', l.nickname,
            'serial', l.serial,
            'photo', l.photo_path,
            'mount', l.mount,
            'isZoom', l.is_zoom,
            'focalLengthMin', l.focal_length_min,
            'focalLengthMax', l.focal_length_max,
            'maxApertureAtMin', l.max_aperture_at_min,
            'maxApertureAtMax', l.max_aperture_at_max,
            'apertureMin', l.aperture_min,
            'apertureMax', l.aperture_max,
            'apertureStops', l.aperture_stops,
            'shutterSpeedMin', l.shutter_speed_min,
            'shutterSpeedMax', l.shutter_speed_max,
            'shutterSpeedStops', l.shutter_speed_stops,
            'soldAt', l.sold_at
        )
        ORDER BY l.created_at, l.id
    ), '[]'::jsonb)
    INTO v_lenses
    FROM lenses l WHERE l.user_id = v_user_id;

    -- Backs
    SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
            'id', b.id,
            'name', b.name,
            'nickname', b.nickname,
            'ref', b.ref,
            'serial', b.serial,
            'photo', b.photo_path,
            'format', b.format,
            'compatibleCameraIds', to_jsonb(b.compatible_camera_ids),
            'soldAt', b.sold_at
        )
        ORDER BY b.created_at, b.id
    ), '[]'::jsonb)
    INTO v_backs
    FROM backs b WHERE b.user_id = v_user_id;

    -- Films with nested history and shotNotes
    SELECT COALESCE(jsonb_agg(film_obj ORDER BY created_at, id), '[]'::jsonb)
    INTO v_films
    FROM (
        SELECT f.created_at, f.id, jsonb_build_object(
            'id', f.id,
            'brand', f.brand,
            'model', f.model,
            'customName', f.custom_name,
            'iso', f.iso,
            'type', f.type,
            'format', f.format,
            'state', f.state,
            'expDate', f.exp_date,
            'comment', f.comment,
            'price', f.price,
            'devCost', f.dev_cost,
            'scanCost', f.scan_cost,
            'devScanPackage', f.dev_scan_package,
            'addedDate', f.added_date,
            'quantity', f.quantity,
            'shootIso', f.shoot_iso,
            'cameraId', f.camera_id,
            'backId', f.back_id,
            'lens', f.lens,
            'lensId', f.lens_id,
            'startDate', f.start_date,
            'endDate', f.end_date,
            'posesShot', f.poses_shot,
            'posesTotal', f.poses_total,
            'lab', f.lab,
            'labRef', f.lab_ref,
            'devDate', f.dev_date,
            'scanRef', f.scan_ref,
            'storageLocation', f.storage_location,
            'tags', to_jsonb(f.tags),
            'history', COALESCE((
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'date', fh.date,
                        'action', fh.action,
                        'actionCode', fh.action_code,
                        'params', fh.params,
                        'photos', COALESCE((
                            SELECT jsonb_agg(fhp.photo_path ORDER BY fhp.sort_order)
                            FROM film_history_photos fhp
                            WHERE fhp.history_id = fh.id
                        ), '[]'::jsonb)
                    )
                    ORDER BY fh.sort_order
                )
                FROM film_history fh
                WHERE fh.user_id = v_user_id AND fh.film_id = f.id
            ), '[]'::jsonb),
            'shotNotes', COALESCE((
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'id', sn.id,
                        'frameNumber', sn.frame_number,
                        'aperture', sn.aperture,
                        'shutterSpeed', sn.shutter_speed,
                        'lens', sn.lens,
                        'lensId', sn.lens_id,
                        'location', sn.location,
                        'latitude', sn.latitude,
                        'longitude', sn.longitude,
                        'notes', sn.notes,
                        'date', sn.date,
                        'photo', sn.photo_path
                    )
                )
                FROM shot_notes sn
                WHERE sn.user_id = v_user_id AND sn.film_id = f.id
            ), '[]'::jsonb)
        ) AS film_obj
        FROM films f
        WHERE f.user_id = v_user_id
    ) sub;

    RETURN QUERY SELECT
        jsonb_build_object(
            'films', v_films,
            'cameras', v_cameras,
            'backs', v_backs,
            'lenses', v_lenses,
            'version', v_version
        ) AS data,
        v_version AS version,
        v_updated AS updated_at;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_user_data_v3() TO authenticated;

-- 4. v4 RPCs ----------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_user_data_v4()
RETURNS TABLE(data JSONB, version INTEGER, updated_at TIMESTAMPTZ, revision BIGINT, profile_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_profile_id UUID;
    v_revision BIGINT;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'not_authenticated';
    END IF;

    -- Writers update this row first, so the share lock guarantees that the
    -- data read below matches the revision.
    SELECT up.id, up.revision INTO v_profile_id, v_revision
    FROM user_profiles up
    WHERE up.auth_uid = auth.uid()
    FOR SHARE;

    IF v_profile_id IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    SELECT g.data, g.version, g.updated_at, v_revision, v_profile_id
    FROM get_user_data_v3() g;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_user_data_v4() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_user_data_v4() TO authenticated;

-- Writes only if the cloud is still at the revision the client last read.
-- status: 'ok' | 'conflict' (re-read and merge) | 'outdated' (the cloud holds
-- a newer schema than this client knows).
CREATE OR REPLACE FUNCTION public.upsert_user_data_v4(
    p_data JSONB,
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
    v_profile_id UUID;
    v_revision BIGINT;
    v_version INTEGER;
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'not_authenticated';
    END IF;

    SELECT up.id, up.revision, up.schema_version
    INTO v_profile_id, v_revision, v_version
    FROM user_profiles up
    WHERE up.auth_uid = auth.uid()
    FOR UPDATE;

    IF v_profile_id IS NULL THEN
        RAISE EXCEPTION 'no_profile_linked';
    END IF;

    IF v_version > p_version THEN
        RETURN QUERY SELECT 'outdated'::text, v_revision;
        RETURN;
    END IF;

    IF v_profile_id IS DISTINCT FROM p_profile_id OR v_revision IS DISTINCT FROM p_base_revision THEN
        RETURN QUERY SELECT 'conflict'::text, v_revision;
        RETURN;
    END IF;

    PERFORM upsert_user_data_v3(p_data, p_version, clock_timestamp());

    RETURN QUERY
    SELECT 'ok'::text, up.revision FROM user_profiles up WHERE up.id = v_profile_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.upsert_user_data_v4(jsonb, integer, uuid, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.upsert_user_data_v4(jsonb, integer, uuid, bigint) TO authenticated;
