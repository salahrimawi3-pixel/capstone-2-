# SmartRoute PostgreSQL setup

The application uses PostgreSQL (Supabase in the deployed environment) through
Node.js and the `pg` driver. All numbered SQL scripts now use PostgreSQL.
The original Oracle bootstrap and seed have been converted.

## Fresh test or demonstration database

Use a new, empty Supabase project or isolated PostgreSQL database. Never run the
bootstrap or demo seed on a database containing live SmartRoute records.

1. Run `01_tables.sql` in the SQL editor as the trusted database owner.
2. **Optional, test only:** run `02_data.sql` for the synthetic demonstration
   records and predefined test accounts. Skip this file for a clean deployment.
3. Run `03_api_fields.sql` through `14_single_htu_school_postgres.sql` in
   numerical order, one file at a time. Migration 14 sets HTU as the single
   active default school. It refuses to proceed if an active trip exists.
4. For a clean deployment without demo data, provision a real administrator via a
   secure onboarding process (a bcrypt password hash and unique email are
   required); the scripts do not create a production administrator.
5. Configure the backend database connection privately. Do not expose
   the database URL, session secret, Google API keys or demo passwords in a
   public repository.

For a standalone PostgreSQL instance (rather than Supabase), create the two
non-login roles used by the existing Supabase permission migrations first,
only if they do not already exist:

```sql
CREATE ROLE anon NOLOGIN;
CREATE ROLE authenticated NOLOGIN;
```

The scripts assume the backend uses the trusted database owner or another
appropriately authorized server role. Row-level security is enabled and
direct browser-role access revoked. Do not use the `anon` or
`authenticated` roles for the backend connection.

## Existing deployments

This patch fixes the reproducible database setup in source control.
It does not require executing any migration again on an already working
deployment. No backend or frontend code changes are included.

The optional seed is illustrative test data, not performance evidence.
It retains synthetic trip histories, has no in-progress trip and assigns
each demo driver to no more than one active bus. Explicit seed IDs are followed
by identity sequence synchronization. Legacy GPS, incident and matrix-cache
tables remain for schema compatibility; the live fleet uses latest-position
records, and the current backend does not persist Google matrix responses in
the legacy cache.
