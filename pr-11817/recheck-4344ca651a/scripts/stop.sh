#!/bin/bash
# Stops the server started by start.sh: its process group and any listener on :5093 whose cwd is this worktree.
W=/Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/worktrees/ed98f40f-8704-40cf-8f13-9704459a824f
pid=$(cat /tmp/qaed98-server.pid 2>/dev/null)
[ -n "$pid" ] && kill -TERM -- -$pid 2>/dev/null; [ -n "$pid" ] && kill -TERM $pid 2>/dev/null
for l in $(lsof -tiTCP:5093 -sTCP:LISTEN); do cwd=$(lsof -a -p $l -d cwd -Fn | grep ^n | cut -c2-); case "$cwd" in $W*) kill -TERM $l;; *) echo "foreign listener $l in $cwd left alone";; esac; done
for i in $(seq 1 20); do lsof -iTCP:5093 -sTCP:LISTEN >/dev/null || { echo stopped; exit 0; }; sleep 1; done; echo "still listening"
