-- Agent removed / installed again: the uninstaller and the agent report these, so admin sees them on the day.
ALTER TABLE activity_events
  MODIFY type ENUM('agent_start','agent_quit','heartbeat','suspend','resume','lock','unlock','idle_start','idle_end','shutdown','break_reason','flagged_use','location','agent_uninstall','agent_installed') NOT NULL;
