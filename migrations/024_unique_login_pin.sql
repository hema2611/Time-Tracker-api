-- Sign-in is by PIN alone, so a PIN must belong to exactly one employee.
ALTER TABLE employees ADD UNIQUE KEY uq_employees_login_pin (login_pin);
