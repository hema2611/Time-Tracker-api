-- Department master. A role belongs to a department; an employee has a department and a role in it;
-- work is allotted per department (this replaces the fixed "team" list).
CREATE TABLE departments (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL UNIQUE,
  status ENUM('active','inactive') NOT NULL DEFAULT 'active',
  legacy_team VARCHAR(20) NULL COMMENT 'the old team this department was made from',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci; -- same collation as the other tables
-- The old teams become the first departments, so existing roles and allotments keep their grouping.
INSERT INTO departments (name, legacy_team) VALUES
  ('Website Team', 'website'), ('Application Development', 'application'),
  ('Website & Application', 'both'), ('Administration', 'administration');

ALTER TABLE roles ADD COLUMN department_id INT UNSIGNED NULL AFTER id,
  ADD CONSTRAINT fk_roles_department FOREIGN KEY (department_id) REFERENCES departments(id);
UPDATE roles r JOIN departments d ON d.legacy_team = r.team SET r.department_id = d.id;
-- The same role name may exist in two departments.
ALTER TABLE roles DROP INDEX name, ADD UNIQUE KEY uq_roles_department_name (department_id, name);

ALTER TABLE employees ADD COLUMN department_id INT UNSIGNED NULL AFTER role_id,
  ADD CONSTRAINT fk_employees_department FOREIGN KEY (department_id) REFERENCES departments(id);
UPDATE employees e JOIN roles r ON r.id = e.role_id SET e.department_id = r.department_id;

ALTER TABLE work_allotments ADD COLUMN department_id INT UNSIGNED NULL AFTER team,
  ADD CONSTRAINT fk_allotments_department FOREIGN KEY (department_id) REFERENCES departments(id);
UPDATE work_allotments a JOIN departments d ON d.legacy_team = a.team SET a.department_id = d.id;
