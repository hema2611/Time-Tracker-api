-- "New work" approval workflow. A new_work ticket starts 'pending'; assignees can't start its
-- timer until an admin approves it. 'none' = normal ticket, no approval needed.
ALTER TABLE tickets
  ADD COLUMN approval ENUM('none','pending','approved') NOT NULL DEFAULT 'none' AFTER status,
  ADD COLUMN approved_by INT UNSIGNED NULL AFTER approval,
  ADD COLUMN approved_at DATETIME NULL AFTER approved_by,
  ADD CONSTRAINT fk_ticket_approver FOREIGN KEY (approved_by) REFERENCES users(id);

-- Timeline entries admins attach to a new_work ticket: either a manual work+time line, or an
-- uploaded file (image / PDF / Excel). Planned breakdown, kept separate from actual time logs.
CREATE TABLE IF NOT EXISTS ticket_timeline (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  ticket_id INT UNSIGNED NOT NULL,
  kind ENUM('manual','file') NOT NULL,
  work VARCHAR(500) NULL,
  minutes INT UNSIGNED NULL,
  stored_name VARCHAR(190) NULL,
  original_name VARCHAR(255) NULL,
  mime_type VARCHAR(120) NULL,
  size_bytes INT UNSIGNED NULL,
  created_by INT UNSIGNED NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_tktl_ticket (ticket_id),
  CONSTRAINT fk_tktl_ticket FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE,
  CONSTRAINT fk_tktl_user FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
