-- The "QA / Tester" role IS the testing team: it should carry testing access by its
-- identity, not need a QA checkbox ticked in the portal. Flag it as QA and lock it as a
-- system role (so the portal can't untick the rule). Keyed on the name, never a role id,
-- so dev and prod behave the same (ids differ between them).
UPDATE roles SET is_qa = 1, is_system = 1 WHERE name = 'QA / Tester';
