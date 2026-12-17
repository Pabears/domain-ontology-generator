#!/bin/sh
set -eu

if command -v bun >/dev/null 2>&1; then
    exec bun "$@"
fi

if [ -n "${BUN_INSTALL:-}" ] && [ -x "$BUN_INSTALL/bin/bun" ]; then
    exec "$BUN_INSTALL/bin/bun" "$@"
fi

for bun_path in "${HOME:-}/.bun/bin/bun" /opt/homebrew/bin/bun /usr/local/bin/bun; do
    if [ -x "$bun_path" ]; then
        exec "$bun_path" "$@"
    fi
done

printf '%s\n' 'DOG MCP requires Bun. Install Bun or set BUN_INSTALL to its installation directory.' >&2
exit 127
