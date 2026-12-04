-- Voice recordings captured while raising a ticket (the actual spoken audio behind the
-- auto-translated English details). Stored privately, never shown to client logins.
-- Kept separate from ticket_attachments so it can't leak into the client-visible list.
CREATE TABLE IF NOT EXISTS ticket_voice_notes (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  ticket_id INT UNSIGNED NOT NULL,
  stored_name VARCHAR(190) NOT NULL,
  mime_type VARCHAR(120) NULL,
  size_bytes INT UNSIGNED NULL,
  uploaded_by INT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_tvn_ticket (ticket_id),
  CONSTRAINT fk_tvn_ticket FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE,
  CONSTRAINT fk_tvn_user FOREIGN KEY (uploaded_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
