#!/usr/bin/env bash
# Drive pi inside a detached tmux session for TUI spikes and e2e checks.
# Usage: spikes/tui.sh start "<pi args>" | send "<text>" | keys <key> | cap | stop
S=pi-one-tui
case "$1" in
  start) tmux kill-session -t $S 2>/dev/null; tmux new-session -d -s $S -x 140 -y 45 "$2"; sleep "${3:-4}";;
  send) tmux send-keys -t $S -l "$2"; sleep 0.3; tmux send-keys -t $S Enter; sleep "${3:-2}";;
  keys) tmux send-keys -t $S "$2"; sleep "${3:-1}";;
  cap) tmux capture-pane -p -t $S | sed -e '/^\s*$/d' | tail -n "${2:-40}";;
  stop) tmux kill-session -t $S 2>/dev/null;;
esac
