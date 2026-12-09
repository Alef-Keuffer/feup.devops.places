import { readdir, readFile } from 'node:fs/promises';
import type pg from 'pg';
import { withTransaction } from './pool.js';

// Resolves to the repo's migrations/ from both src/db/ and dist/db/.
const MIGRATIONS_DIR = new URL('../../migrations/', import.meta.url);
const LOCK_NAME = 'places_migrations';

/**
 * Applies, in name order, each `.sql` file in `migrations/` that `schema_migrations` does not list yet.
 * A session advisory lock serialises replicas that start at the same time (I5).
 */
export async function migrate(pool: pg.Pool, dir: URL = MIGRATIONS_DIR): Promise<void> {
  const lock = await pool.connect();
  try {
    await lock.query('SELECT pg_advisory_lock(hashtext($1))', [LOCK_NAME]);
    await lock.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())',
    );
    const { rows } = await lock.query<{ version: string }>('SELECT version FROM schema_migrations');
    const applied = new Set(rows.map((r) => r.version));
    const pending = (await readdir(dir)).filter((f) => f.endsWith('.sql') && !applied.has(f)).sort();
    for (const file of pending) {
      const sql = await readFile(new URL(file, dir), 'utf8');
      await withTransaction(pool, async (client) => {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
      });
    }
  } finally {
    // Closing the session frees the advisory lock, even if the session failed mid-migration.
    lock.release(true);
  }
}
