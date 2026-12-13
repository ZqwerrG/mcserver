ALTER TABLE accounts ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1));
CREATE TABLE server_config (
 id INTEGER PRIMARY KEY CHECK (id = 1),
 setup_complete INTEGER NOT NULL DEFAULT 0 CHECK (setup_complete IN (0, 1)),
 setup_token_hash TEXT,
 site_name TEXT NOT NULL DEFAULT 'WebMC',
 registration_enabled INTEGER NOT NULL DEFAULT 0 CHECK (registration_enabled IN (0, 1)),
 updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f','now'))
);
INSERT INTO server_config(id) VALUES (1);
