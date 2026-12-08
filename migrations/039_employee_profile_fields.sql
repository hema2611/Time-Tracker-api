-- Employee master: personal details, split address, desktop systems, and a log of deactivate / activate.
ALTER TABLE employees
  ADD COLUMN gender ENUM('male','female','other') NULL AFTER blood_group,
  ADD COLUMN marital_status ENUM('single','married','divorced','widowed') NULL AFTER gender,
  ADD COLUMN qualification VARCHAR(160) NULL AFTER marital_status,
  ADD COLUMN experience_years DECIMAL(4,1) NULL COMMENT 'total years of experience' AFTER qualification,
  ADD COLUMN pay_scale VARCHAR(80) NULL AFTER experience_years,
  ADD COLUMN city VARCHAR(80) NULL AFTER address,
  ADD COLUMN state VARCHAR(80) NULL AFTER city,
  ADD COLUMN pincode CHAR(6) NULL AFTER state,
  MODIFY COLUMN laptop_type ENUM('office','personal','desktop') NULL,
  MODIFY COLUMN assets VARCHAR(500) NULL COMMENT 'JSON list of asset codes';

-- Every deactivate / activate of an employee profile: who, when.
CREATE TABLE employee_status_logs (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  employee_id INT UNSIGNED NOT NULL,
  action ENUM('deactivated','activated') NOT NULL,
  by_user_id INT UNSIGNED NULL,
  at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY ix_emp_status_logs_emp (employee_id, at)
);
