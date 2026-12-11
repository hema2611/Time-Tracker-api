-- Birthday / work-anniversary greeting emails already sent, so each goes out once a year.
CREATE TABLE IF NOT EXISTS celebration_mails (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  employee_id INT UNSIGNED NOT NULL,
  kind ENUM('birthday','anniversary') NOT NULL,
  year SMALLINT UNSIGNED NOT NULL,
  sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_celebration (employee_id, kind, year)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
