CREATE TABLE IF NOT EXISTS accounts (
 id TEXT PRIMARY KEY,
 username TEXT NOT NULL,
 username_normalized TEXT NOT NULL UNIQUE CHECK(length(username_normalized) BETWEEN 3 AND 32),
 password_hash TEXT NOT NULL,
 is_active INTEGER NOT NULL DEFAULT 1,
 settings TEXT NOT NULL DEFAULT '{}',
 room_key TEXT NOT NULL UNIQUE,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now')),
 updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now'))
);
CREATE TABLE IF NOT EXISTS account_sessions (
 id TEXT PRIMARY KEY,
 account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 token_hash BLOB NOT NULL UNIQUE CHECK(length(token_hash)=32),
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now')),
 expires_at TEXT NOT NULL,
 revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS account_sessions_account_id_idx ON account_sessions(account_id);
CREATE INDEX IF NOT EXISTS account_sessions_expires_at_idx ON account_sessions(expires_at);
CREATE TABLE IF NOT EXISTS game_rooms (
 id TEXT PRIMARY KEY,
 room_code TEXT NOT NULL UNIQUE CHECK(length(room_code) BETWEEN 6 AND 16),
 owner_account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now')),
 expires_at TEXT NOT NULL,
 closed_at TEXT
);
CREATE TABLE IF NOT EXISTS world_saves (
 id TEXT PRIMARY KEY,
 account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 display_name TEXT NOT NULL,
 webdav_path TEXT NOT NULL UNIQUE,
 size_bytes INTEGER NOT NULL CHECK(size_bytes>=0),
 sha256 TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'ready' CHECK(state IN ('pending','ready','deleting')),
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now')),
 deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS world_saves_account_id_created_at_idx ON world_saves(account_id,created_at DESC);
