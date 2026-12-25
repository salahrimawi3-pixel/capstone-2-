BEGIN;
-- Count reserved wrong-turn requests (even failures) independently of traffic optimization.
ALTER TABLE public.trips
  ADD COLUMN IF NOT EXISTS navigation_reroute_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS navigation_last_reroute_ms BIGINT NOT NULL DEFAULT 0;
COMMIT;
