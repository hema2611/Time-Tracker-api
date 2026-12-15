-- Login PINs are stored as a keyed SHA-256 hash (64 hex chars), not as the PIN. scripts/hash-pins.js converts existing ones.
ALTER TABLE users MODIFY login_pin CHAR(64) NULL;
ALTER TABLE employees MODIFY login_pin CHAR(64) NULL;
