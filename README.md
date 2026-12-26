# OpenCode Infinite — Linux Terminal Plugin Setup

A clean, source-built Linux setup for the **OpenCode Infinite** plugin (`infinite-sidecar` + `egress-identity` hooks) that runs **completely in the background** whenever you launch normal `opencode` in your terminal.

- **Invisible & on-demand:** Starts `infinite-sidecar` automatically when you run `opencode`, and stops it when you exit—no desktop window, no system daemon, no `sudo`.
- **Isolated to OpenCode only:** Routes only OpenCode through its local forward-proxy gate (`http://127.0.0.1:18120`), leaving Hiddify, system proxies, and all other apps untouched.
- **Residential exits out of the box:** Defaults to **URnetwork** (anonymous residential HTTP proxies via `api.bringyour.com`—no account, email, or binary needed). Also supports `AUTO`, `WARP`, `TOR`, `PROXY`, and `SOCKS`.
- **Session identity rotation:** Rewrites `x-opencode-session-id`, `x-session-affinity`, and `prompt_cache_key` in sync with each new IP so the gateway doesn't correlate sessions across exits.
- **No auto-updates:** Built from source on your machine with no background self-updater.

---

## Prerequisites

- **Linux x86_64 / arm64**
- **Rust toolchain** (`cargo` / `rustc` with Rust 2024 edition support, i.e. Rust 1.85+)
- **`node`**, **`curl`**, **`jq`**
- **OpenCode CLI `v2.6+`** (older versions like `1.18.x` ignore `HTTPS_PROXY` and lack the plugin hooks)

On Fedora:
```sh
sudo dnf install -y rust cargo nodejs curl jq
```

On Ubuntu / Debian:
```sh
sudo apt update && sudo apt install -y cargo rustc nodejs curl jq
```

---

## 1. Install or Upgrade OpenCode

If you don't have OpenCode installed yet:
```sh
curl -fsSL https://opencode.ai/install | bash
```

If you already have OpenCode installed (make sure you are on `v2.6+`):
```sh
opencode upgrade
opencode --version
```

---

## 2. Install This Plugin

Clone this repository and run `./install.sh`:

```sh
git clone https://github.com/chibixar/opencode-infinite-linux.git
cd opencode-infinite-linux
./install.sh
```

What `./install.sh` does:
1. Compiles `plugin/sidecar` (`cargo build --release --locked`).
2. Installs the plugin and compiled `infinite-sidecar` binary into `~/.local/share/opencode-infinite-plugin`.
3. Registers the plugin path in `~/.config/opencode/opencode.jsonc` (creating a one-time backup `.bak-opencode-infinite`).
4. Sets the default egress mode to `URNETWORK` and verifies a live exit IP.

Optional flags:
```sh
./install.sh --mode AUTO       # use AUTO instead of URNETWORK
./install.sh --skip-mode       # install without testing/setting initial mode
```

---

## 3. Usage

Just run OpenCode normally in any project folder:

```sh
opencode
```

The plugin loads automatically, starts `infinite-sidecar` in the background, rotates on `provider.free-limit`, and shuts down cleanly when you exit.

### Slash commands inside OpenCode
- `/infinite status` — show active mode, exit IP, gate port, and burn count
- `/infinite new-ip` — rotate to a fresh exit IP immediately
- `/infinite urnetwork` — switch to URnetwork residential proxies
- `/infinite auto` — switch to AUTO mode
- `/infinite off` — direct connection (bypass proxy)
- `/infinite forget` — clear burned IP history

---

## Uninstall

```sh
./uninstall.sh          # unregister plugin & remove installed files
./uninstall.sh --purge  # also remove ~/.config/opencode-infinite-plugin state
```

---

## Credits & License

Plugin and Rust `infinite-core` / `infinite-tokens` engine are sourced from [jekooo/opencode-infinite](https://gitlab.com/jekooo/opencode-infinite).

Licensed under **GPL-3.0-only** — see [LICENSE](LICENSE).
