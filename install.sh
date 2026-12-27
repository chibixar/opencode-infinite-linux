#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
XDG_DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
XDG_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}"
INSTALL_DIR="$XDG_DATA/opencode-infinite-plugin"
STATE_DIR="$XDG_CONFIG/opencode-infinite-plugin"
MODE="PSIPHON"
SKIP_MODE=0
PSIPHON_URL="https://raw.githubusercontent.com/Psiphon-Labs/psiphon-tunnel-core-binaries/master/linux/psiphon-tunnel-core-x86_64"
PSIPHON_SHA256="1bc1bffba94284562e3387e45be184ccfc9edbd753da6f9d058d4c9c167e3cfb"

while [ $# -gt 0 ]; do
  case "$1" in
    --mode)
      MODE="${2:-URNETWORK}"
      shift 2
      ;;
    --skip-mode)
      SKIP_MODE=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: ./install.sh [--mode PSIPHON|AUTO|WARP|TOR|PROXY|URNETWORK|NONE] [--skip-mode]

Builds the Rust infinite-sidecar from source, downloads the official Linux
psiphon-tunnel-core binary (SHA-256 verified), installs the OpenCode Infinite
plugin into ~/.local/share/opencode-infinite-plugin, registers it in your
OpenCode config, and sets the default egress mode (default: PSIPHON).
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

for cmd in cargo curl jq node; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: '$cmd' is required but not installed." >&2
    exit 1
  fi
done

if ! command -v opencode >/dev/null 2>&1; then
  echo "Warning: 'opencode' was not found on PATH. Install OpenCode (v2.6+) before running it." >&2
fi

echo "==> [1/4] Building infinite-sidecar (Rust release build)..."
cargo build --manifest-path "$ROOT/plugin/sidecar/Cargo.toml" --release --locked

echo "==> [2/4] Staging plugin and Psiphon core to $INSTALL_DIR..."
mkdir -p "$INSTALL_DIR/sidecar/bin"
rm -rf "$INSTALL_DIR/src" "$INSTALL_DIR/gui" "$INSTALL_DIR/agents"
cp -r "$ROOT/plugin/src" "$ROOT/plugin/gui" "$ROOT/plugin/package.json" "$ROOT/plugin/agents" "$INSTALL_DIR/"
cp "$ROOT/plugin/sidecar/target/release/infinite-sidecar" "$INSTALL_DIR/sidecar/bin/infinite-sidecar"
chmod 755 "$INSTALL_DIR/sidecar/bin/infinite-sidecar"

if [ "$(uname -m)" = "x86_64" ]; then
  PSIPHON_BIN="$INSTALL_DIR/sidecar/bin/psiphon-tunnel-core"
  if [ ! -x "$PSIPHON_BIN" ] || [ "$(sha256sum "$PSIPHON_BIN" | awk '{print $1}')" != "$PSIPHON_SHA256" ]; then
    echo "    Downloading official Linux psiphon-tunnel-core (x86_64)..."
    curl -fsSL -o "$PSIPHON_BIN.tmp" "$PSIPHON_URL"
    GOT_SHA="$(sha256sum "$PSIPHON_BIN.tmp" | awk '{print $1}')"
    if [ "$GOT_SHA" != "$PSIPHON_SHA256" ]; then
      rm -f "$PSIPHON_BIN.tmp"
      echo "Error: psiphon-tunnel-core SHA-256 mismatch (got $GOT_SHA)" >&2
      exit 1
    fi
    mv "$PSIPHON_BIN.tmp" "$PSIPHON_BIN"
    chmod 755 "$PSIPHON_BIN"
  fi
else
  echo "    Note: non-x86_64 architecture ($(uname -m)); build psiphon-tunnel-core from source or use --mode AUTO/PROXY/TOR." >&2
fi

echo "==> [3/4] Registering plugin in OpenCode config..."
OC_CFG_DIR="$XDG_CONFIG/opencode"
mkdir -p "$OC_CFG_DIR"
if [ -f "$OC_CFG_DIR/opencode.jsonc" ]; then
  OC_CFG="$OC_CFG_DIR/opencode.jsonc"
elif [ -f "$OC_CFG_DIR/opencode.json" ]; then
  OC_CFG="$OC_CFG_DIR/opencode.json"
else
  OC_CFG="$OC_CFG_DIR/opencode.jsonc"
fi

if [ -f "$OC_CFG" ] && [ ! -f "$OC_CFG.bak-opencode-infinite" ]; then
  cp "$OC_CFG" "$OC_CFG.bak-opencode-infinite"
fi

node - "$OC_CFG" "$INSTALL_DIR" <<'NODE'
const fs = require("node:fs")
const [cfgPath, pluginPath] = process.argv.slice(2)

let data = { $schema: "https://opencode.ai/config.json", plugins: [] }
if (fs.existsSync(cfgPath)) {
  const raw = fs.readFileSync(cfgPath, "utf8")
  const stripped = raw
    .replace(/^\uFEFF/, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/.*$/gm, "$1")
    .replace(/,\s*([}\]])/g, "$1")
    .trim()
  if (stripped) {
    data = JSON.parse(stripped)
  }
}

if (!Array.isArray(data.plugins)) data.plugins = []
if (!data.plugins.includes(pluginPath)) {
  data.plugins.push(pluginPath)
}
fs.writeFileSync(cfgPath, JSON.stringify(data, null, 2) + "\n", "utf8")
NODE
echo "    Registered $INSTALL_DIR in $OC_CFG"

if [ "$SKIP_MODE" = 0 ]; then
  echo "==> [4/4] Setting default mode to $MODE and verifying sidecar..."
  "$INSTALL_DIR/sidecar/bin/infinite-sidecar" >/tmp/opencode-infinite-install.log 2>&1 &
  SPID=$!
  trap 'kill "$SPID" 2>/dev/null || true' EXIT
  for _ in $(seq 1 30); do
    [ -s "$STATE_DIR/control.token" ] && break
    sleep 0.2
  done
  sleep 1
  TOK="$(tr -d '\r\n' < "$STATE_DIR/control.token")"
  curl -fsS -m 60 -X POST -H "Authorization: Bearer $TOK" "http://127.0.0.1:18130/mode?mode=$MODE" | jq '{ok,mode,ip,message}'
  # Terminate with SIGTERM instead of POST /stop, which calls cut_to_none() and resets mode to NONE.
  kill "$SPID" 2>/dev/null || true
  wait "$SPID" 2>/dev/null || true
  trap - EXIT
else
  echo "==> [4/4] Skipped initial mode setup (--skip-mode)."
fi

echo ""
echo "Done! Just run 'opencode' in your terminal."
echo "Use '/infinite status' or '/infinite new-ip' inside OpenCode anytime."
