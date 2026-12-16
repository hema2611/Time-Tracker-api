-- Agent 0.4.22 "Are you there?" check while Claude works with no input: asked / confirmed / missed / dismissed.
ALTER TABLE activity_events
  MODIFY type ENUM('agent_start','agent_quit','heartbeat','suspend','resume','lock','unlock','idle_start','idle_end','shutdown','break_reason','flagged_use','location','agent_uninstall','agent_installed','presence_asked','presence_confirmed','presence_missed','presence_dismissed') NOT NULL;
