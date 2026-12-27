# AGENTS.md — Architecture, Invariants & Debugging Guide

This document is for AI agents and developers debugging or modifying `opencode-infinite-linux`.

---

## 1. System Architecture & File Paths

### Installed runtime layout on Linux
- **Plugin directory:** `~/.local/share/opencode-infinite-plugin/`
  - `src/index.ts` — OpenCode server plugin entry (`retry` hook, `session.execution.failed` auto-resume, `/infinite` commands)
  - `src/sidecar.ts` — manages `infinite-sidecar` lifecycle, `/env` sync, and **`installFetchProxy()`**
  - `src/egress-identity.ts` — `model.request` & `http.request` hooks for `ses_*` hashing and `prompt_cache_key` rewriting
  - `src/control.ts` — reads 64-hex Bearer token from `control.token`
  - `sidecar/bin/infinite-sidecar` — compiled Rust binary (`plugin/sidecar`)
  - `sidecar/bin/psiphon-tunnel-core` — official Linux x86_64 Psiphon core (SHA-256 verified by `install.sh`)
- **OpenCode config:** `~/.config/opencode/opencode.jsonc` (contains `"plugins": ["/home/<user>/.local/share/opencode-infinite-plugin"]`)
- **Sidecar state:** `~/.config/opencode-infinite-plugin/`
  - `control.token` — 32-byte hex Bearer token for `127.0.0.1:18130` (`chmod 600`)
  - `infinite.json` — persisted mode (`URNETWORK`, `AUTO`, etc.), options, `urnProxy`, `urnClient`
  - `infinite-history.json` — recent exit IP rotations
  - `infinite-tokens.json` — token usage reconciled from `opencode.db`
- **Egress epoch file:** `~/.local/state/opencode-infinite/egress-epoch`
  - Written by `infinite-core` (`engine/mod.rs`) on every exit IP change; read by `egress-identity.ts` (`readIpEpoch()`).
- **OpenCode logs:** `~/.local/share/opencode/log/opencode.log`
- **Ports (loopback only):**
  - `127.0.0.1:18120` — HTTP forward-proxy gate (upstream swapped live on rotation; `drop_gate_tunnels()` cuts stale keep-alive sockets)
  - `127.0.0.1:18130` — HTTP JSON control API (requires `Authorization: Bearer <control.token>`)

---

## 2. Critical Invariants (Do Not Break)

These were discovered and fixed during live Linux debugging:

1. **Stock Linux `opencode` (Bun) ignores `HTTP_PROXY` / `HTTPS_PROXY`:**
   - Verified via local TCP listener: Bun's `fetch()` in stock `@opencode/cli` does **not** connect to `HTTPS_PROXY` unless `{ proxy }` is passed explicitly.
   - `installFetchProxy()` in `plugin/src/sidecar.ts` wraps `globalThis.fetch` (idempotently via `Symbol.for("opencode.infinite.fetchProxy")`) and passes `{ proxy }` natively for all non-loopback `http://`/`https://` URLs.
   - Loopback hosts (`127.0.0.1`, `localhost`, `::1`) MUST bypass the proxy so control API calls (`127.0.0.1:18130`) and local OpenCode RPC never loop through the gate.

2. **Gateway validates `ses_` session ID format strictly:**
   - Valid format: `ses_` + 12 lowercase hex chars encoding inverted timestamp `~(Date.now() * 0x1000n + counter)` + 14 chars from Base62 (`0-9A-Za-z`).
   - **Never** emit `ses_` + 64 hex chars on retry—OpenCode's gateway flags it as a spoofed ID and immediately returns `Free usage limit reached`.
   - Always mint retried session IDs and `prompt_cache_key` values using `hashSessionId()` from `plugin/src/egress-identity.ts`.

3. **Rotate `x-opencode-project` and `prompt_cache_key` on retries:**
   - Running OpenCode in a non-git directory (like `$HOME`) sends `x-opencode-project: global`, which is shared and rate-limited by the gateway.
   - `stampHeaders()` in `sidecar.ts` hashes `x-opencode-project` to a valid 40-char lowercase hex SHA-256 prefix keyed by `(origProject, runSalt, rotateSeq)`.
   - `rewriteReplayBody()` rewrites `"prompt_cache_key"` in replayed JSON bodies (<= 8 MB) on `attempt > 0`.

4. **Single-flight rotation + dead-peer recovery in `installFetchProxy()`:**
   - Concurrent `429` / `402` / limit-body responses share one `inFlightRotate` promise (`POST /rotate`) with a 3s cooldown (`FETCH_ROTATE_COOLDOWN_MS`) so parallel subagents don't trigger redundant rotations.
   - Network/socket errors (e.g., `drop_gate_tunnels()` or a URnetwork residential peer going offline) and `502`/`503`/`504` from `127.0.0.1:18120` also trigger `rotateShared()` and replay (up to `FETCH_MAX_RETRIES = 6`).
   - Successful `2xx` responses MUST be returned immediately without cloning or buffering (preserves SSE streaming).

5. **Never call `POST /stop` in `install.sh` after setting mode:**
   - In `plugin/sidecar/src/main.rs`, `POST /stop` calls `infinite_core::engine::cut_to_none()`, which overwrites `infinite.json` with `"mode": "NONE"`.
   - `install.sh` MUST terminate its temporary setup sidecar with `SIGTERM` (`kill "$SPID"`) so the configured mode (`PSIPHON`) stays persisted.

7. **URnetwork free hosted proxies deprecated (Dec 26, 2026):**
   - `api.bringyour.com` now returns `upgrade_required: true, reason: "proxy_pro_required"` for anonymous/free accounts. Default mode is `PSIPHON` (31 countries, `psiphon-tunnel-core` in `sidecar/bin/`).

6. **Persistent `opencode serve --service` caching:**
   - OpenCode `v2.6+` keeps a background `opencode serve --service` running across CLI invocations.
   - Any edit to `~/.local/share/opencode-infinite-plugin/src/*.ts` requires `pkill -f "opencode serve"` to reload.

---

## 3. Live Debugging Playbook

### Check running processes & sidecar state
```sh
ps -ef | grep -E 'opencode|infinite-sidecar' | grep -v grep
```

### Query sidecar control API (`/status`, `/env`, `/diagnostics`)
```sh
TOK=$(tr -d '\r\n' < ~/.config/opencode-infinite-plugin/control.token)
curl -fsS -H "Authorization: Bearer $TOK" http://127.0.0.1:18130/status | jq .
curl -fsS -H "Authorization: Bearer $TOK" http://127.0.0.1:18130/diagnostics | jq -r '.result'
cat ~/.config/opencode-infinite-plugin/infinite-history.json | jq '.[-10:]'
```

### Verify the local gate proxy (`127.0.0.1:18120`) directly
```sh
curl -s -m 10 -x http://127.0.0.1:18120 https://cloudflare.com/cdn-cgi/trace | grep -E '^(ip|loc)='
curl -s -o /dev/null -w 'http=%{http_code} time=%{time_total}s\n' -m 8 -x http://127.0.0.1:18120 https://opencode.ai/
```
- If `http=000`, the current URnetwork peer is dead; force a rotation:
  ```sh
  curl -fsS -m 45 -X POST -H "Authorization: Bearer $TOK" http://127.0.0.1:18130/rotate | jq .
  ```

### Verify `opencode serve` is actually routing through `127.0.0.1:18120`
```sh
ss -tnp | grep -E '18120|infinite-sideca'
```
You should see `ESTAB` sockets on `127.0.0.1:18120` alongside `infinite-sidecar`'s outbound connection to `by-*-edge-*.bringyour.com:*` (or the active upstream).

### Isolated end-to-end smoke test (bypasses running `opencode serve`)
```sh
timeout 60 opencode --standalone run -m opencode/deepseek-v4.1-flash-free "reply with just OK"
```

### Inspect recent OpenCode server errors
```sh
tail -n 50 ~/.local/share/opencode/log/opencode.log | grep -iE 'plugin|infinite|limit|error'
```

### Rebuild sidecar after Rust edits
```sh
cargo build --manifest-path plugin/sidecar/Cargo.toml --release --locked
cp plugin/sidecar/target/release/infinite-sidecar ~/.local/share/opencode-infinite-plugin/sidecar/bin/infinite-sidecar
pkill -f "opencode serve"
```
