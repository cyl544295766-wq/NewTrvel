CREATE TABLE IF NOT EXISTS revoked_login_token (
  token_hash CHAR(64) PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_revoked_login_expiry ON revoked_login_token(expires_at);
