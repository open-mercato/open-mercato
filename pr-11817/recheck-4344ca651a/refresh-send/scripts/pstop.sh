#!/bin/bash
# Usage: pstop.sh <name>... — stops the process group started by proc.sh
for N in "$@"; do p=$(cat /tmp/qa4be3-$N.pid 2>/dev/null); [ -n "$p" ] && kill -TERM -- -$p 2>/dev/null; sleep 1; [ -n "$p" ] && ps -p $p >/dev/null && kill -KILL -- -$p 2>/dev/null; echo "$N ($p) stopped"; done
