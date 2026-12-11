#!/usr/bin/env bash
# Creates an isolated HOME with pi-one installed and the faux provider configured.
# Usage: source test/e2e/env.sh  -> exports E2E_HOME
set -e
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
export E2E_HOME=${E2E_HOME:-$(mktemp -d /tmp/pi-one-e2e.XXXX)}
mkdir -p "$E2E_HOME/.pi/agent" "$E2E_HOME/work/repo"
cat > "$E2E_HOME/.pi/agent/settings.json" <<JSON
{ "extensions": ["$REPO/test/e2e/faux-provider.ts"], "defaultProvider": "faux", "defaultModel": "m1", "lastChangelogVersion": "1.8.0" }
JSON
HOME=$E2E_HOME pi install "$REPO" >/dev/null
echo "E2E_HOME=$E2E_HOME"
