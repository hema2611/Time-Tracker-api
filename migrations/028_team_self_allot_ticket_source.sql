-- Role team (decides the team of work people allot to themselves).
ALTER TABLE roles ADD COLUMN team ENUM('website','application','both','administration') NULL AFTER name;
-- Allotments: two more teams, team optional (self allotment by a role without a team), self flag.
ALTER TABLE work_allotments
  MODIFY team ENUM('website','application','both','administration') NULL,
  ADD COLUMN self_allotted TINYINT(1) NOT NULL DEFAULT 0;
-- Tickets: raised by a client or internally, numbered separately (ABBR-C-1 / ABBR-IMG-1); new status Closed.
ALTER TABLE tickets
  ADD COLUMN source ENUM('internal','client') NOT NULL DEFAULT 'internal' AFTER seq,
  MODIFY status ENUM('open','in_progress','in_testing','completed','closed') NOT NULL DEFAULT 'open',
  ADD COLUMN closed_at DATETIME NULL;
UPDATE tickets t JOIN users u ON u.id = t.created_by SET t.source = 'client' WHERE u.role = 'client';
ALTER TABLE tickets ADD UNIQUE KEY uq_ticket_source_seq (project_id, source, seq), DROP INDEX uq_ticket_seq;
