-- 4-digit login PIN. users.password_hash holds the hashed PIN (used to sign in);
-- employees.login_pin keeps a readable copy so admins can look it up (owner's choice).
ALTER TABLE employees ADD COLUMN login_pin CHAR(4) NULL AFTER user_id;
