CREATE TABLE IF NOT EXISTS accounts (
 id CHAR(36) PRIMARY KEY,
 username VARCHAR(32) NOT NULL,
 username_normalized VARCHAR(32) NOT NULL UNIQUE,
 password_hash TEXT NOT NULL,
 is_active BOOLEAN NOT NULL DEFAULT TRUE,
 settings JSON NOT NULL,
 room_key CHAR(32) NOT NULL UNIQUE,
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS account_sessions (
 id CHAR(36) PRIMARY KEY,
 account_id CHAR(36) NOT NULL,
 token_hash BINARY(32) NOT NULL UNIQUE,
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 expires_at DATETIME(3) NOT NULL,
 revoked_at DATETIME(3),
 INDEX account_sessions_account_id_idx(account_id),
 INDEX account_sessions_expires_at_idx(expires_at),
 FOREIGN KEY(account_id) REFERENCES accounts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS game_rooms (
 id CHAR(36) PRIMARY KEY,
 room_code VARCHAR(16) NOT NULL UNIQUE,
 owner_account_id CHAR(36) NOT NULL,
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 expires_at DATETIME(3) NOT NULL,
 closed_at DATETIME(3),
 FOREIGN KEY(owner_account_id) REFERENCES accounts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
CREATE TABLE IF NOT EXISTS world_saves (
 id CHAR(36) PRIMARY KEY,
 account_id CHAR(36) NOT NULL,
 display_name VARCHAR(64) NOT NULL,
 webdav_path VARCHAR(128) NOT NULL UNIQUE,
 size_bytes BIGINT NOT NULL CHECK(size_bytes>=0),
 sha256 CHAR(64) NOT NULL,
 state VARCHAR(16) NOT NULL DEFAULT 'ready' CHECK(state IN ('pending','ready','deleting')),
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 deleted_at DATETIME(3),
 INDEX world_saves_account_id_created_at_idx(account_id,created_at),
 FOREIGN KEY(account_id) REFERENCES accounts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
