BEGIN;
-- Only the latest accepted GPS fix is stored per active trip. No GPS trail.
CREATE TABLE IF NOT EXISTS public.fleet_live_positions (
  trip_id BIGINT PRIMARY KEY REFERENCES public.trips(trip_id) ON DELETE CASCADE,
  latitude NUMERIC(9,6) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude NUMERIC(9,6) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  accuracy_m NUMERIC(7,2) NOT NULL CHECK (accuracy_m BETWEEN 0 AND 100),
  fix_ms BIGINT NOT NULL,
  received_ms BIGINT NOT NULL
);
-- The browser accesses this table only through the authenticated Node API.
ALTER TABLE public.fleet_live_positions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.fleet_live_positions FROM anon, authenticated;
COMMIT;
