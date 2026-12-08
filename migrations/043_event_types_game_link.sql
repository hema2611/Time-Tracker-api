-- Events: "Training" leaves the type list (kept for old events), "ImagiNET Shift" joins it;
-- Fun Friday events can carry a game link.
UPDATE config_options SET is_active = 0 WHERE category = 'event_type' AND label = 'Training';
INSERT IGNORE INTO config_options (category, label, sort_order) VALUES ('event_type', 'ImagiNET Shift', 6);
ALTER TABLE events ADD COLUMN game_link VARCHAR(500) NULL AFTER description;
