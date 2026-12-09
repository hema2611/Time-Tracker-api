-- EOD reports: one per person, office day and project. Saved (draft, editable) until submitted.
-- Submitted reports also go into allot_eods when the project was allotted that day (closes its timer).
CREATE TABLE eod_reports (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT UNSIGNED NOT NULL,
  eod_date DATE NOT NULL,
  project_id INT UNSIGNED NOT NULL,
  allotment_id INT UNSIGNED NULL,
  points JSON NOT NULL,
  status ENUM('saved','submitted') NOT NULL DEFAULT 'saved',
  auto_submitted TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = submitted by check-out',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  submitted_at DATETIME NULL,
  UNIQUE KEY uq_eod_report (user_id, eod_date, project_id),
  KEY ix_eod_date (eod_date, status)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
-- Earlier EODs (from My Tasks) appear in the EOD list too.
INSERT IGNORE INTO eod_reports (user_id, eod_date, project_id, allotment_id, points, status, created_at, submitted_at)
SELECT e.user_id, DATE(CONVERT_TZ(e.submitted_at, '+00:00', '+05:30')), e.project_id, e.allotment_id, e.points, 'submitted', e.submitted_at, e.submitted_at
  FROM allot_eods e;
