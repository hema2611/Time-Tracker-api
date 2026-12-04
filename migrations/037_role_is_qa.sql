-- Mark a role as QA / testing team. Users in a QA role can move a ticket
-- from In Testing to Completed, or back to In Progress ("move to developing").
ALTER TABLE roles ADD COLUMN is_qa TINYINT(1) NOT NULL DEFAULT 0;
