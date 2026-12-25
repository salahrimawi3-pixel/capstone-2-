BEGIN;
-- Existing TRIPS already supports MORNING and AFTERNOON and unique bus/date/type.
ALTER TABLE public.schools
  ADD COLUMN IF NOT EXISTS is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  ADD COLUMN IF NOT EXISTS end_time VARCHAR(5) DEFAULT '14:00';
COMMIT;
