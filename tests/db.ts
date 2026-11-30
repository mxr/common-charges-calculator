import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { Db } from "../lib/server/login";

// Starting PGlite takes ~0.5s, so each test file starts one and empties it between tests.
export const migratedDb = async (): Promise<Db> => {
  const db = drizzle(new PGlite());
  await migrate(db, { migrationsFolder: "drizzle" });
  // Neon Auth creates this table, outside the migrations.
  await db.execute(sql`create schema neon_auth`);
  await db.execute(sql`create table neon_auth."user" (id uuid primary key, email text not null)`);
  return db as unknown as Db;
};

// Empties every table the app owns, found from the catalog so a new table can't be missed. Leaves drizzle's migration log alone.
export const emptyDb = (db: Db) =>
  db.execute(sql`
    do $$ begin
      execute (
        select 'truncate ' || string_agg(format('%I.%I', schemaname, tablename), ', ') || ' restart identity cascade'
        from pg_tables where schemaname in ('public', 'neon_auth')
      );
    end $$
  `);
