-- How many points of an EOD have already been emailed to the admins. A submitted EOD can be added to
-- later the same day (overtime): it goes back to 'saved' with the new points after the first sent_count,
-- and the next submit sends an "EOD update" marking the new points.
ALTER TABLE eod_reports ADD COLUMN sent_count SMALLINT UNSIGNED NOT NULL DEFAULT 0 AFTER points;
UPDATE eod_reports SET sent_count = JSON_LENGTH(points) WHERE status = 'submitted';
