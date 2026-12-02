-- Employee: emergency contact name, address, laptop + assets.
ALTER TABLE employees
  ADD COLUMN emergency_contact_name VARCHAR(160) NULL AFTER emergency_contact,
  ADD COLUMN address VARCHAR(500) NULL AFTER emergency_contact_name,
  ADD COLUMN laptop_type ENUM('office','personal') NULL,
  ADD COLUMN laptop_code VARCHAR(80) NULL,
  ADD COLUMN assets VARCHAR(255) NULL COMMENT 'JSON list: charger, mouse, keyboard, laptop_bag';

-- Project: contact number, ticket abbreviation.
ALTER TABLE project_master
  ADD COLUMN contact_phone VARCHAR(20) NULL AFTER contact_person,
  ADD COLUMN ticket_prefix VARCHAR(10) NULL AFTER name;

-- (Skipped: a legacy project_members table already exists; see 027.)
CREATE TABLE IF NOT EXISTS project_members (
  project_id INT UNSIGNED NOT NULL,
  employee_id INT UNSIGNED NOT NULL,
  PRIMARY KEY (project_id, employee_id),
  CONSTRAINT fk_pm_project FOREIGN KEY (project_id) REFERENCES project_master(id) ON DELETE CASCADE,
  CONSTRAINT fk_pm_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Client logins (users.role = 'client') linked to projects by their email.
CREATE TABLE IF NOT EXISTS project_clients (
  project_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  PRIMARY KEY (project_id, user_id),
  CONSTRAINT fk_pc_project FOREIGN KEY (project_id) REFERENCES project_master(id) ON DELETE CASCADE,
  CONSTRAINT fk_pc_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Readable PIN on the login itself, so clients (no employee record) can sign in too. Unique across everyone.
ALTER TABLE users ADD COLUMN login_pin CHAR(4) NULL, ADD UNIQUE KEY uq_users_login_pin (login_pin);
UPDATE users u JOIN employees e ON e.user_id = u.id SET u.login_pin = e.login_pin WHERE e.login_pin IS NOT NULL;

-- Fixed yearly holidays (same date every year): only the icon can be changed.
CREATE TABLE IF NOT EXISTS fixed_holiday_icons (
  holiday_key VARCHAR(40) PRIMARY KEY,
  icon VARCHAR(500) NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
