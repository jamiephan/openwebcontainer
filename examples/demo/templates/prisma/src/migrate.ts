// Applies the SQL files in prisma/migrations with node:sqlite, the way `prisma migrate deploy`
// would. In OpenWebContainer the Prisma CLI can't run migrations: its schema engine is a native
// binary. To add a migration, change schema.prisma and run `npx prisma migrate dev` on a machine
// with a native Prisma CLI, then copy the new prisma/migrations/<name>/ folder here.
// Applied migrations are recorded in Prisma's own `_prisma_migrations` table, so the real CLI
// accepts this database later.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function migrate(file: string, dir = 'prisma/migrations') {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
    "id" TEXT PRIMARY KEY NOT NULL,
    "checksum" TEXT NOT NULL,
    "finished_at" DATETIME,
    "migration_name" TEXT NOT NULL,
    "logs" TEXT,
    "rolled_back_at" DATETIME,
    "started_at" DATETIME NOT NULL DEFAULT current_timestamp,
    "applied_steps_count" INTEGER UNSIGNED NOT NULL DEFAULT 0
  )`);
  const applied = new Set(db.prepare('SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL').all().map((r) => r.migration_name));
  const pending = readdirSync(dir).filter((name) => existsSync(`${dir}/${name}/migration.sql`) && !applied.has(name)).sort();
  for (const name of pending) {
    const sql = readFileSync(`${dir}/${name}/migration.sql`, 'utf8');
    const startedAt = Date.now();
    db.exec('BEGIN');
    try {
      db.exec(sql);
      db.prepare('INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name, started_at, applied_steps_count) VALUES (?, ?, ?, ?, ?, 1)')
        .run(randomUUID(), createHash('sha256').update(sql).digest('hex'), Date.now(), name, startedAt);
      db.exec('COMMIT');
      console.log(`Applied migration ${name}`);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  db.close();
}
