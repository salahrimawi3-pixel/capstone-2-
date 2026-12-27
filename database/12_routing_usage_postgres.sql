BEGIN;
ALTER TABLE public.trips ADD COLUMN IF NOT EXISTS routing_usage_key TEXT;
CREATE TABLE IF NOT EXISTS public.routing_usage (
  scope TEXT PRIMARY KEY,
  matrix_limit INTEGER NOT NULL CHECK (matrix_limit >= 0),
  matrix_elements INTEGER NOT NULL DEFAULT 0 CHECK (matrix_elements >= 0),
  route_pro INTEGER NOT NULL DEFAULT 0 CHECK (route_pro >= 0),
  route_enterprise INTEGER NOT NULL DEFAULT 0 CHECK (route_enterprise >= 0)
);
-- Contains usage counters, not GPS/student data. Backend accesses using its
-- trusted database role; prevent direct browser/anon access.
ALTER TABLE public.routing_usage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.routing_usage FROM anon, authenticated;
-- Preserve existing algorithm values, add the honest fixed-order label.
ALTER TABLE public.bus_routes DROP CONSTRAINT IF EXISTS bus_routes_algorithm_check;
ALTER TABLE public.bus_routes ADD CONSTRAINT bus_routes_algorithm_check
  CHECK (algorithm IN ('NEAREST_NEIGHBOR','TWO_OPT','GA','OR_TOOLS','GOOGLE_OPTIMIZE','EXACT_SEARCH','FIXED_ORDER'));
COMMIT;
