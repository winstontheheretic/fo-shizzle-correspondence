PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS invites (
  code_hash TEXT PRIMARY KEY,
  created_by TEXT REFERENCES members(id) ON DELETE SET NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS letters (
  id TEXT PRIMARY KEY,
  sender_id TEXT NOT NULL REFERENCES members(id),
  doc_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  signature TEXT NOT NULL,
  reply_to_id TEXT REFERENCES letters(id),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS copies (
  id TEXT PRIMARY KEY,
  letter_id TEXT NOT NULL REFERENCES letters(id) ON DELETE CASCADE,
  owner_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  box TEXT NOT NULL CHECK(box IN ('inbox','sent')),
  delivery_at TEXT NOT NULL,
  delivered_at TEXT,
  burned_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(letter_id, owner_id, box)
);
CREATE INDEX IF NOT EXISTS idx_copies_owner_box ON copies(owner_id, box, delivered_at, burned_at);
CREATE INDEX IF NOT EXISTS idx_copies_due ON copies(delivery_at, delivered_at);
CREATE INDEX IF NOT EXISTS idx_letters_sender ON letters(sender_id, created_at);
