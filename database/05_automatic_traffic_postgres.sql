BEGIN;

-- Persist only request counters/timestamps, not Google traffic readings.
ALTER TABLE public.trips
  ADD COLUMN IF NOT EXISTS traffic_check_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS traffic_last_check_ms BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS traffic_reroute_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS traffic_last_reroute_ms BIGINT NOT NULL DEFAULT 0;

-- Preserve the existing algorithm values and add the exact solver label.
ALTER TABLE public.bus_routes ADD COLUMN IF NOT EXISTS algorithm VARCHAR(20) DEFAULT 'TWO_OPT';
DO $$
DECLARE name TEXT;
BEGIN
  FOR name IN
    SELECT c.conname FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attname = 'algorithm'
    WHERE c.conrelid = 'public.bus_routes'::regclass AND c.contype = 'c'
      AND c.conkey = ARRAY[a.attnum]
  LOOP
    EXECUTE format('ALTER TABLE public.bus_routes DROP CONSTRAINT %I', name);
  END LOOP;
END $$;
ALTER TABLE public.bus_routes ADD CONSTRAINT bus_routes_algorithm_check
  CHECK (algorithm IN ('NEAREST_NEIGHBOR', 'TWO_OPT', 'GA', 'OR_TOOLS', 'GOOGLE_OPTIMIZE', 'EXACT_SEARCH'));

COMMIT;
