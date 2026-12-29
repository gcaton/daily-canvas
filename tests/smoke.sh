#!/usr/bin/env bash
# Install the extension into a throwaway home and exercise it in a headless
# gnome-shell on a private session bus. Never touches the running session.
set -euo pipefail

cd "$(dirname "$0")/.."
uuid=daily-canvas@gcaton.github.com
driver=daily-canvas-smoke@test
home=$(mktemp -d "${TMPDIR:-/tmp}/daily-canvas-smoke.XXXXXX")
trap 'rm -rf "$home"' EXIT
log=$home/shell.log
exts=$home/.local/share/gnome-shell/extensions

make --no-print-directory install HOME="$home" >/dev/null
mkdir -p "$exts/$driver" "$home/run"
chmod 700 "$home/run"
cp tests/smoke/* "$exts/$driver/"

env -u DISPLAY -u WAYLAND_DISPLAY \
    HOME="$home" XDG_RUNTIME_DIR="$home/run" XDG_DATA_HOME="$home/.local/share" \
    XDG_CONFIG_HOME="$home/.config" XDG_CACHE_HOME="$home/.cache" \
    GSETTINGS_BACKEND=keyfile LOG="$log" UUID=$uuid DRIVER=$driver \
    dbus-run-session bash -c '
        gsettings set org.gnome.shell enabled-extensions "[\"$UUID\", \"$DRIVER\"]"
        gsettings set org.gnome.shell welcome-dialog-last-shown-version 99
        gnome-shell --headless --no-x11 --wayland-display daily-canvas-smoke \
            --virtual-monitor 1920x1200 &
        shell=$!
        for _ in $(seq 120); do
            sleep 0.5
            grep -q "SMOKE DONE" "$LOG" && break
            kill -0 $shell 2>/dev/null || break
        done
        kill $shell 2>/dev/null
        # A deadlocked shell ignores SIGTERM.
        sleep 1; kill -9 $shell 2>/dev/null
        wait $shell
    ' >"$log" 2>&1 || true

grep -oE 'SMOKE (PASS|FAIL).*' "$log" || true
errors=$(grep -E "JS ERROR|\[daily-canvas[^]]*\].*(failed|could not)" -A4 "$log" || true)
if [[ -n $errors ]]; then
    printf '\nErrors logged by the shell:\n%s\n' "$errors"
fi
if ! grep -q 'SMOKE DONE' "$log"; then
    echo 'smoke: the shell hung or exited before the tests finished' >&2
    tail -30 "$log" >&2
    exit 1
fi
if [[ -n $errors ]] || grep -q 'SMOKE FAIL' "$log"; then
    exit 1
fi
echo 'smoke: all passed'
