-- One live PC/browser session AND one live phone session per user (2026-12-08).
-- session_token = the latest sign-in on a computer; phone_session_token = the latest sign-in on a phone.
-- Signing in on another computer still signs out the older computer, and the same for phones.
ALTER TABLE users ADD COLUMN phone_session_token CHAR(32) NULL AFTER session_token;
