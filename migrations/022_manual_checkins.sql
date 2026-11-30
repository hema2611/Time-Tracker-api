-- Manual check-in / check-out from the web (usually a phone), apart from the desktop agent.
-- One check-in (the first) and one check-out (the latest) per person per office day. Times in UTC.
-- They never change the agent's work/idle/break split: the time between a phone check-in and the first
-- PC activity is shown on its own as "Checked in, not at desk".
CREATE TABLE manual_checkins (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  office_date DATE NOT NULL,
  kind ENUM('in','out') NOT NULL,
  occurred_at DATETIME(3) NOT NULL,
  ip VARCHAR(45) NULL,
  lat DECIMAL(9,6) NULL,
  lon DECIMAL(9,6) NULL,
  acc INT UNSIGNED NULL,               -- accuracy of lat/lon in metres
  device VARCHAR(255) NULL,            -- browser / phone, from the user agent
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_checkin_day (user_id, office_date, kind),
  CONSTRAINT fk_checkin_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
