-- Task (work-item) status pipeline, mirroring the ticket flow.
-- Until now a task only had per-employee completion rows (allot_work_completions).
-- A testing hand-off is a property of the TASK, not of one person, so status lives
-- here keyed by (item_id, work_id) — one row per task.
--
--   not_started -> in_progress -> in_testing -> completed
--                       ^             |  \-> returned -> in_progress
--                       |             \-> closed (tester closes an internal task)
--   completed/closed -> in_progress   (reopen)
--
-- A task has no "client" side (allotted work is internal), so the testing team may
-- close a task outright; only client-raised TICKETS wait for the client to close.

CREATE TABLE IF NOT EXISTS allot_work_status (
  item_id         INT UNSIGNED NOT NULL,
  work_id         VARCHAR(36)  NOT NULL,
  status          ENUM('not_started','in_progress','in_testing','returned','completed','closed') NOT NULL DEFAULT 'not_started',
  returned_reason TEXT NULL,                    -- why the tester sent it back (shown to the developer)
  moved_by        INT UNSIGNED NULL,            -- user who last changed the status
  tested_by       INT UNSIGNED NULL,            -- tester who completed / returned / closed it
  moved_at        DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  completed_at    DATETIME NULL,
  PRIMARY KEY (item_id, work_id),
  INDEX idx_aws_status (status),
  CONSTRAINT fk_aws_item FOREIGN KEY (item_id) REFERENCES work_allotment_items(id) ON DELETE CASCADE,
  CONSTRAINT fk_aws_mover FOREIGN KEY (moved_by)  REFERENCES users(id),
  CONSTRAINT fk_aws_tester FOREIGN KEY (tested_by) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Backfill: any task that already has a completion row is treated as completed,
-- so nothing a person has finished is re-opened by this migration.
INSERT IGNORE INTO allot_work_status (item_id, work_id, status, completed_at)
SELECT item_id, work_id, 'completed', MIN(completed_at)
  FROM allot_work_completions
 GROUP BY item_id, work_id;
