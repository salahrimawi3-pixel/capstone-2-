-- Run AFTER deploying the early-finish patch and safely ending active trips.
-- No rows are deleted. Old school records remain for completed trip history.
BEGIN;
SET LOCAL lock_timeout = '10s';
LOCK TABLE public.schools, public.buses, public.students, public.trips, public.bus_routes IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  htu_id BIGINT;
  previous_lat NUMERIC;
  previous_lng NUMERIC;
  location_changed BOOLEAN := FALSE;
BEGIN
  IF EXISTS (SELECT 1 FROM public.trips WHERE status = 'IN_PROGRESS') THEN
    RAISE EXCEPTION 'Finish all active trips safely before changing the default school to HTU.';
  END IF;

  SELECT school_id, latitude, longitude INTO htu_id, previous_lat, previous_lng
    FROM public.schools WHERE name = 'Al Hussein Technical University (HTU)';
  IF htu_id IS NULL THEN
    -- Use the next available ID even if imported seed data did not advance the identity sequence.
    SELECT COALESCE(MAX(school_id), 0) + 1 INTO htu_id FROM public.schools;
    INSERT INTO public.schools (school_id, name, address, latitude, longitude, start_time, end_time, is_active)
      OVERRIDING SYSTEM VALUE
      VALUES (htu_id, 'Al Hussein Technical University (HTU)', 'Amman, Jordan',
        31.972715218162026, 35.83158015093382, '07:30', '14:00', 0);
    -- The explicit ID must not leave the identity sequence behind after a fresh install.
    -- Never move an already-advanced sequence backwards.
    PERFORM setval(pg_get_serial_sequence('public.schools', 'school_id'),
      GREATEST(htu_id, COALESCE(pg_sequence_last_value(
        pg_get_serial_sequence('public.schools', 'school_id')::regclass), 0)), TRUE);
  ELSE
    -- Existing coordinates may be rounded by the NUMERIC(9,6) columns.
    location_changed := ABS(previous_lat - 31.972715218162026) > 0.000001
                     OR ABS(previous_lng - 35.83158015093382) > 0.000001;
  END IF;

  -- Retire obsolete unstarted route plans rather than navigating with a polyline
  -- calculated for another school. New runs optimize against HTU on demand.
  UPDATE public.bus_routes SET status = 'REPLACED'
    WHERE status = 'ACTIVE' AND trip_id IN (
      SELECT t.trip_id FROM public.trips t JOIN public.buses b ON b.bus_id = t.bus_id
      WHERE t.status = 'PLANNED' AND (t.school_id <> htu_id OR b.school_id <> htu_id OR location_changed)
    );
  UPDATE public.trips t SET status = 'CANCELLED'
    WHERE t.status = 'PLANNED' AND (
      t.school_id <> htu_id OR location_changed OR
      EXISTS (SELECT 1 FROM public.buses b WHERE b.bus_id = t.bus_id AND b.school_id <> htu_id)
    );

  UPDATE public.schools SET is_active = 0 WHERE school_id <> htu_id AND is_active <> 0;
  UPDATE public.schools SET address = 'Amman, Jordan',
    latitude = 31.972715218162026, longitude = 35.83158015093382,
    is_active = 1 WHERE school_id = htu_id;
  UPDATE public.buses SET school_id = htu_id WHERE school_id <> htu_id;
  UPDATE public.students SET school_id = htu_id WHERE school_id <> htu_id;
END;
$$;

-- At most one active school, including future administrative/database changes.
CREATE UNIQUE INDEX IF NOT EXISTS uq_single_active_school
  ON public.schools (is_active) WHERE is_active = 1;

COMMIT;

-- Verify the active school and all bus/student assignments.
SELECT s.school_id, s.name, s.latitude, s.longitude,
  (SELECT COUNT(*) FROM public.buses b WHERE b.school_id = s.school_id) AS assigned_buses,
  (SELECT COUNT(*) FROM public.buses) AS total_buses,
  (SELECT COUNT(*) FROM public.students st WHERE st.school_id = s.school_id) AS assigned_students,
  (SELECT COUNT(*) FROM public.students) AS total_students
FROM public.schools s WHERE s.is_active = 1;
