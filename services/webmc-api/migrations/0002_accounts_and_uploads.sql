ALTER TABLE accounts ADD COLUMN settings JSONB NOT NULL DEFAULT '{}';
ALTER TABLE accounts ADD COLUMN room_key TEXT NOT NULL DEFAULT md5(random()::text || clock_timestamp()::text);
ALTER TABLE accounts ADD CONSTRAINT accounts_room_key_unique UNIQUE (room_key);
ALTER TABLE world_saves ADD COLUMN state TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('pending', 'ready', 'deleting'));
CREATE INDEX world_saves_pending_idx ON world_saves(created_at) WHERE state = 'pending';
