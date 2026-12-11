-- The standing admin logins are editable again (name, email) and can use Forgot PIN.
-- The is_protected mechanism stays in code for any account that needs locking later.
UPDATE users SET is_protected = 0 WHERE email IN ('admin@local.test', 'admin2@local.test');
