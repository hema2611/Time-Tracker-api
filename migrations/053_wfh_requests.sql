-- Work from home: a third request type next to leave and permission. Whole working days (from..to, `days`),
-- approved like leave, never taken from a leave balance. On an approved day attendance shows "Work from home".
ALTER TABLE leave_requests MODIFY type ENUM('leave','permission','wfh') NOT NULL;
