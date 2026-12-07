-- One active device per user. Each login stores a fresh session id here and the
-- signed cookie carries it; a request whose session id does not match this column
-- is refused (the device was superseded by a newer sign-in). A user may still sign
-- in on many devices over time, but only the most recent sign-in stays valid.
-- NULL means "no live session" (never signed in, or signed out). All times UTC.
ALTER TABLE users ADD COLUMN session_token CHAR(32) NULL AFTER password_changed_at;
