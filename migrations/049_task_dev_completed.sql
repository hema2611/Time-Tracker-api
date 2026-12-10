-- Developer-completed is its own stage, between In Progress and In Testing:
-- the task owner marks their work done, then moves it to the testing team.
-- "Completed (developer)" is distinct from "Completed (tested)".
ALTER TABLE allot_work_status
  MODIFY status ENUM('not_started','in_progress','dev_completed','in_testing','returned','completed','closed')
    NOT NULL DEFAULT 'not_started';
