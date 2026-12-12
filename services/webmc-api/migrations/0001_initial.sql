CREATE TABLE accounts (
 id UUID PRIMARY KEY,
 username TEXT NOT NULL,
 username_normalized TEXT NOT NULL UNIQUE,
 password_hash TEXT NOT NULL,
 is_active BOOLEAN NOT NULL DEFAULT TRUE,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 CONSTRAINT accounts_username_length CHECK (char_length(username_normalized) BETWEEN 3 AND 32),
 CONSTRAINT accounts_username_lowercase CHECK (username_normalized = lower(username_normalized))
);
CREATE TABLE account_sessions (
 id UUID PRIMARY KEY,
 account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 token_hash BYTEA NOT NULL UNIQUE,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 expires_at TIMESTAMPTZ NOT NULL,
 revoked_at TIMESTAMPTZ,
 CONSTRAINT account_sessions_token_hash_size CHECK (octet_length(token_hash) = 32)
);
CREATE INDEX account_sessions_account_id_idx ON account_sessions(account_id);
CREATE INDEX account_sessions_expires_at_idx ON account_sessions(expires_at);
CREATE TABLE game_rooms (
 id UUID PRIMARY KEY,
 room_code TEXT NOT NULL UNIQUE,
 owner_account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 expires_at TIMESTAMPTZ NOT NULL,
 closed_at TIMESTAMPTZ,
 CONSTRAINT game_rooms_code_length CHECK (char_length(room_code) BETWEEN 6 AND 16)
);
CREATE INDEX game_rooms_expires_at_idx ON game_rooms(expires_at);
CREATE TABLE world_saves (
 id UUID PRIMARY KEY,
 account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 display_name TEXT NOT NULL,
 webdav_path TEXT NOT NULL UNIQUE,
 size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
 sha256 CHAR(64) NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 deleted_at TIMESTAMPTZ
);
CREATE INDEX world_saves_account_id_created_at_idx ON world_saves(account_id, created_at DESC);
