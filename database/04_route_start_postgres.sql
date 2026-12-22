-- Run once in the Supabase SQL editor before deploying the GPS update.
-- Existing trips remain valid. Their next regeneration records a fresh origin.
BEGIN;
ALTER TABLE public.bus_routes
  ADD COLUMN IF NOT EXISTS start_latitude NUMERIC(9,6),
  ADD COLUMN IF NOT EXISTS start_longitude NUMERIC(9,6),
  ADD COLUMN IF NOT EXISTS start_source TEXT;
COMMIT;
