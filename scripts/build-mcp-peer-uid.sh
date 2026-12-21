#!/usr/bin/env bash
# Only needed by the optional native macOS Pixso profile.
set -euo pipefail
cd "$(dirname "$0")/.."
test "$(uname -s)" = Darwin
prefix="${NODE_PREFIX:-$(node -p 'process.config.variables.node_prefix')}"
test -r "$prefix/include/node/node_api.h"
mkdir -p dist/native
/usr/bin/clang -Wall -Wextra -Werror -bundle -undefined dynamic_lookup \
  -I "$prefix/include/node" scripts/native/mcp-peer-uid.c -o dist/native/mcp-peer-uid.node
