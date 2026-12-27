// PostgreSQL adapter for the existing SmartRoute database interface.
// SQL statements are written by the backend; user values are bound separately.
export function bindQuery(sql, binds = {}) {
  const values = [];
  const indexes = new Map();
  // Protect SQL string literals, quoted identifiers, comments and PostgreSQL casts.
  // The application uses ordinary SQL statements (not dollar-quoted function bodies).
  const text = sql.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\r\n]*|\/\*[\s\S]*?\*\/|::|:([A-Za-z_][A-Za-z0-9_]*)/g,
    (token, name) => {
      if (!name) return token;
      if (!Object.hasOwn(binds, name) || binds[name] === undefined) {
        throw new Error('Missing SQL parameter: ' + name);
      }
      if (!indexes.has(name)) {
        values.push(binds[name]);
        indexes.set(name, values.length);
      }
      return '$' + indexes.get(name);
    });
  return { text, values };
}

// Keep uppercase column names and numeric values expected by the existing app.
function normalizeRows(result) {
  return result.rows.map(row => Object.fromEntries(result.fields.map(field => {
    const value = row[field.name];
    // PostgreSQL returns NUMERIC and COUNT(*) (int8) as strings by default.
    let normalized = value;
    if (value !== null && field.dataTypeID === 1700) normalized = Number(value);
    if (value !== null && field.dataTypeID === 20) {
      normalized = Number(value);
      if (!Number.isSafeInteger(normalized)) throw new Error('Database integer exceeds JavaScript safe range.');
    }
    return [field.name.toUpperCase(), normalized];
  })));
}

export function databaseFromPool(pool) {
  return {
    async run(work) {
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query('BEGIN');
        // Seed data and time-sensitive trip logic are based on Jordan local time.
        await client.query("SET LOCAL TIME ZONE 'Asia/Amman'");
        const execute = async (sql, binds = {}) => {
          const query = bindQuery(sql, binds);
          const result = await client.query(query);
          return { rows: normalizeRows(result), rowsAffected: result.rowCount ?? 0 };
        };
        const result = await work({
          rows: async (sql, binds) => (await execute(sql, binds)).rows,
          execute,
          insert: async (sql, binds, column) => {
            // Returning column names are internal constants, not user input.
            if (!/^[A-Z_][A-Z0-9_]*$/i.test(column)) throw new Error('Invalid return column.');
            const { rows } = await execute(sql + ' RETURNING ' + column, binds);
            if (rows.length !== 1) throw new Error('Expected one inserted record.');
            return rows[0][column.toUpperCase()];
          },
        });
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try { await client.query('ROLLBACK'); }
        catch { broken = true; }
        throw error;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };
}

export async function connectPostgres(env) {
  const { default: pg } = await import('pg');
  const url = new URL(env.DATABASE_URL);
  if (!['postgresql:', 'postgres:'].includes(url.protocol)) {
    throw new Error('DATABASE_URL must be a PostgreSQL connection URI.');
  }
  // Avoid connection-string options silently replacing TLS verification settings.
  for (const name of ['ssl', 'sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'uselibpqcompat']) {
    if (url.searchParams.has(name)) throw new Error('Remove SSL options from DATABASE_URL; db.js configures TLS.');
  }
  const ssl = { rejectUnauthorized: true };
  if (env.DB_SSL_CA?.trim()) ssl.ca = env.DB_SSL_CA.replace(/\\n/g, '\n');
  const poolOptions = {
    connectionString: url.toString(),
    ssl,
    max: 6,
    connectionTimeoutMillis: 15000,
    idleTimeoutMillis: 30000,
  };
  const pool = new pg.Pool(poolOptions);
  const usagePool = new pg.Pool({ ...poolOptions, max: 2 });
  pool.on('error', error => console.error('Idle PostgreSQL connection error:', error.code || error.message));
  usagePool.on('error', error => console.error('Idle routing-usage connection error:', error.code || error.message));
  const main = databaseFromPool(pool), usage = databaseFromPool(usagePool);
  return { ...main, runUsage: usage.run, close: async () => { await Promise.all([main.close(), usage.close()]); } };
}
