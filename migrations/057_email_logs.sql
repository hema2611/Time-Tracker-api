-- One row per email the API tries to send: who, subject, and whether it went or why it failed.
-- The body is never stored (PIN emails carry the PIN).
CREATE TABLE IF NOT EXISTS email_logs (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  to_addr VARCHAR(500) NOT NULL,
  cc_addr VARCHAR(500) NULL,
  subject VARCHAR(255) NOT NULL DEFAULT '',
  status ENUM('sent','failed','not_sent') NOT NULL,
  error VARCHAR(1000) NULL,
  message_id VARCHAR(255) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_email_logs_created (created_at),
  KEY ix_email_logs_status (status, created_at)
);
