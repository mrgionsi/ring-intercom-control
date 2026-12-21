import pg from 'pg';

/**
 * Postgres used by the tests, from TEST_DATABASE_URL. When unset, Postgres
 * tests are skipped. Point it at a throwaway database: each test file creates
 * and drops its own schema in it.
 */
export const pgBaseUrl = process.env.TEST_DATABASE_URL || undefined;

export const hasPg = Boolean(pgBaseUrl);

/** Connection string whose search_path is `schema`, so unqualified tables live there. */
export function urlForSchema(schema: string): string {
  if (!pgBaseUrl) throw new Error('TEST_DATABASE_URL is not set');
  const url = new URL(pgBaseUrl);
  url.searchParams.set('options', `-c search_path=${schema}`);
  return url.toString();
}

/** Run SQL on the base database (outside any test schema). */
export async function adminQuery(sql: string, params: unknown[] = []): Promise<pg.QueryResult> {
  const client = new pg.Client({ connectionString: pgBaseUrl });
  await client.connect();
  try {
    return await client.query(sql, params);
  } finally {
    await client.end();
  }
}

/**
 * Create an empty schema for one test file (dropping any leftover from an
 * earlier run) and return a connection string that uses it.
 */
export async function freshSchema(name: string): Promise<string> {
  const schema = `test_${name}_${process.pid}`;
  await adminQuery(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await adminQuery(`CREATE SCHEMA ${schema}`);
  return urlForSchema(schema);
}

export async function dropSchema(url: string): Promise<void> {
  const schema = new URL(url).searchParams.get('options')?.split('=')[1];
  if (schema) await adminQuery(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
}

/** Run SQL inside the schema of `url`. */
export async function schemaQuery(
  url: string,
  sql: string,
  params: unknown[] = []
): Promise<pg.QueryResult> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await client.query(sql, params);
  } finally {
    await client.end();
  }
}
