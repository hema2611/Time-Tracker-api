-- Check out and check in again on the same day: a phone check-out pauses working hours until the next check-in.
-- So a day can have several in / out rows (was one of each). Index first: the foreign key needs one on user_id.
ALTER TABLE manual_checkins ADD INDEX ix_checkin_day (user_id, office_date, occurred_at);
ALTER TABLE manual_checkins DROP INDEX uq_checkin_day;
