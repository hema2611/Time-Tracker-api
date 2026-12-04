-- Add a "New work" ticket type. Existing 'feature' / 'task' values are kept valid so old
-- tickets still render; the create/edit UI simply no longer offers them (or 'critical' priority).
ALTER TABLE tickets
  MODIFY COLUMN type ENUM('bug','change','feature','improvement','task','new_work') NOT NULL DEFAULT 'bug';
