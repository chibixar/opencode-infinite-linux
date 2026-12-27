# OpenCode Infinite — Linux Terminal Plugin Setup

A source-built Linux setup for the **OpenCode Infinite** plugin (`infinite-sidecar` + `egress-identity` + Bun `fetch` proxy/retry shim) that runs **invisibly in the background** whenever you launch normal `opencode` in your terminal.

> **For AI coding agents & maintainers:** See [AGENTS.md](AGENTS.md) for architecture invariants, Linux-specific fixes, and exact diagnostic commands.

---

## Key Features

- **Invisible & on-demand:** Starts `infinite-sidecar` automatically when `opencode` runs and stops it on exit—no desktop window, no root daemon, no `sudo`.
- **Isolated to OpenCode only:** Routes only OpenCode's outbound API requests through a loopback forward-proxy gate (`http://127.0.0.1:18120`). Leaves Hiddify, system proxies, browsers, and all other apps untouched.
- **Fixes Linux CLI proxy routing:** Stock Linux `opencode` (Bun) ignores `HTTP_PROXY` / `HTTPS_PROXY` env vars. This repo patches `plugin/src/sidecar.ts` to wrap `globalThis.fetch` and pass `{ proxy }` natively to Bun's `fetch()`.
- **Transparent `fetch`-level rotation & retry:** Intercepts `429` / `402` / `Free usage limit reached` responses and dead-peer errors (`502`/`503`/`504`/socket drops) *before* OpenCode sees them, deduplicates concurrent rotations across parallel subagents, rotates session/project/cache-key identity, and replays up to 6 times.
- **Zero auto-updates:** Built locally from source with Cargo (`--release --locked`); no background self-updater.

---

## How It Works (Network Architecture)

```text
opencode (terminal TUI / opencode serve)
  │  plugin/src/sidecar.ts wraps globalThis.fetch({ proxy: "http://127.0.0.1:18120" })
  │  plugin/src/egress-identity.ts + sidecar.ts rotate ses_*, x-opencode-project, prompt_cache_key
  ▼
127.0.0.1:18120  (infinite-sidecar Rust forward-proxy gate)
127.0.0.1:18130  (loopback control API, Bearer token in ~/.config/opencode-infinite-plugin/control.token)
  ▼
Active egress mode:
  • PSIPHON    — default: official Psiphon tunnel core (31 regions, loopback HTTP proxy, no root/daemon)
  • AUTO       — automatically rotates across Psiphon, public proxies, Tor, WARP, etc.
  • PROXY      — your own HTTP proxy list or rotating proxy endpoint
  • SOCKS      — your own SOCKS5 servers via built-in local bridge
  • WARP / TOR — optional Cloudflare WARP or loopback Tor
  • URNETWORK  — paid UR Pro only (free anonymous hosted proxies were removed Dec 26, 2026)
  ▼
opencode.ai:443  (end-to-end verified HTTPS/TLS — proxies cannot read prompts, code, or tokens)
```

### Interaction with Hiddify / System VPNs
- **Hiddify in System Proxy mode:** OpenCode talks only to `127.0.0.1:18120`, and `infinite-sidecar` strips `HTTP_PROXY`/`HTTPS_PROXY` for its own outbound tunnels. Other apps stay on Hiddify untouched.
- **Hiddify in TUN mode:** Other apps stay on Hiddify untouched; OpenCode's upstream tunnel rides through Hiddify's TUN and exits from `infinite-sidecar`'s chosen exit IP.

---

## Prerequisites

- **Linux x86_64 / arm64**
- **Rust toolchain** (`rustc` / `cargo` supporting Rust 2024 edition, i.e. Rust `1.85+`)
- **`node`**, **`curl`**, **`jq`**
- **OpenCode CLI `v2.6+`** *(older `1.x` versions lack the required plugin hooks and gateway formatting)*

**Fedora:**
```sh
sudo dnf install -y rust cargo nodejs curl jq
```

**Ubuntu / Debian:**
```sh
sudo apt update && sudo apt install -y cargo rustc nodejs curl jq
```

---

## 1. Install or Upgrade OpenCode

OpenCode itself is **not** bundled in this repository. Install or upgrade it first:

```sh
# Fresh install
curl -fsSL https://opencode.ai/install | bash

# Or upgrade an existing install to v2.6+
opencode upgrade
opencode --version
```

---

## 2. Install This Plugin

```sh
git clone https://github.com/chibixar/opencode-infinite-linux.git
cd opencode-infinite-linux
./install.sh
```

What `./install.sh` does:
1. Compiles `plugin/sidecar` (`cargo build --release --locked`).
2. Downloads the official Linux `psiphon-tunnel-core` binary (SHA-256 verified) and installs the plugin + `infinite-sidecar` into `~/.local/share/opencode-infinite-plugin`.
3. Safely registers `~/.local/share/opencode-infinite-plugin` in `~/.config/opencode/opencode.jsonc` (preserving existing settings and creating a one-time `.bak-opencode-infinite` backup).
4. Configures the initial egress mode (`PSIPHON` by default) and verifies a live exit IP.

Options:
```sh
./install.sh --mode AUTO       # start in AUTO mode instead of PSIPHON
./install.sh --skip-mode       # install without provisioning an initial exit IP
```

If OpenCode's background service was already running before install or update, restart it once:
```sh
pkill -f "opencode serve"
```

---

## 3. Usage

Run OpenCode normally in any project folder:
```sh
opencode
```

### Slash commands inside OpenCode
| Command | Action |
|---|---|
| `/infinite status` | Show active mode, exit IP, gate port, and burn count |
| `/infinite new-ip` | Rotate immediately to a fresh exit IP |
| `/infinite psiphon` | Switch to Psiphon (31-region rotating tunnel, default) |
| `/infinite auto` | Switch to AUTO mode (falls back across available routes) |
| `/infinite proxy` | Switch to custom/public HTTP proxy mode |
| `/infinite urnetwork` | Switch to URnetwork (requires paid UR Pro since Dec 26, 2026) |
| `/infinite off` | Direct connection (bypass proxy) |
| `/infinite forget` | Clear burned exit IP history |
| `/infinite diagnostics` | Show recent rotation/engine logs |

---

## Troubleshooting & Practical Limits

- **Still hitting `Free usage limit reached` on every prompt in a long chat?**
  Large uncompacted sessions (e.g. `> 50k–100k` tokens) can exceed a single fresh IP's entire free-tier allowance on one request, causing every new IP to refuse immediately. Run `/compact` early (around `20k–40k` tokens) or start a clean chat with `/new`.
- **URnetwork returns `proxy_pro_required` / `403 Forbidden`:**
  URnetwork moved hosted HTTP proxies to paid UR Pro on December 26, 2026. Switch to `/infinite psiphon` (default) or `/infinite auto`, or use `/infinite proxy` with your own proxy.
- **Parallel subagents:**
  Although `fetch`-level retry deduplicates concurrent rotations, spawning 10+ parallel subagents at once can quickly exhaust a single exit IP. Prefer sequential work or 1–2 subagents at a time on the free tier.
- **Changes not taking effect after updating plugin files:**
  OpenCode runs a persistent `opencode serve --service` background process. Restart it with `pkill -f "opencode serve"` before launching `opencode`.

---

## Uninstall

```sh
./uninstall.sh          # unregister plugin & remove ~/.local/share/opencode-infinite-plugin
./uninstall.sh --purge  # also remove ~/.config/opencode-infinite-plugin state
```

---

## Credits & License

Plugin and Rust `infinite-core` / `infinite-tokens` engine are sourced from [jekooo/opencode-infinite](https://gitlab.com/jekooo/opencode-infinite), adapted with Linux CLI Bun `fetch` proxy routing, transparent `fetch`-level retry, and a Linux source installer.

Licensed under **GPL-3.0-only** — see [LICENSE](LICENSE).
