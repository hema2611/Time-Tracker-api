-- System roles carry backend behavioural rules (e.g. is_qa = the testing team).
-- The portal must not be able to silently break such a rule, so a system role's
-- rule-driving fields (is_qa, status) are locked in the API (see routes/roles.js).
-- We never key behaviour off a numeric role id (ids differ between dev and prod);
-- this flag just marks "this role has a rule attached, don't let the UI edit it away".
ALTER TABLE roles ADD COLUMN is_system TINYINT(1) NOT NULL DEFAULT 0;

-- Any role already flagged as QA is rule-carrying: protect it.
UPDATE roles SET is_system = 1 WHERE is_qa = 1;
