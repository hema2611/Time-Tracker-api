-- Each time a task is reopened (moved out of Completed / Closed), so its time can be split per round.
CREATE TABLE IF NOT EXISTS allot_task_reopens (
  id          INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  item_id     INT UNSIGNED NOT NULL,
  work_id     VARCHAR(36)  NOT NULL,
  from_status VARCHAR(20)  NOT NULL,
  to_status   VARCHAR(20)  NOT NULL,
  by_user     INT UNSIGNED NULL,
  at          DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_atr_task (item_id, work_id),
  CONSTRAINT fk_atr_item FOREIGN KEY (item_id) REFERENCES work_allotment_items(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
