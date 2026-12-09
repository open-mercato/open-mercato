#!/usr/bin/env bash
set -euo pipefail

# Self-contained Docker OpenSSH E2E QA runner for @open-mercato/enterprise-backup-storage-ssh.
# Generates ephemeral keys (zero committed secrets), starts an SFTP-only OpenSSH container
# with posix-rename@openssh.com, runs full create -> status -> preflight -> restore over SFTP,
# and verifies fail-closed host-key mismatch refusal.
#
# Usage:
#   ./packages/enterprise-backup-storage-ssh/scripts/run-ssh-docker-qa.sh [--keep] [--port 22222]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"
SSH_PORT="${OM_SSH_QA_PORT:-22222}"
KEEP=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --keep) KEEP=1; shift ;;
    --port) SSH_PORT="$2"; shift 2 ;;
    *) echo "Unknown flag: $1" >&2; exit 2 ;;
  esac
done

IMAGE_TAG="om-backup-ssh-qa:local"
CONTAINER_NAME="om-backup-ssh-qa-$$"
QA_DIR="$(mktemp -d "${TMPDIR:-/tmp}/om-ssh-qa-XXXXXX")"
chmod 700 "${QA_DIR}"

cleanup() {
  if [[ "${KEEP}" -eq 1 ]]; then
    echo ""
    echo "Container ${CONTAINER_NAME} kept running on 127.0.0.1:${SSH_PORT}."
    echo "QA directory: ${QA_DIR}"
    echo "Stop when done: docker rm -f ${CONTAINER_NAME} && rm -rf ${QA_DIR}"
    return
  fi
  docker rm -f "${CONTAINER_NAME}" >/dev/null 2>&1 || true
  rm -rf "${QA_DIR}"
}
trap cleanup EXIT

echo "Building disposable OpenSSH SFTP QA image (${IMAGE_TAG})..."
docker build -q -f "${SCRIPT_DIR}/Dockerfile.openssh-qa" -t "${IMAGE_TAG}" "${SCRIPT_DIR}" >/dev/null

echo "Generating ephemeral ed25519 client + server keys and pinned 0600 known_hosts..."
mkdir -p "${QA_DIR}/hostkeys" "${QA_DIR}/remote-backups"
chmod 700 "${QA_DIR}/hostkeys" "${QA_DIR}/remote-backups"

ssh-keygen -q -t ed25519 -N "" -f "${QA_DIR}/id_ed25519"
chmod 600 "${QA_DIR}/id_ed25519"

ssh-keygen -q -t ed25519 -N "" -f "${QA_DIR}/hostkeys/ssh_host_ed25519_key"
chmod 600 "${QA_DIR}/hostkeys/ssh_host_ed25519_key"

HOST_PUB_KEY="$(awk '{print $1 " " $2}' "${QA_DIR}/hostkeys/ssh_host_ed25519_key.pub")"
printf '[127.0.0.1]:%s %s\n' "${SSH_PORT}" "${HOST_PUB_KEY}" > "${QA_DIR}/known_hosts"
chmod 600 "${QA_DIR}/known_hosts"

# Generate a separate decoy key to verify fail-closed host_key_mismatch
ssh-keygen -q -t ed25519 -N "" -f "${QA_DIR}/decoy_host_key"
DECOY_PUB_KEY="$(awk '{print $1 " " $2}' "${QA_DIR}/decoy_host_key.pub")"
printf '[127.0.0.1]:%s %s\n' "${SSH_PORT}" "${DECOY_PUB_KEY}" > "${QA_DIR}/known_hosts_bad"
chmod 600 "${QA_DIR}/known_hosts_bad"

echo "Starting OpenSSH SFTP container (${CONTAINER_NAME}) on 127.0.0.1:${SSH_PORT}..."
docker run -d --rm \
  --name "${CONTAINER_NAME}" \
  -p "127.0.0.1:${SSH_PORT}:2222" \
  -v "${QA_DIR}/hostkeys/ssh_host_ed25519_key:/etc/ssh/hostkeys/ssh_host_ed25519_key:ro" \
  -v "${QA_DIR}/id_ed25519.pub:/home/backup/.ssh/authorized_keys:ro" \
  "${IMAGE_TAG}" >/dev/null

# Wait until sshd is listening on SSH_PORT
for _ in $(seq 1 30); do
  if nc -z 127.0.0.1 "${SSH_PORT}" >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done

# Ensure remote directory permissions inside container match backup user
docker exec "${CONTAINER_NAME}" sh -c 'chown backup:backup /srv/backups && chmod 700 /srv/backups'

export OM_BACKUP_SSH_HOST="127.0.0.1"
export OM_BACKUP_SSH_PORT="${SSH_PORT}"
export OM_BACKUP_SSH_USER="backup"
export OM_BACKUP_SSH_REMOTE_DIR="/srv/backups"
export OM_BACKUP_SSH_PRIVATE_KEY_FILE="${QA_DIR}/id_ed25519"
export OM_BACKUP_SSH_KNOWN_HOSTS_FILE="${QA_DIR}/known_hosts"
export OM_BACKUP_SSH_BAD_KNOWN_HOSTS_FILE="${QA_DIR}/known_hosts_bad"
export OM_SSH_QA_DIR="${QA_DIR}"
export OM_SSH_QA_KEEP="${KEEP}"

cd "${REPO_ROOT}"
yarn tsx "${SCRIPT_DIR}/ssh-roundtrip-qa.mts"
