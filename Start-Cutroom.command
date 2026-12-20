#!/bin/zsh
cd -- "${0:A:h}" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null; then
  printf '%s\n' 'Cutroom needs Node.js 22.13 or newer.'
  exit 1
fi
exec node server.mjs
