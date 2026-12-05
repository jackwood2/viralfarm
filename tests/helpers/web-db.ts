// Database checks the web tests share.
import type pg from 'pg';

/** Every text-like column of every table our migrations made (public and the private schemas) that holds `needle`. */
export async function columnsHolding(db: pg.Pool, needle: string): Promise<string[]> {
  const { rows } = await db.query(
    `select c.table_schema, c.table_name, c.column_name
       from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
      where t.table_type = 'BASE TABLE' and c.table_schema not in ('pg_catalog', 'information_schema', 'auth')
        and c.data_type in ('text', 'character varying', 'jsonb', 'json', 'ARRAY')`,
  );
  const found: string[] = [];
  for (const r of rows) {
    const q = `select 1 from "${r.table_schema}"."${r.table_name}" where "${r.column_name}"::text like $1 limit 1`;
    const hit = await db.query(q, [`%${needle}%`]);
    if (hit.rows.length) found.push(`${r.table_schema}.${r.table_name}.${r.column_name}`);
  }
  return found;
}
