-- Event hours: after an event ends, whoever manages events (Events edit) records when it really ran.
-- That stretch is marked "Event – <type>" in everyone's attendance for the day.
ALTER TABLE events
  ADD COLUMN logged_start TIME NULL,
  ADD COLUMN logged_end TIME NULL,
  ADD COLUMN logged_by INT UNSIGNED NULL;
