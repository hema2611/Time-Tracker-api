-- Employees assigned to a project (project_master). `project_members` is the legacy table for the old `projects` table, left untouched.
CREATE TABLE IF NOT EXISTS project_master_members (
  project_id INT UNSIGNED NOT NULL,
  employee_id INT UNSIGNED NOT NULL,
  PRIMARY KEY (project_id, employee_id),
  CONSTRAINT fk_pmm_project FOREIGN KEY (project_id) REFERENCES project_master(id) ON DELETE CASCADE,
  CONSTRAINT fk_pmm_employee FOREIGN KEY (employee_id) REFERENCES employees(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
