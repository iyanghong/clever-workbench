#!/bin/sh
set -eu
test "$CWB_E2E_MODE" = isolated && test "$PWD" = /workbench || exit 1
# Select the session's own Secret Service only in this disposable project copy.
npm pkg set main=scripts/e2e/virtual-main.cjs
XDG_RUNTIME_DIR=$(mktemp -d)
export XDG_RUNTIME_DIR XDG_CURRENT_DESKTOP=GNOME
head -c 24 /dev/urandom | base64 | gnome-keyring-daemon --unlock --components=secrets
exec xvfb-run -a -s "-screen 0 1600x1000x24 -nolisten tcp" \
  node_modules/.bin/playwright test "$@" --output=/workbench/test-results
