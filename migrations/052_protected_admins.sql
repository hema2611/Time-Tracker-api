-- Locked admin logins: the portal must never edit, rename, demote, deactivate, re-link
-- or delete these accounts. Enforced in code via users.is_protected (see src/protected.js);
-- this migration adds the flag and sets it on the two standing admin logins. Keyed on email
-- so it is explicit and stable across environments.
ALTER TABLE users ADD COLUMN is_protected TINYINT NOT NULL DEFAULT 0;
UPDATE users SET is_protected = 1 WHERE email IN ('admin@local.test', 'admin2@local.test');
