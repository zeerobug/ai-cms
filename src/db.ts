import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.js";

export type DB = DatabaseSync;

/** Kept separate so migrateJobKinds can rebuild it (SQLite can't alter a CHECK constraint). */
const AI_JOBS_TABLE = `CREATE TABLE IF NOT EXISTS ai_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('article','theme','seo')),
  input TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed')),
  result TEXT,
  error TEXT,
  usage TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);`;

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS tenants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  tagline TEXT NOT NULL DEFAULT '',
  domain TEXT UNIQUE,
  settings TEXT NOT NULL DEFAULT '{}',
  active_theme_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  is_superadmin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS memberships (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner','editor','author')),
  PRIMARY KEY (user_id, tenant_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS themes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  spec TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('preset','manual','ai')),
  prompt TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS articles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  seo_description TEXT NOT NULL DEFAULT '',
  blocks TEXT NOT NULL DEFAULT '[]',
  tags TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','review','published')),
  source TEXT NOT NULL DEFAULT 'human' CHECK (source IN ('human','ai')),
  ai_prompt TEXT,
  theme_id INTEGER REFERENCES themes(id) ON DELETE SET NULL,
  author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  published_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tenant_id, slug)
);

${AI_JOBS_TABLE}

CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('owner','editor','author')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Images (uploads and AI-generated), served at /media/<tenant-slug>/<file>.
CREATE TABLE IF NOT EXISTS media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  file TEXT NOT NULL UNIQUE,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL,
  alt TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('upload','ai')),
  prompt TEXT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Static exports of a site pushed to a hosting provider (Netlify), newest first per tenant.
CREATE TABLE IF NOT EXISTS site_deploys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  target TEXT NOT NULL DEFAULT 'netlify',
  trigger TEXT NOT NULL CHECK (trigger IN ('auto','manual')),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed','skipped')),
  site_id TEXT NOT NULL DEFAULT '',
  deploy_id TEXT,
  url TEXT,
  files INTEGER NOT NULL DEFAULT 0,
  uploaded INTEGER NOT NULL DEFAULT 0,
  hash TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);

-- Articles shared to social networks (one row per attempt).
CREATE TABLE IF NOT EXISTS social_posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  network TEXT NOT NULL CHECK (network IN ('linkedin','x','facebook')),
  trigger TEXT NOT NULL CHECK (trigger IN ('auto','manual')),
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'posting' CHECK (status IN ('posting','posted','failed')),
  text TEXT NOT NULL DEFAULT '',
  post_id TEXT,
  url TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);

-- Publication calendars: a series of subjects the AI writes about on set dates.
-- Outgoing "article published" webhook: when each URL was first configured (older articles are never sent).
CREATE TABLE IF NOT EXISTS webhook_endpoints (
  url TEXT PRIMARY KEY,
  since TEXT NOT NULL DEFAULT (datetime('now'))
);
-- One row per article and webhook URL, created before the request so an article is never sent twice.
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'sending' CHECK (status IN ('sending','sent','failed')),
  http_status INTEGER,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  UNIQUE (tenant_id, article_id, url)
);

CREATE TABLE IF NOT EXISTS calendars (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  notify_email TEXT NOT NULL,
  cover_image INTEGER NOT NULL DEFAULT 0,
  -- "Series finished" email: when it was sent, and delivery attempts so far.
  notified_at TEXT,
  mail_attempts INTEGER NOT NULL DEFAULT 0,
  mail_retry_at TEXT,
  mail_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS calendar_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  calendar_id INTEGER NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  publish_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','writing','written','failed')),
  job_id INTEGER REFERENCES ai_jobs(id) ON DELETE SET NULL,
  article_id INTEGER REFERENCES articles(id) ON DELETE SET NULL,
  error TEXT,
  -- First time the article was seen live; then its "published" email.
  published_at TEXT,
  notified_at TEXT,
  mail_attempts INTEGER NOT NULL DEFAULT 0,
  mail_retry_at TEXT,
  mail_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Recurring prompts of a series: every every_days days one calendar entry is created from them.
CREATE TABLE IF NOT EXISTS calendar_recurrences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  calendar_id INTEGER NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  every_days INTEGER NOT NULL CHECK (every_days >= 1),
  next_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- What the AI has already written about, so recurring prompts don't repeat a subject.
-- Kept when the article is deleted: it was still posted.
CREATE TABLE IF NOT EXISTS ai_memory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  article_id INTEGER REFERENCES articles(id) ON DELETE SET NULL,
  subject TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ai_memory ON ai_memory(tenant_id, id);
CREATE INDEX IF NOT EXISTS idx_ai_memory_article ON ai_memory(article_id);
CREATE INDEX IF NOT EXISTS idx_calendar_recurrences ON calendar_recurrences(next_at);
CREATE INDEX IF NOT EXISTS idx_calendar_entries ON calendar_entries(tenant_id, calendar_id, publish_at);
CREATE INDEX IF NOT EXISTS idx_calendar_due ON calendar_entries(status, publish_at);
CREATE INDEX IF NOT EXISTS idx_social_tenant ON social_posts(tenant_id, id);
CREATE INDEX IF NOT EXISTS idx_social_article ON social_posts(tenant_id, article_id, network);
CREATE INDEX IF NOT EXISTS idx_deploys_tenant ON site_deploys(tenant_id, id);
CREATE INDEX IF NOT EXISTS idx_media_tenant ON media(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_articles_tenant_status ON articles(tenant_id, status, published_at);
CREATE INDEX IF NOT EXISTS idx_jobs_tenant ON ai_jobs(tenant_id, created_at);
`;

export function openDb(file = config.dbPath): DB {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(SCHEMA);
  addColumnIfMissing(db, "tenants", "ai_api_key", "TEXT");
  // Encrypted hosting-provider token (Netlify) for static publishing.
  addColumnIfMissing(db, "tenants", "publish_token", "TEXT");
  // Encrypted JSON of social network credentials (LinkedIn / X / Facebook tokens).
  addColumnIfMissing(db, "tenants", "social_creds", "TEXT");
  // Article cover image (https URL or /media/... path) and its alt text.
  addColumnIfMissing(db, "articles", "image_url", "TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, "articles", "image_alt", "TEXT NOT NULL DEFAULT ''");
  // Title tag for search results ('' = the article title).
  addColumnIfMissing(db, "articles", "seo_title", "TEXT NOT NULL DEFAULT ''");
  // Entries created by a recurring prompt: the AI must pick a subject it hasn't covered.
  addColumnIfMissing(db, "calendar_entries", "recurring", "INTEGER NOT NULL DEFAULT 0");
  migrateJobKinds(db);
  // Jobs that were running when the process died can never finish.
  db.prepare(
    "UPDATE ai_jobs SET status='failed', error='Interrupted by server restart', finished_at=datetime('now') WHERE status IN ('queued','running')",
  ).run();
  db.prepare(
    "UPDATE site_deploys SET status='failed', error='Interrupted by server restart', finished_at=datetime('now') WHERE status = 'running'",
  ).run();
  db.prepare(
    "UPDATE social_posts SET status='failed', error='Interrupted by server restart', finished_at=datetime('now') WHERE status = 'posting'",
  ).run();
  db.prepare(
    "UPDATE webhook_deliveries SET status='failed', error='Interrupted by server restart', finished_at=datetime('now') WHERE status = 'sending'",
  ).run();
  return db;
}

/** Databases created before SEO jobs existed only allow 'article' and 'theme' jobs: rebuild the table. */
function migrateJobKinds(db: DB) {
  const row = one<{ sql: string }>(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ai_jobs'");
  if (!row || row.sql.includes("'seo'")) return;
  db.exec(`BEGIN;
ALTER TABLE ai_jobs RENAME TO ai_jobs_old;
${AI_JOBS_TABLE}
INSERT INTO ai_jobs (id, tenant_id, user_id, kind, input, status, result, error, usage, created_at, finished_at)
  SELECT id, tenant_id, user_id, kind, input, status, result, error, usage, created_at, finished_at FROM ai_jobs_old;
DROP TABLE ai_jobs_old;
CREATE INDEX IF NOT EXISTS idx_jobs_tenant ON ai_jobs(tenant_id, created_at);
COMMIT;`);
}

/** Tiny forward-only migration for columns added after the first release. */
function addColumnIfMissing(db: DB, table: string, column: string, type: string) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

/** Small typed helpers on top of node:sqlite. */
export function one<T>(db: DB, sql: string, ...params: SqlParam[]): T | undefined {
  return db.prepare(sql).get(...params) as T | undefined;
}
export function all<T>(db: DB, sql: string, ...params: SqlParam[]): T[] {
  return db.prepare(sql).all(...params) as T[];
}
export function run(db: DB, sql: string, ...params: SqlParam[]) {
  return db.prepare(sql).run(...params);
}
export type SqlParam = string | number | bigint | null | Uint8Array;
