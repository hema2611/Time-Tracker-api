-- Timed reminders (push + bell), all off until an admin turns them on. One settings row, edited by admins; times are office time (HH:MM).
CREATE TABLE IF NOT EXISTS reminder_settings (
  id TINYINT UNSIGNED PRIMARY KEY,
  checkin_on TINYINT NOT NULL DEFAULT 0,
  checkin_at CHAR(5) NOT NULL DEFAULT '10:30',
  eod_on TINYINT NOT NULL DEFAULT 0,
  eod_at CHAR(5) NOT NULL DEFAULT '18:30',
  approvals_on TINYINT NOT NULL DEFAULT 0,
  approval_hours SMALLINT UNSIGNED NOT NULL DEFAULT 24,
  escalate_hours SMALLINT UNSIGNED NOT NULL DEFAULT 48
);
INSERT IGNORE INTO reminder_settings (id) VALUES (1);

-- Each reminder goes out once: per person per day (check-in / EOD) or per request (approvals).
CREATE TABLE IF NOT EXISTS reminder_sends (
  kind VARCHAR(20) NOT NULL,
  ref VARCHAR(40) NOT NULL,
  sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (kind, ref)
);
