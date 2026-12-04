-- Employee assets: laptop make and system specifications.
ALTER TABLE employees
  ADD COLUMN laptop_make VARCHAR(120) NULL AFTER laptop_code,
  ADD COLUMN laptop_specs VARCHAR(500) NULL AFTER laptop_make;
