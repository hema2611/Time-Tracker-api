-- Leave types with their own yearly allowance (e.g. Casual Leave 12). The yearly total = sum of active types.
CREATE TABLE IF NOT EXISTS leave_types (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(80) NOT NULL,
  days_per_year SMALLINT UNSIGNED NOT NULL,
  status ENUM('active','inactive') NOT NULL DEFAULT 'active',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_leave_type_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Starting point keeps the old total of 15 days; an admin can change it.
INSERT IGNORE INTO leave_types (name, days_per_year) VALUES ('Casual Leave', 12), ('Sick Leave', 3);

ALTER TABLE leave_requests ADD COLUMN leave_type_id INT UNSIGNED NULL AFTER type,
  ADD CONSTRAINT fk_leave_type FOREIGN KEY (leave_type_id) REFERENCES leave_types(id);

-- Leave applied before types existed counts as Casual Leave.
UPDATE leave_requests SET leave_type_id = (SELECT id FROM leave_types WHERE name = 'Casual Leave')
 WHERE type = 'leave' AND leave_type_id IS NULL;
