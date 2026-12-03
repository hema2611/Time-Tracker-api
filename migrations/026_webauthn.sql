-- Fingerprint / face / Windows Hello sign-in (WebAuthn passkeys). One row per registered device.
-- Only the device's PUBLIC key is kept here; the fingerprint itself never leaves the device.
CREATE TABLE webauthn_credentials (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  credential_id VARCHAR(255) NOT NULL,   -- base64url, from the device
  public_key VARBINARY(1024) NOT NULL,
  counter BIGINT UNSIGNED NOT NULL DEFAULT 0,
  transports VARCHAR(100) NULL,
  device VARCHAR(255) NULL,              -- browser / phone description, to tell devices apart
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at DATETIME NULL,
  UNIQUE KEY uq_webauthn_cred (credential_id),
  INDEX idx_webauthn_user (user_id),
  CONSTRAINT fk_webauthn_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
