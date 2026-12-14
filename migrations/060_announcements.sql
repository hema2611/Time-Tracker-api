CREATE TABLE IF NOT EXISTS announcements (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  subject VARCHAR(200) NOT NULL,
  body MEDIUMTEXT NOT NULL,
  recipient_ids TEXT NOT NULL,
  attachments MEDIUMTEXT NULL,
  created_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  sent_at DATETIME NULL,
  sent_count INT UNSIGNED NOT NULL DEFAULT 0,
  INDEX idx_announcements_created (created_at),
  CONSTRAINT fk_announcements_creator FOREIGN KEY (created_by) REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS announcement_recipients (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  announcement_id BIGINT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  email VARCHAR(190) NOT NULL,
  delivery_status ENUM('sent','failed') NOT NULL,
  sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_announcement_recipient (announcement_id),
  CONSTRAINT fk_announcement_recipient_announcement FOREIGN KEY (announcement_id) REFERENCES announcements(id) ON DELETE CASCADE,
  CONSTRAINT fk_announcement_recipient_user FOREIGN KEY (user_id) REFERENCES users(id)
);
