import type Database from 'better-sqlite3';

const advanceNavigation = `INSERT INTO metadata(key,json) VALUES ('desktop-navigation-revision','1')
  ON CONFLICT(key) DO UPDATE SET json = CAST(CAST(json AS INTEGER) + 1 AS TEXT);`;
const advanceConfiguration = `INSERT INTO metadata(key,json) VALUES ('desktop-configuration-revision','1')
  ON CONFLICT(key) DO UPDATE SET json = CAST(CAST(json AS INTEGER) + 1 AS TEXT);`;
const kinds = "'task','user-root','subagent-child','navigation-conversation'";

function candidates(predicate: string): string {
  return `SELECT t.id AS task_id,
    COALESCE(json_extract(n.json,'$.archived'),0) AS archived,
    COALESCE(json_extract(n.json,'$.pinned'),0) AS pinned,
    COALESCE(json_extract(n.json,'$.updatedAt'),json_extract(t.json,'$.createdAt'),'') AS sort_at,
    json_extract(t.json,'$.title') AS task_title, n.json AS organization_json
    FROM records t JOIN records r ON r.kind='user-root' AND r.id=t.id
      AND json_extract(r.json,'$.taskId')=t.id
    LEFT JOIN records n ON n.kind='navigation-conversation' AND n.id=t.id
      AND json_extract(n.json,'$.taskId')=t.id
    WHERE t.kind='task' AND json_extract(t.json,'$.id')=t.id AND ${predicate}
      AND NOT EXISTS(SELECT 1 FROM records c WHERE c.kind='subagent-child' AND c.id=t.id)`;
}

function refresh(id: string): string {
  return `DELETE FROM desktop_conversations WHERE task_id=${id}
      AND NOT EXISTS(${candidates(`t.id=${id}`)});
    INSERT INTO desktop_conversations ${candidates(`t.id=${id}`)}
    ON CONFLICT(task_id) DO UPDATE SET archived=excluded.archived, pinned=excluded.pinned,
      sort_at=excluded.sort_at, task_title=excluded.task_title, organization_json=excluded.organization_json
    WHERE archived IS NOT excluded.archived OR pinned IS NOT excluded.pinned
      OR sort_at IS NOT excluded.sort_at OR task_title IS NOT excluded.task_title
      OR organization_json IS NOT excluded.organization_json;`;
}

function installTriggers(db: Database.Database): void {
  db.exec(`
    CREATE TRIGGER desktop_navigation_insert AFTER INSERT ON records
    WHEN NEW.kind IN (${kinds}) BEGIN ${refresh('NEW.id')} END;
    CREATE TRIGGER desktop_navigation_delete AFTER DELETE ON records
    WHEN OLD.kind IN (${kinds}) BEGIN ${refresh('OLD.id')} END;
    CREATE TRIGGER desktop_navigation_update AFTER UPDATE ON records
    WHEN (NEW.kind IN (${kinds}) OR OLD.kind IN (${kinds})) AND (
      NEW.kind IS NOT OLD.kind OR NEW.id IS NOT OLD.id
      OR (NEW.kind IN ('user-root','subagent-child','navigation-conversation') AND NEW.json IS NOT OLD.json)
      OR (NEW.kind='task' AND (
        json_extract(NEW.json,'$.id') IS NOT json_extract(OLD.json,'$.id')
        OR json_extract(NEW.json,'$.title') IS NOT json_extract(OLD.json,'$.title')
        OR json_extract(NEW.json,'$.createdAt') IS NOT json_extract(OLD.json,'$.createdAt')))
    ) BEGIN ${refresh('OLD.id')} ${refresh('NEW.id')} END;

    CREATE TRIGGER desktop_conversation_insert AFTER INSERT ON desktop_conversations BEGIN
      UPDATE desktop_conversation_totals SET total=total+1 WHERE archived=NEW.archived;
      ${advanceNavigation} END;
    CREATE TRIGGER desktop_conversation_delete AFTER DELETE ON desktop_conversations BEGIN
      UPDATE desktop_conversation_totals SET total=total-1 WHERE archived=OLD.archived;
      ${advanceNavigation} END;
    CREATE TRIGGER desktop_conversation_update AFTER UPDATE ON desktop_conversations BEGIN
      UPDATE desktop_conversation_totals SET total=total-1 WHERE archived=OLD.archived;
      UPDATE desktop_conversation_totals SET total=total+1 WHERE archived=NEW.archived;
      ${advanceNavigation} END;

    CREATE TRIGGER desktop_configuration_insert AFTER INSERT ON records
    WHEN NEW.kind IN ('navigation-project','run-preset','run-preset-version','navigation-preferences')
    BEGIN ${advanceConfiguration} END;
    CREATE TRIGGER desktop_configuration_delete AFTER DELETE ON records
    WHEN OLD.kind IN ('navigation-project','run-preset','run-preset-version','navigation-preferences')
    BEGIN ${advanceConfiguration} END;
    CREATE TRIGGER desktop_configuration_update AFTER UPDATE ON records
    WHEN (NEW.kind IN ('navigation-project','run-preset','run-preset-version','navigation-preferences')
      OR OLD.kind IN ('navigation-project','run-preset','run-preset-version','navigation-preferences'))
      AND (NEW.json IS NOT OLD.json OR NEW.id IS NOT OLD.id OR NEW.kind IS NOT OLD.kind)
    BEGIN ${advanceConfiguration} END;
  `);
}

/** Derived rows only. Called inside Store's opening transaction, before any reader is exposed. */
export function installDesktopReadModel(db: Database.Database): void {
  const marker = db
    .prepare("SELECT json FROM metadata WHERE key='desktop-read-model-version'")
    .get() as { json: string } | undefined;
  if (marker?.json === '2') return;
  if (marker && marker.json !== '1') throw new Error('UNSUPPORTED_DESKTOP_READ_MODEL');
  db.exec(`
    DROP TRIGGER IF EXISTS desktop_navigation_insert;
    DROP TRIGGER IF EXISTS desktop_navigation_update;
    DROP TRIGGER IF EXISTS desktop_navigation_delete;
    DROP TRIGGER IF EXISTS desktop_conversation_insert;
    DROP TRIGGER IF EXISTS desktop_conversation_update;
    DROP TRIGGER IF EXISTS desktop_conversation_delete;
    DROP TRIGGER IF EXISTS desktop_configuration_insert;
    DROP TRIGGER IF EXISTS desktop_configuration_update;
    DROP TRIGGER IF EXISTS desktop_configuration_delete;
    CREATE TABLE IF NOT EXISTS desktop_conversations (
      task_id TEXT PRIMARY KEY, archived ANY NOT NULL, pinned ANY NOT NULL,
      sort_at TEXT NOT NULL, task_title TEXT, organization_json TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS desktop_conversation_page
      ON desktop_conversations(archived, pinned DESC, sort_at DESC, task_id ASC);
    CREATE TABLE IF NOT EXISTS desktop_conversation_totals (
      archived INTEGER PRIMARY KEY, total INTEGER NOT NULL CHECK(total>=0)
    ) STRICT;
    DELETE FROM desktop_conversations;
    INSERT INTO desktop_conversations ${candidates('1')};
    DELETE FROM desktop_conversation_totals;
    INSERT INTO desktop_conversation_totals VALUES
      (0,(SELECT COUNT(*) FROM desktop_conversations WHERE archived=0)),
      (1,(SELECT COUNT(*) FROM desktop_conversations WHERE archived=1));
    CREATE INDEX IF NOT EXISTS records_desktop_projects ON records(id)
      WHERE kind='navigation-project' AND COALESCE(json_extract(json,'$.deletedAt'),'')='';
    CREATE INDEX IF NOT EXISTS records_desktop_presets ON records(id)
      WHERE kind='run-preset' AND COALESCE(json_extract(json,'$.deletedAt'),'')='';
    ${advanceNavigation}
    UPDATE metadata SET json=CAST(CAST(json AS INTEGER)+1 AS TEXT)
      WHERE key='navigation-query-revision-v2';
  `);
  installTriggers(db);
  db.prepare(
    `INSERT INTO metadata(key,json) VALUES('desktop-read-model-version','2')
    ON CONFLICT(key) DO UPDATE SET json=excluded.json`,
  ).run();
}
