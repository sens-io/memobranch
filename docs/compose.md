# Local Compose maintenance

The Compose service runs the CLI maintenance server as the image's node user with an isolated network, no published ports and a persistent named volume at /vault. It does not expose a Web console. A fresh empty volume is initialized on first startup. An existing vault is reused. The health check runs inside the container on port 4888.

Before starting, set MEMOBRANCH_KEY_FILE in the host shell to an absolute path outside the build context. The file must contain a private 32-byte key encoded as 64 hexadecimal characters, readable by container UID 1000. Keep it and the complete volume backed up separately. Compose mounts the key at /run/secrets/master_key. No credentials are built into the image.

Build and start the memobranch service from compose.yaml. Use a one-off Compose run of that service with doctor or maintenance as the command to inspect the same volume. The entrypoint loads the key for each run. Avoid running two background maintenance processes on one volume. Removing the volume destroys persisted data. Network-dependent features remain unavailable by design.

Use a normal Compose stop or restart so the service can finish protected writes and release its locks even during startup. A forced kill can leave a stale lease if the next container reuses the same process ID. If the service reports an existing owner, stop all writers and verify ownership before attempting recovery. See the [local verification record](../openspec/changes/expand-agent-workflows/verification.md) for restart coverage.
