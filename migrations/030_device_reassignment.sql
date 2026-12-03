-- Admin "log out from the agent" + a one-time exception that lets a specific other person sign in
-- on that computer next. Case: someone works on a colleague's PC, so the hours fall to the PC's
-- owner. Admin logs the owner out (revokes the device) and may reserve the next sign-in for one named
-- person, so the borrowed time goes to the right user and can't fall back to the owner by accident.
--
-- A reservation is keyed to the physical computer by (device_name, platform) -- the same values the
-- agent sends when it pairs. It is "active" while used_at IS NULL AND cancelled_at IS NULL: during
-- that window only assigned_user_id may pair that computer. It is consumed (used_at set) the moment
-- that person signs in, or an admin can cancel it (cancelled_at) before it is used.
CREATE TABLE device_reassignments (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  device_name VARCHAR(120) NOT NULL,
  platform ENUM('windows','mac','linux') NOT NULL,
  assigned_user_id INT UNSIGNED NOT NULL,
  created_by INT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  used_at DATETIME NULL DEFAULT NULL,
  cancelled_at DATETIME NULL DEFAULT NULL,
  INDEX idx_reassign_lookup (device_name, platform, used_at, cancelled_at),
  CONSTRAINT fk_reassign_user FOREIGN KEY (assigned_user_id) REFERENCES users(id),
  CONSTRAINT fk_reassign_by FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
