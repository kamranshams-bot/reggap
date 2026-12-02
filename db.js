// Database access. Uses Turso (hosted SQLite) when TURSO_DATABASE_URL is set,
// and a local SQLite file otherwise. Both use the same libSQL client API.
import fs from 'node:fs';
import { createClient } from '@libsql/client';

const url = process.env.TURSO_DATABASE_URL || 'file:data/app.db';
const authToken = process.env.TURSO_AUTH_TOKEN || undefined;

if (url.startsWith('file:')) {
  fs.mkdirSync('data', { recursive: true });
}

export const db = createClient({ url, authToken });

export async function initDb() {
  await db.batch(
    [
      `CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS circulars (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ref TEXT NOT NULL UNIQUE,
        regulator TEXT NOT NULL,
        title TEXT NOT NULL,
        received TEXT NOT NULL,
        deadline TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        assessed INTEGER NOT NULL DEFAULT 0,
        signed_by TEXT NOT NULL DEFAULT '',
        signed_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        circular_id INTEGER NOT NULL REFERENCES circulars(id) ON DELETE CASCADE,
        action TEXT NOT NULL,
        owner TEXT NOT NULL,
        owner_email TEXT NOT NULL DEFAULT '',
        due TEXT NOT NULL DEFAULT '',
        done INTEGER NOT NULL DEFAULT 0,
        last_reminded TEXT NOT NULL DEFAULT ''
      )`,
      `CREATE TABLE IF NOT EXISTS circular_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        circular_id INTEGER NOT NULL REFERENCES circulars(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        data BLOB NOT NULL,
        extracted_text TEXT NOT NULL DEFAULT '',
        uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS policies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        owner TEXT NOT NULL DEFAULT '',
        version TEXT NOT NULL DEFAULT '',
        approved TEXT NOT NULL DEFAULT '',
        review_due TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS policy_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        policy_id INTEGER NOT NULL REFERENCES policies(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        data BLOB NOT NULL,
        extracted_text TEXT NOT NULL DEFAULT '',
        uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS gap_analyses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL DEFAULT '',
        circular_id INTEGER,
        policy_id INTEGER,
        result TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
      `CREATE TABLE IF NOT EXISTS news_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        country TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL UNIQUE,
        published TEXT NOT NULL DEFAULT '',
        fetched_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS news_status (
        source TEXT PRIMARY KEY,
        checked_at TEXT NOT NULL,
        ok INTEGER NOT NULL DEFAULT 0,
        error TEXT NOT NULL DEFAULT '',
        items INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_email TEXT NOT NULL,
        text TEXT NOT NULL,
        at TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
    ],
    'write'
  );
}
