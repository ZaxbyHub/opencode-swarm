# Restore a project config from a Config Doctor backup

Run `/swarm config restore <config-backup-<digits>.json>` with an intact SHA-256 backup from the project's `.swarm/` directory. The command checks the backup before it saves the current project config and replaces it. It prints the restored path and the path of the safety backup. Restart OpenCode to load the restored configuration. Restore a backup before running `/swarm close`, which cleans up these files.
