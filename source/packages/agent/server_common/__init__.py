"""What the local Python servers (chat server, document reader) share that is not about agents:
request checks (http_guard), per-minute limits (rate_limit) and taking a port and stopping
cleanly (server_process). agent_core holds only the agent layer."""
