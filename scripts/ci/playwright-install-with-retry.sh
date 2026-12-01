#!/usr/bin/env bash
# Retry a Playwright browser install that failed because an Ubuntu apt mirror
# could not deliver its packages, rather than because something is broken.
#
# `playwright install --with-deps chromium` installs the browser's system
# libraries and fonts through apt. GitHub-hosted and Blacksmith runners fetch
# them from archive/security.ubuntu.com, and those mirrors intermittently time
# out ("Could not wait for server fd", "Connection timed out", "Unable to fetch
# some archives, maybe run apt update or try with --fix-missing?"). Playwright
# then reports "Failed to install browsers" and the job dies before a single
# test runs. Re-running the same commit passes.
#
# The retry is deliberately narrow, like yarn-retry-on-install-crash.sh: only
# output carrying an apt fetch-failure signature is retried, and any other
# failure exits immediately with the original code so real errors surface fast.
# Before each retry the apt package lists are refreshed (best effort), which is
# what apt itself suggests and what clears a stale or half-fetched index.
#
# Usage: playwright-install-with-retry.sh <command> [args...]
#   e.g. playwright-install-with-retry.sh npx playwright install --with-deps chromium
# Tunables (env): PLAYWRIGHT_INSTALL_MAX_ATTEMPTS (default 3),
#   PLAYWRIGHT_INSTALL_RETRY_SLEEP (default 15s),
#   PLAYWRIGHT_INSTALL_SKIP_APT_REFRESH=1 to skip the apt refresh (tests).
set -uo pipefail

integer_at_least_or_default() {
  case "$1" in
    ''|*[!0-9]*) echo "$2" ;;
    *) if [ "$1" -ge "$3" ]; then echo "$1"; else echo "$2"; fi ;;
  esac
}

MAX_ATTEMPTS="$(integer_at_least_or_default "${PLAYWRIGHT_INSTALL_MAX_ATTEMPTS:-}" 3 1)"
SLEEP_SECONDS="$(integer_at_least_or_default "${PLAYWRIGHT_INSTALL_RETRY_SLEEP:-}" 15 0)"
SKIP_APT_REFRESH="${PLAYWRIGHT_INSTALL_SKIP_APT_REFRESH:-0}"

APT_FETCH_FAILURE_PATTERN='Unable to fetch some archives|E: Failed to fetch|Could not wait for server fd|Temporary failure resolving|Could not connect to|Connection timed out \[IP:|Unable to connect to'

if [ "$#" -eq 0 ]; then
  echo "::error::playwright-install-with-retry.sh requires a command to run" >&2
  exit 2
fi

refresh_apt_lists() {
  if [ "$SKIP_APT_REFRESH" = "1" ]; then
    return 0
  fi
  if command -v sudo >/dev/null 2>&1; then
    sudo apt-get update -o Acquire::Retries=3 || echo "apt-get update failed; retrying the install anyway."
  else
    apt-get update -o Acquire::Retries=3 || echo "apt-get update failed; retrying the install anyway."
  fi
}

log="$(mktemp)"
trap 'rm -f "$log"' EXIT

attempt=1
while :; do
  "$@" 2>&1 | tee "$log"
  code="${PIPESTATUS[0]}"

  if [ "$code" -eq 0 ]; then
    exit 0
  fi

  if ! grep -qE "$APT_FETCH_FAILURE_PATTERN" "$log"; then
    echo "::error::\`$*\` failed (exit ${code}) without an apt mirror fetch failure; not retrying." >&2
    exit "$code"
  fi

  if [ "$attempt" -ge "$MAX_ATTEMPTS" ]; then
    echo "::error::\`$*\` could not fetch apt packages ${MAX_ATTEMPTS} times in a row; giving up. The Ubuntu mirrors may be down for longer than a transient blip." >&2
    exit "$code"
  fi

  echo "apt mirror fetch failed — attempt ${attempt}/${MAX_ATTEMPTS}; refreshing package lists and retrying in ${SLEEP_SECONDS}s..."
  attempt=$((attempt + 1))
  sleep "$SLEEP_SECONDS"
  refresh_apt_lists
done
