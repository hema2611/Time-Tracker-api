-- Soft delete: a deleted ticket keeps all its rows (time logs, comments, timeline) for the record;
-- it is just hidden everywhere in the UI by status = 'deleted'.
ALTER TABLE tickets
  MODIFY status ENUM('open','in_progress','in_testing','completed','closed','deleted') NOT NULL DEFAULT 'open';
