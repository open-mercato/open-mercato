---
pr: 14706
---

## Non-root production Docker Compose runtime (#14706)

No database migration.

- Production Docker Compose stacks (`starters/docker/compose.fullapp.yml`, `docker-compose.fullapp.yml`, and standalone `docker-compose.fullapp.yml`) no longer override the `open-mercato/app` runner image's `USER omuser` (`1001`) with `user: "0"`. Both `app` (including auto-spawned workers) and `mcp` now run as UID `1001` (`omuser`), with supplemental group `54817` (`group_add: ["54817"]`) where `mcp_shared` is mounted.
- Fresh deployments require no manual action: Docker copies ownership from the pre-created mount directories in the rebuilt image onto newly created named volumes.
- **Existing deployments upgrading from `user: "0"`:** Stop the stack and update ownership on previously root-owned persistent volumes (`attachments_storage`, `init_marker`, and `mcp_shared`) before restarting so `omuser` (`1001`) does not hit `EACCES`:

  ```bash
  # Stop the stack first, then run once against your existing named volumes:
  docker run --rm \
    -v mercato-attachments-storage-${DEPLOY_ENV:-local}:/mnt/storage \
    -v mercato-init-marker-${DEPLOY_ENV:-local}:/mnt/init-marker \
    -v mercato-mcp-shared-${DEPLOY_ENV:-local}:/mnt/mcp-shared \
    alpine:3.21 sh -ec '
      chown -R 1001:1001 /mnt/storage /mnt/init-marker
      chmod 0750 /mnt/init-marker
      chown -R 1001:54817 /mnt/mcp-shared
      chmod 0750 /mnt/mcp-shared
      [ ! -f /mnt/mcp-shared/mcp-api-key ] || chmod 0640 /mnt/mcp-shared/mcp-api-key
    '
  ```

  Replace the volume names with your Compose project's actual volume names (inspect with `docker volume ls`). Custom production Compose overrides that mount `mcp_shared` as a non-root user must also include `group_add: ["54817"]`.
