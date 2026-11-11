PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  channel       TEXT NOT NULL,
  chat_id       TEXT NOT NULL,
  external_id   TEXT,                      -- message id on the channel
  direction     TEXT NOT NULL CHECK (direction IN ('in','out')),
  sender_id     TEXT NOT NULL,             -- 'factory' for outbound
  sender_name   TEXT NOT NULL,
  text          TEXT NOT NULL,
  reply_to_external_id TEXT,
  allowed       INTEGER NOT NULL DEFAULT 1, -- 0 if sender not in allowlist
  created_at    INTEGER NOT NULL,          -- unix ms
  processed_at  INTEGER                    -- set when intake has handled it
);
CREATE INDEX IF NOT EXISTS idx_events_unprocessed ON events(direction, processed_at);

CREATE TABLE IF NOT EXISTS decisions (
  id          TEXT PRIMARY KEY,            -- 'D1', 'D2', ...
  question    TEXT NOT NULL,
  options     TEXT NOT NULL,               -- JSON string[]
  chosen      TEXT NOT NULL,               -- current choice (the default until answered)
  status      TEXT NOT NULL CHECK (status IN ('assumed','confirmed','contested')),
  source      TEXT NOT NULL CHECK (source IN ('intake','coder','conflict')),
  decided_by  TEXT,                        -- sender_name of last confirm/correct
  announced_external_id TEXT,              -- channel message id of the question, for reply matching
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS decision_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  decision_id TEXT NOT NULL REFERENCES decisions(id),
  event_id    INTEGER REFERENCES events(id),
  action      TEXT NOT NULL CHECK (action IN ('raised','confirmed','corrected','concern','contested')),
  value       TEXT,                        -- the choice, or the concern text
  actor       TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS backlog (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  text        TEXT NOT NULL,
  source_event_id INTEGER REFERENCES events(id),
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','planned','done','dropped')),
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS scenarios (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT NOT NULL,
  steps       TEXT NOT NULL,               -- JSON string[]; concrete user actions
  expected    TEXT NOT NULL,               -- one observable result
  source_event_id INTEGER REFERENCES events(id),
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS builds (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  spec_commit TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('queued','running','passed','failed','stale')),
  round       INTEGER NOT NULL DEFAULT 0,
  score       REAL,
  report      TEXT,                        -- JSON ValidatorReport of the last round
  preview_url TEXT,
  created_at  INTEGER NOT NULL,
  started_at  INTEGER,
  finished_at INTEGER
);
