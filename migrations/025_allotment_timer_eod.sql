-- Work allotment: a per-person timer on each allotted project, and an end-of-day (EOD) note.
-- Keyed by allotment + project + person (not the item row), so editing an allotment keeps them.
-- All times UTC.
CREATE TABLE IF NOT EXISTS allot_time_logs (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  allotment_id INT UNSIGNED NOT NULL,
  project_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  started_at DATETIME NOT NULL,
  ended_at DATETIME NULL,
  seconds INT UNSIGNED NOT NULL DEFAULT 0,
  KEY ix_atl_key (allotment_id, project_id, user_id),
  KEY ix_atl_user_open (user_id, ended_at),
  CONSTRAINT fk_atl_allotment FOREIGN KEY (allotment_id) REFERENCES work_allotments(id) ON DELETE CASCADE
);

-- start / pause / resume / stop. auto = 1 when a ticket timer paused or resumed it.
CREATE TABLE IF NOT EXISTS allot_time_events (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  allotment_id INT UNSIGNED NOT NULL,
  project_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  action ENUM('start', 'pause', 'resume', 'stop') NOT NULL,
  auto TINYINT(1) NOT NULL DEFAULT 0,
  note VARCHAR(255) NULL,
  at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_ate_key (allotment_id, project_id, user_id, id),
  CONSTRAINT fk_ate_allotment FOREIGN KEY (allotment_id) REFERENCES work_allotments(id) ON DELETE CASCADE
);

-- One EOD per person per allotted project; cannot be changed after submitting.
CREATE TABLE IF NOT EXISTS allot_eods (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  allotment_id INT UNSIGNED NOT NULL,
  project_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  points JSON NOT NULL,
  submitted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_eod (allotment_id, project_id, user_id),
  CONSTRAINT fk_eod_allotment FOREIGN KEY (allotment_id) REFERENCES work_allotments(id) ON DELETE CASCADE
);
