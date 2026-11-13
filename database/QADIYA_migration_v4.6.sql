-- QADIYA migration v4.6
-- Real email accounts: a new account confirms its email with a code, and a forgotten password
-- is changed with a code sent by email.
BEGIN;

-- NULL = the email is not confirmed yet, and the account cannot sign in.
ALTER TABLE users ADD COLUMN email_verified_at TIMESTAMPTZ;
-- Accounts made before this migration count as confirmed, so nobody is locked out.
UPDATE users SET email_verified_at = now();

-- One-time codes sent by email. Only a hash of the code is stored.
CREATE TABLE email_codes (
    code_id     BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id     BIGINT      NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    purpose     VARCHAR(20) NOT NULL CHECK (purpose IN ('verify_email', 'reset_password')),
    code_hash   TEXT        NOT NULL,
    attempts    INT         NOT NULL DEFAULT 0,
    expires_at  TIMESTAMPTZ NOT NULL,
    used_at     TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ix_email_codes_user ON email_codes(user_id, purpose);

COMMIT;
