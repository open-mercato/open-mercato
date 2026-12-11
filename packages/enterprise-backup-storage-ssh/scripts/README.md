# SSH/SFTP Backup Storage Provider — Docker QA & Restore Guide

This directory ships a self-contained Docker OpenSSH harness so maintainers, QA engineers, and operators can verify `@open-mercato/enterprise-backup-storage-ssh` end-to-end (including real `ssh2` SFTP streaming, `posix-rename@openssh.com`, fail-closed `0600` `known_hosts` host-key verification, and encrypted `mercato-backup` create/status/preflight/restore) with zero external accounts or committed keys.

## Prerequisites

- Docker Desktop / Docker Engine running locally
- `ssh-keygen` and `nc` available in `PATH`
- Workspace packages built (`yarn build:packages`)

## 1. Automated End-to-End Test (Create → Status → Preflight → Restore + Tampered Host-Key Refusal)

```bash
./packages/enterprise-backup-storage-ssh/scripts/run-ssh-docker-qa.sh
```

What this script verifies:
1. Generates ephemeral `ed25519` client + server keys and a pinned `0600` `known_hosts` file (plus a decoy `known_hosts_bad` file).
2. Launches a disposable Alpine OpenSSH container configured strictly with `ForceCommand internal-sftp` (no shell execution) and `posix-rename@openssh.com`.
3. Proves fail-closed refusal (`host_key_mismatch`) when connecting with `known_hosts_bad`.
4. Runs `sshBackupStorageDriver.probe('write')` confirming `posix-rename@openssh.com`.
5. Runs `mercato-backup` (`create` → `status` → `preflight --operation restore` → `restore`) over live SFTP with age-X25519 encryption and validates decrypted rows.
6. Cleans up the remote archive, temporary keys, and container on exit.

## 2. Interactive Mode (`--keep`) for Manual Restore / Admin UI QA

Pass `--keep` to keep the Docker OpenSSH container and generated `qa.env` running after creating an encrypted archive:

```bash
./packages/enterprise-backup-storage-ssh/scripts/run-ssh-docker-qa.sh --keep --port 22222
```

Then load the generated environment file printed at the end of the script:

```bash
source /tmp/om-ssh-qa-XXXXXX/qa.env
```

Inspect the remote archive inside the container:

```bash
docker exec <container-name> ls -laR /srv/backups
```

Run standalone `mercato-backup` commands manually against the live SSH/SFTP target:

```bash
# 1. Inspect configuration (static, zero external import)
yarn workspace @open-mercato/enterprise mercato-backup configure --json \
  --storage-provider open-mercato/ssh \
  --workspace "$OM_BACKUP_WORKSPACE"

# 2. Check remote archive metadata (downloads manifest.json only)
yarn workspace @open-mercato/enterprise mercato-backup status --json \
  --storage-provider open-mercato/ssh \
  --artifact-id "$OM_QA_BACKUP_ID" \
  --workspace "$OM_BACKUP_WORKSPACE"

# 3. Verify encrypted backup end-to-end against a real PostgreSQL target or offline
yarn workspace @open-mercato/enterprise mercato-backup verify --json \
  --storage-provider open-mercato/ssh \
  --artifact-id "$OM_QA_BACKUP_ID" \
  --trusted-manifest-sha256 "$OM_QA_MANIFEST_SHA256" \
  --identity-file "$OM_BACKUP_IDENTITY_FILE" \
  --workspace "$OM_BACKUP_WORKSPACE"

# 4. Preflight + restore into a PostgreSQL target service defined in PGSERVICEFILE
CHALLENGE=$(yarn workspace @open-mercato/enterprise mercato-backup preflight --json \
  --operation restore \
  --storage-provider open-mercato/ssh \
  --artifact-id "$OM_QA_BACKUP_ID" \
  --trusted-manifest-sha256 "$OM_QA_MANIFEST_SHA256" \
  --target-service <your-pg-service> \
  --identity-file "$OM_BACKUP_IDENTITY_FILE" \
  --workspace "$OM_BACKUP_WORKSPACE" | jq -r '.confirmationChallenge')

yarn workspace @open-mercato/enterprise mercato-backup restore --json \
  --storage-provider open-mercato/ssh \
  --artifact-id "$OM_QA_BACKUP_ID" \
  --trusted-manifest-sha256 "$OM_QA_MANIFEST_SHA256" \
  --target-service <your-pg-service> \
  --confirm-target "$CHALLENGE" \
  --identity-file "$OM_BACKUP_IDENTITY_FILE" \
  --workspace "$OM_BACKUP_WORKSPACE"
```

When finished, run the cleanup command printed by the script (`docker rm -f ... && rm -rf ...`).
