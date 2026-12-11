-- When each live session was last used, so a second sign-in can be refused while the first is still in use
-- (and allowed again once it has been idle for SESSION_HOURS, e.g. a browser closed without signing out).
ALTER TABLE users
  ADD COLUMN session_seen_at DATETIME NULL AFTER session_token,
  ADD COLUMN phone_session_seen_at DATETIME NULL AFTER phone_session_token;
