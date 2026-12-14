-- Every role can view Announcements (only the ones sent to them; see routes/announcements.js).
-- Admins can take it away per role or person in Manage Roles afterwards.
INSERT INTO role_permissions (role_id, module_key, can_view)
SELECT id, 'announcements', 1 FROM roles
ON DUPLICATE KEY UPDATE can_view = 1;
