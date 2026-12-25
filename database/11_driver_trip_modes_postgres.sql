BEGIN;
-- Keep every completed run as a separate record. Only an open plan/run is
-- unique per bus, day and direction. Accept either a named UNIQUE constraint
-- or an independently created unique index in existing PostgreSQL installs.
DO $$
DECLARE
  item record;
BEGIN
  FOR item IN
    SELECT i.indexrelid::regclass AS index_name, c.conname
    FROM pg_index i
    LEFT JOIN pg_constraint c ON c.conindid = i.indexrelid AND c.contype = 'u'
    WHERE i.indrelid = 'public.trips'::regclass
      AND i.indisunique AND NOT i.indisprimary
      AND i.indpred IS NULL AND i.indexprs IS NULL
      AND i.indnkeyatts = 3 AND i.indnatts = 3
      AND (SELECT array_agg(a.attname::text ORDER BY a.attname)
           FROM unnest(i.indkey::smallint[]) AS k(attnum)
           JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum)
          = ARRAY['bus_id','trip_date','trip_type']::text[]
  LOOP
    IF item.conname IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.trips DROP CONSTRAINT %I', item.conname);
    ELSE
      EXECUTE format('DROP INDEX %s', item.index_name);
    END IF;
  END LOOP;
END;
$$;
CREATE UNIQUE INDEX IF NOT EXISTS uq_trips_open_bus_day_type
  ON public.trips (bus_id, trip_date, trip_type)
  WHERE status IN ('PLANNED','IN_PROGRESS');
COMMIT;
