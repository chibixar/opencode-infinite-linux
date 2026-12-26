#!/usr/bin/env bash
set -euo pipefail

XDG_DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
XDG_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}"
INSTALL_DIR="$XDG_DATA/opencode-infinite-plugin"
STATE_DIR="$XDG_CONFIG/opencode-infinite-plugin"
PURGE=0

if [ "${1:-}" = "--purge" ]; then
  PURGE=1
fi

for cfg in "$XDG_CONFIG/opencode/opencode.jsonc" "$XDG_CONFIG/opencode/opencode.json"; do
  [ -f "$cfg" ] || continue
  node - "$cfg" "$INSTALL_DIR" <<'NODE'
const fs = require("node:fs")
const [cfgPath, pluginPath] = process.argv.slice(2)
const raw = fs.readFileSync(cfgPath, "utf8")
const stripped = raw
  .replace(/^\uFEFF/, "")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/(^|[^:\\])\/\/.*$/gm, "$1")
  .replace(/,\s*([}\]])/g, "$1")
  .trim()
if (!stripped) process.exit(0)
const data = JSON.parse(stripped)
if (Array.isArray(data.plugins)) {
  data.plugins = data.plugins.filter((p) => p !== pluginPath)
  if (data.plugins.length === 0) delete data.plugins
  fs.writeFileSync(cfgPath, JSON.stringify(data, null, 2) + "\n", "utf8")
}
NODE
  echo "Removed plugin entry from $cfg"
done

rm -rf "$INSTALL_DIR"
echo "Removed $INSTALL_DIR"

if [ "$PURGE" = 1 ]; then
  rm -rf "$STATE_DIR"
  echo "Removed state directory $STATE_DIR"
else
  echo "Kept state directory $STATE_DIR (pass --purge to delete it too)."
fi
