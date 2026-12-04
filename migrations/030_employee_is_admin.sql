-- Employee: is_admin flag. 1 = admin (can manage employees, not tracked for work); 0 = regular employee.
ALTER TABLE employees
  ADD COLUMN is_admin TINYINT(1) NOT NULL DEFAULT 0 AFTER status;
