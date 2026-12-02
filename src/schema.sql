CREATE TABLE IF NOT EXISTS users (
  user_id BIGINT PRIMARY KEY,
  display_name TEXT NOT NULL DEFAULT 'User',
  balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0),
  is_infinite BOOLEAN NOT NULL DEFAULT FALSE,
  last_daily_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS transfer_log (
  id BIGSERIAL PRIMARY KEY,
  recipient_id BIGINT NOT NULL,
  recipient_name TEXT NOT NULL,
  amount BIGINT NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS periodic_rewards (
  period_key BIGINT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
