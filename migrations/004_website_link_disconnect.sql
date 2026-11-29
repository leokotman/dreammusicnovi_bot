BEGIN;
ALTER TABLE website_consent_users ADD COLUMN disconnect_generation bigint NOT NULL DEFAULT 0;
ALTER TABLE website_consent_grants ADD COLUMN disconnected_at timestamptz;
COMMIT;
