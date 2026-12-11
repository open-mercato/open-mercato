#!/usr/bin/env bash
# Packs and unpacks the Next.js build (apps/mercato/.mercato/next) that the CI prepare job hands
# to the integration jobs as the `app-build` artifact.
#   pack:   writes app-build.tar.zst (zstd, all cores) or app-build.tar.gz when zstd is missing.
#           The Next build cache (cache/) and build traces (trace, trace-build) are left out:
#           `next start` reads neither, and the cache is the bulk of the directory.
#   unpack: extracts whichever archive is present into apps/mercato/.
set -euo pipefail

mode="${1:-}"
app_dir=apps/mercato

case "$mode" in
  pack)
    rm -f app-build.tar.zst app-build.tar.gz
    excludes=(--exclude=.mercato/next/cache --exclude=.mercato/next/trace --exclude=.mercato/next/trace-build)
    if command -v zstd >/dev/null 2>&1; then
      tar "${excludes[@]}" -C "$app_dir" -cf - .mercato/next | zstd -T0 -3 -q -o app-build.tar.zst
      ls -l app-build.tar.zst
    else
      tar "${excludes[@]}" -czf app-build.tar.gz -C "$app_dir" .mercato/next
      ls -l app-build.tar.gz
    fi
    ;;
  unpack)
    if [ -f app-build.tar.zst ]; then
      zstd -d -T0 -q -c app-build.tar.zst | tar -xf - -C "$app_dir"
    elif [ -f app-build.tar.gz ]; then
      tar -xzf app-build.tar.gz -C "$app_dir"
    else
      echo "::error::app-build archive not found (expected app-build.tar.zst or app-build.tar.gz)"
      exit 1
    fi
    test -d "$app_dir/.mercato/next"
    ;;
  *)
    echo "Usage: $0 pack|unpack" >&2
    exit 2
    ;;
esac
