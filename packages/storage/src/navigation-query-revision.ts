import type Database from 'better-sqlite3';

const key = 'navigation-query-revision-v2';
const advance = `INSERT INTO metadata(key,json) VALUES ('${key}','1')
  ON CONFLICT(key) DO UPDATE SET json=CAST(CAST(json AS INTEGER)+1 AS TEXT);`;
const kinds = "'task','user-root','subagent-child','navigation-conversation','navigation-project'";
const conversationTitle = "coalesce(json_extract(organization_json,'$.title'),task_title)";

export function conversationsTitled(db: Database.Database, title: string) {
  return db
    .prepare<[string], { task_id: string }>(
      `SELECT task_id FROM desktop_conversations WHERE ${conversationTitle}=? ORDER BY task_id LIMIT 2`,
    )
    .all(title);
}

/** Revision follows authoritative writes, including direct imports, in their original transaction. */
export function installNavigationQueryRevision(db: Database.Database): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS desktop_conversation_title ON desktop_conversations(${conversationTitle},task_id);
    INSERT OR IGNORE INTO metadata(key,json) VALUES ('${key}','0');
    CREATE TRIGGER IF NOT EXISTS navigation_query_v2_insert AFTER INSERT ON records
      WHEN NEW.kind IN (${kinds}) BEGIN ${advance} END;
    CREATE TRIGGER IF NOT EXISTS navigation_query_v2_delete AFTER DELETE ON records
      WHEN OLD.kind IN (${kinds}) BEGIN ${advance} END;
    CREATE TRIGGER IF NOT EXISTS navigation_query_v2_update AFTER UPDATE ON records
      WHEN (NEW.kind IN (${kinds}) OR OLD.kind IN (${kinds})) AND (
        NEW.kind IS NOT OLD.kind OR NEW.id IS NOT OLD.id
        OR (NEW.kind!='task' AND NEW.json IS NOT OLD.json)
        OR (NEW.kind='task' AND (
          json_extract(NEW.json,'$.id') IS NOT json_extract(OLD.json,'$.id')
          OR json_extract(NEW.json,'$.title') IS NOT json_extract(OLD.json,'$.title')
          OR json_extract(NEW.json,'$.createdAt') IS NOT json_extract(OLD.json,'$.createdAt')))
      ) BEGIN ${advance} END;
  `);
}
