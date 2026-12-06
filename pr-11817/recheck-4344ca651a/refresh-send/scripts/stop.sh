#!/bin/bash
# Stops the server started by start.sh: its process group and any listener on :5095 whose cwd is this worktree.
W=/Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/worktrees/4be3b046-0971-4c8a-804c-720c6d113eaa
pid=$(cat /tmp/qa4be3-server.pid 2>/dev/null)
[ -n "$pid" ] && kill -TERM -- -$pid 2>/dev/null; [ -n "$pid" ] && kill -TERM $pid 2>/dev/null
for l in $(lsof -tiTCP:5095 -sTCP:LISTEN); do cwd=$(lsof -a -p $l -d cwd -Fn | grep ^n | cut -c2-); case "$cwd" in $W*) kill -TERM $l;; *) echo "foreign listener $l in $cwd left alone";; esac; done
for i in $(seq 1 20); do lsof -iTCP:5095 -sTCP:LISTEN >/dev/null || { echo stopped; exit 0; }; sleep 1; done; echo "still listening"
