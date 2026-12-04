-- Task-level priority, per-work completion tracking, and per-task timers.
-- work_id NULL in time tables = old project-level timer (backward compatible).
-- work_id SET = task-level timer keyed to a specific work item in the allotment.

ALTER TABLE allot_time_logs   ADD COLUMN work_id VARCHAR(36) NULL AFTER user_id;
ALTER TABLE allot_time_events ADD COLUMN work_id VARCHAR(36) NULL AFTER user_id;

CREATE TABLE IF NOT EXISTS allot_work_completions (
  id           INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  item_id      INT UNSIGNED NOT NULL,
  work_id      VARCHAR(36)  NOT NULL,
  employee_id  INT UNSIGNED NOT NULL,
  completed_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_comp (item_id, work_id, employee_id),
  CONSTRAINT fk_awc_item FOREIGN KEY (item_id) REFERENCES work_allotment_items(id) ON DELETE CASCADE
);
