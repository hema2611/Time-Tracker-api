-- Why an EOD was submitted automatically (shown in the admin email and the EOD list), and the
-- once-a-day morning digest of yesterday's EODs.
ALTER TABLE eod_reports ADD COLUMN auto_reason VARCHAR(120) NULL AFTER auto_submitted;
CREATE TABLE eod_digest_mails (
  digest_date DATE NOT NULL PRIMARY KEY COMMENT 'the office day the digest covers',
  sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
