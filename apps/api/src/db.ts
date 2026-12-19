import { Pool, type PoolClient } from "pg";

let pool: Pool | undefined;

export function getPool(): Pool {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not configured. Copy .env.example and configure PostgreSQL.");
  }
  const sslEnabled = process.env.DATABASE_SSL === "true";
  const databaseCaCert = process.env.DATABASE_CA_CERT?.replace(/\\n/g, "\n");
  if (databaseCaCert && !sslEnabled) {
    throw new Error("DATABASE_CA_CERT requires DATABASE_SSL=true.");
  }
  pool ??= new Pool({
    connectionString: process.env.DATABASE_URL,
    max: Number(process.env.DB_POOL_MAX ?? 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    ssl: sslEnabled
      ? { rejectUnauthorized: true, ...(databaseCaCert ? { ca: databaseCaCert } : {}) }
      : undefined,
  });
  return pool;
}

export async function withTenantTransaction<T>(
  tenantId: string,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
}
