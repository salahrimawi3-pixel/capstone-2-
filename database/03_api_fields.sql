-- PostgreSQL API fields. Safe to run once after the base schema.
BEGIN;
ALTER TABLE public.trip_stops
  ADD COLUMN IF NOT EXISTS eta_offset_seconds BIGINT CHECK (eta_offset_seconds >= 0);
ALTER TABLE public.bus_routes
  ADD COLUMN IF NOT EXISTS plan_key VARCHAR(36) UNIQUE,
  ADD COLUMN IF NOT EXISTS matrix_source VARCHAR(100);
COMMIT;
