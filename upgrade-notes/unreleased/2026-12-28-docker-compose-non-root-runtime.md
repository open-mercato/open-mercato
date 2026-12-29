---
pr: 14706
---

## Non-root production Docker Compose runtime (#14706)

No database migration.

- Production Docker Compose stacks (`starters/docker/compose.fullapp.yml`, `docker-compose.fullapp.yml`, and standalone `docker-compose.fullapp.yml`) no longer override the `open-mercato/app` runner image's `USER omuser` (`1001`) with `user: "0"`. Both `app` (including auto-spawned workers) and `mcp` now run as UID `1001` (`omuser`), with supplemental group `54817` (`group_add: ["54817"]`) where `mcp_shared` is mounted.
- Fresh deployments require no manual action: Docker copies ownership from the pre-created mount directories in the rebuilt image onto newly created named volumes.
- **Existing deployments upgrading from `user: "0"`:** Stop the stack and give `omuser` (`1001`) ownership of the previously root-owned volumes (`attachments_storage`, `init_marker`, and `mcp_shared`) before restarting. If you skip this, `mcp` never becomes healthy and logs `Cannot grant the OpenCode service read access to its MCP key`, while `app` can start normally but fail to save attachments with `EACCES`. Running the repair later fixes both.

  First set the volume names for your stack; check them with `docker volume ls`. For the monorepo Compose files (`DEPLOY_ENV` must match your `.env`):

  ```bash
  STORAGE_VOLUME="mercato-attachments-storage-${DEPLOY_ENV:-local}"
  INIT_MARKER_VOLUME="mercato-init-marker-${DEPLOY_ENV:-local}"
  MCP_SHARED_VOLUME="mercato-mcp-shared-${DEPLOY_ENV:-local}"
  ```

  For a standalone app, the names start with the Compose project name, by default the app directory name:

  ```bash
  PROJECT=my-app
  STORAGE_VOLUME="${PROJECT}_attachments_storage"
  INIT_MARKER_VOLUME="${PROJECT}_init_marker"
  MCP_SHARED_VOLUME="${PROJECT}_mcp_shared"
  ```

  Then run the repair once in the same shell. It stops with an error if the attachments volume does not exist:

  ```bash
  docker volume inspect "$STORAGE_VOLUME" > /dev/null && docker run --rm \
    -v "$STORAGE_VOLUME":/mnt/storage \
    -v "$INIT_MARKER_VOLUME":/mnt/init-marker \
    -v "$MCP_SHARED_VOLUME":/mnt/mcp-shared \
    alpine:3.21 sh -ec '
      chown -R 1001:1001 /mnt/storage /mnt/init-marker
      chmod 0750 /mnt/init-marker
      chown -R 1001:54817 /mnt/mcp-shared
      chmod 0750 /mnt/mcp-shared
      [ ! -f /mnt/mcp-shared/mcp-api-key ] || chmod 0640 /mnt/mcp-shared/mcp-api-key
    '
  ```

- Custom production Compose overrides that mount `mcp_shared` as a non-root user must also include `group_add: ["54817"]`.
