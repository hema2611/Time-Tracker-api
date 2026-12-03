-- When the agent is uninstalled it reports it; the server stamps the device so admins can see which
-- machine lost its agent, persisting beyond that day's flag. Cleared when the agent is installed again.
ALTER TABLE agent_devices ADD COLUMN uninstalled_at DATETIME NULL DEFAULT NULL AFTER revoked_at;
