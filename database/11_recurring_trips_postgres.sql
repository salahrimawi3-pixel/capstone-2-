BEGIN;
CREATE TABLE IF NOT EXISTS public.bus_weekly_schedules (
  bus_id BIGINT PRIMARY KEY REFERENCES public.buses(bus_id),
  days VARCHAR(7) NOT NULL CHECK (days ~ '^[01]{7}$' AND days <> '0000000'),
  morning_time VARCHAR(5) CHECK (morning_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  afternoon_time VARCHAR(5) CHECK (afternoon_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0,1)),
  paused_until DATE,
  CHECK (morning_time IS NOT NULL OR afternoon_time IS NOT NULL),
  CHECK (morning_time IS NULL OR afternoon_time IS NULL OR morning_time < afternoon_time)
);
ALTER TABLE public.trips
  ADD COLUMN IF NOT EXISTS auto_scheduled INTEGER NOT NULL DEFAULT 0 CHECK (auto_scheduled IN (0,1)),
  ADD COLUMN IF NOT EXISTS scheduled_time VARCHAR(5);
COMMIT;
