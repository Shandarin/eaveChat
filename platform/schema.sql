CREATE TABLE IF NOT EXISTS jobs (
 id TEXT PRIMARY KEY, access_hash TEXT NOT NULL, owner_hash TEXT NOT NULL, account TEXT NOT NULL,
 name TEXT NOT NULL UNIQUE, phase TEXT NOT NULL, envelope TEXT, expires INTEGER NOT NULL,
 endpoint TEXT, url TEXT, message TEXT NOT NULL DEFAULT '', attempt INTEGER NOT NULL DEFAULT 0,
 started_create INTEGER NOT NULL DEFAULT 0, uploaded INTEGER NOT NULL DEFAULT 0,
 provider TEXT NOT NULL DEFAULT 'runpod', model TEXT, runpod_settings TEXT
);
