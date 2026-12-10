-- Tickets get the same developer-completed stage: a developer marks their work
-- completed, then it goes to the testing team, then the client closes it.
ALTER TABLE tickets
  MODIFY status ENUM('open','in_progress','dev_completed','in_testing','completed','closed','deleted')
    NOT NULL DEFAULT 'open';
