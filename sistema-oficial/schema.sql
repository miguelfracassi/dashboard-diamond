-- Diamond Sistema: tabelas para o Neon (Postgres)
-- Rode tudo de uma vez no SQL Editor do Neon. Pode rodar de novo sem problemas.

CREATE TABLE IF NOT EXISTS api_keys (
  id           SERIAL PRIMARY KEY,
  name         TEXT NOT NULL,
  prefix       TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  revoked      BOOLEAN NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS bot_config (
  id         INT PRIMARY KEY,
  data       JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS heartbeat (
  id         INT PRIMARY KEY,
  data       JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS jobs (
  id         BIGSERIAL PRIMARY KEY,
  type       TEXT NOT NULL,
  channel_id TEXT,
  payload    JSONB NOT NULL DEFAULT '{}'::jsonb,
  status     TEXT NOT NULL DEFAULT 'pending',
  error      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  done_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS jobs_status_idx ON jobs (status, id);

CREATE TABLE IF NOT EXISTS tickets (
  id             SERIAL PRIMARY KEY,
  guild_id       TEXT,
  channel_id     TEXT,
  opener_id      TEXT,
  opener_tag     TEXT,
  category       TEXT,
  reason         TEXT,
  source         TEXT NOT NULL DEFAULT 'attendance',  -- 'attendance' ou 'shop'
  product_id     TEXT,
  status         TEXT NOT NULL DEFAULT 'open',        -- open | claimed | closed
  claimed_by_id  TEXT,
  claimed_by_tag TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at      TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS sales (
  id           SERIAL PRIMARY KEY,
  ticket_id    INT,
  product_id   TEXT,
  name         TEXT,
  price_type   TEXT,
  value        TEXT,
  currency     TEXT,
  payer_id     TEXT,
  confirmed_by TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS events (
  id   BIGSERIAL PRIMARY KEY,
  type TEXT NOT NULL,
  ts   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  data JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS events_ts_idx ON events (ts DESC);

-- Linha inicial da configuração (sem ela o PUT /api/admin/config não grava nada)
INSERT INTO bot_config (id, data) VALUES (1, '{}'::jsonb) ON CONFLICT (id) DO NOTHING;
