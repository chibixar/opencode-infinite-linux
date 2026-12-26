import { spawn, type ChildProcess } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { controlHeaders } from "./control"
import { hashSessionId, readIpEpoch } from "./egress-identity"

const CONTROL = "http://127.0.0.1:18130"

// The sidecar writes `control.token` before it binds the port, so a live sidecar always has one.
// A missing file means the sidecar is not up yet; the empty header makes that request fail fast
// instead of throwing out of the watchdog.
function auth(): Record<string, string> {
  try {
    return controlHeaders()
  } catch {
    return {}
  }
}

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, "..")
const exe = process.platform === "win32" ? "infinite-sidecar.exe" : "infinite-sidecar"

export type Mode =
  | "AUTO"
  | "WARP"
  | "TOR"
  | "PROXY"
  | "SOCKS"
  | "MULLVAD"
  | "WINDSCRIBE"
  | "PSIPHON"
  | "LANTERN"
  | "URNETWORK"
  | "NONE"

export type EngineOptions = {
  auto: boolean
  country: string
  custom: string
  attempts: number
  rotateUrl: string
  vpnLocations: string
  socks: string
  warpEngine: string
  burned: number
  autoRoute: boolean
  warpStable: boolean
  failClosed: boolean
  chainProxiesViaWarp: boolean
  rotateForever: boolean
  autoResumeGoal: boolean
}

export type Status = {
  ok: boolean
  mode: Mode | string
  active: string
  proxy: string | null
  ip: string
  burned: number
  rotating: boolean
  recovering: boolean
  warp: boolean
  warp_direct: boolean
  tor: boolean
  routes?: {
    wireproxy?: boolean
    tor?: boolean
    psiphon?: boolean
    lantern?: boolean
    mullvad?: boolean
    windscribe?: boolean
  }
  gate: string
  control: string
  options: EngineOptions
  message: string
  attempt: number | null
  budget: number | null
  forever: boolean
  statusIp: string | null
  stopped?: boolean
  stopGeneration?: number
  instanceId?: string
}

export type RotateResult = {
  ok: boolean
  proxy?: string
  ip?: string
  tried?: number
  message: string
  stopped?: boolean
  stopGeneration?: number
  instanceId?: string
}

export type AgentsState = {
  ok: boolean
  enabled: boolean
  custom: boolean
  active: string
  content: string
  file?: string
  presets: { id: string; name: string; content?: string }[]
  bundled: { id: string; name: string; content?: string }[]
  note?: string | null
}

export type LimitEvent = {
  at: number
  sessionID: string
  kind: string
  recoveredAt: number | null
  recoveryMs: number | null
  reason?: string
}

export type Dashboard = {
  ok: boolean
  allTime?: Record<string, number>
  ip?: string
  ipTokens?: Record<string, number>
  ipCount?: number
  limitEvents?: LimitEvent[]
  openLimitEvents?: number
  latestRecoveryMs?: number | null
  avgRecoveryMs?: number | null
  perExit?: { ip: string; ok: number; total: number; successRate: number }[]
}

const ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_INFINITE_AUTO_JB_FILE",
  "OPENCODE_DISABLE_CHANNEL_DB",
  "OPENCODE_INFINITE_FREE_RETRY",
  "OPENCODE_INFINITE_FREE_FALLBACK",
  "OPENCODE_NATIVE_DIR",
] as const

const ENV_TIMEOUT_MS = 3_000
// Windows treats environment names case-insensitively; touching both HTTP_PROXY and http_proxy
// there would record the already-applied value as the second key's baseline and defeat clearEnv.
const WINDOWS_ENV = process.platform === "win32"

const FETCH_PROXY_INSTALLED = Symbol.for("opencode.infinite.fetchProxy")
const FETCH_LIMIT_RE =
  /(free.*usage|usage.*limit|free.*limit|limit.*reached|reached.*limit|quota.*exceeded|too many requests|payment required)/i
const FETCH_SESSION_HEADERS = [
  "x-opencode-session-id",
  "x-opencode-session",
  "x-session-affinity",
  "x-session-id",
]
const FETCH_MAX_RETRIES = 6
const FETCH_ROTATE_COOLDOWN_MS = 3_000

function installFetchProxy(): void {
  const g = globalThis as Record<PropertyKey, unknown>
  if (g[FETCH_PROXY_INSTALLED] || typeof globalThis.fetch !== "function") return
  g[FETCH_PROXY_INSTALLED] = true
  const origFetch = globalThis.fetch.bind(globalThis)

  let inFlightRotate: Promise<boolean> | null = null
  let lastRotateAt = 0
  let rotateSeq = 0
  const runSalt = createHash("sha256").update(`${process.pid}:${Date.now()}:${Math.random()}`).digest("hex").slice(0, 16)

  const rotateShared = (startedAt: number): Promise<boolean> => {
    // If another concurrent request already rotated after this request started, just reuse it.
    if (lastRotateAt > startedAt && Date.now() - lastRotateAt < FETCH_ROTATE_COOLDOWN_MS) {
      return Promise.resolve(true)
    }
    if (inFlightRotate) return inFlightRotate
    inFlightRotate = (async () => {
      try {
        const res = await origFetch(`${CONTROL}/rotate`, {
          method: "POST",
          headers: auth(),
          signal: AbortSignal.timeout(45_000),
        })
        if (!res.ok) return false
        const body = (await res.json().catch(() => null)) as { ok?: boolean } | null
        if (body?.ok) {
          rotateSeq += 1
          lastRotateAt = Date.now()
          return true
        }
        return false
      } catch {
        return false
      } finally {
        inFlightRotate = null
      }
    })()
    return inFlightRotate
  }

  const isLimitResponse = async (res: Response): Promise<boolean> => {
    if (res.status >= 200 && res.status < 300) return false
    if (res.status === 429 || res.status === 402) return true
    if (res.status < 400 || res.status >= 500) return false
    try {
      const text = (await res.clone().text()).slice(0, 4096)
      return FETCH_LIMIT_RE.test(text)
    } catch {
      return false
    }
  }

  const stampHeaders = (baseHeaders: Headers, seq: number, rehashSession: boolean): Headers => {
    const out = new Headers(baseHeaders)
    const proj = out.get("x-opencode-project")
    if (proj) {
      out.set("x-opencode-project", createHash("sha256").update(`${proj}\u0000${runSalt}\u0000${seq}`).digest("hex").slice(0, 40))
    }
    if (rehashSession) {
      const epoch = readIpEpoch()
      const mintedMap = new Map<string, string>()
      for (const name of FETCH_SESSION_HEADERS) {
        const val = out.get(name)
        if (!val) continue
        let next = mintedMap.get(val)
        if (!next) {
          next = hashSessionId(val, runSalt, epoch, seq)
          mintedMap.set(val, next)
        }
        out.set(name, next)
      }
    }
    return out
  }

  const rewriteReplayBody = (
    body: BodyInit | null | undefined,
    headers: Headers,
    seq: number,
  ): BodyInit | null | undefined => {
    if (!body) return body
    const ct = (headers.get("content-type") || "").toLowerCase()
    if (!ct.includes("application/json")) return body
    let text: string | null = null
    if (typeof body === "string") {
      if (body.length <= 8 * 1024 * 1024) text = body
    } else if (body instanceof ArrayBuffer) {
      if (body.byteLength <= 8 * 1024 * 1024) text = new TextDecoder().decode(body)
    } else if (ArrayBuffer.isView(body)) {
      if (body.byteLength <= 8 * 1024 * 1024) text = new TextDecoder().decode(body)
    }
    if (!text || !text.includes("prompt_cache_key")) return body
    const epoch = readIpEpoch()
    const rewritten = text.replace(/"prompt_cache_key"\s*:\s*"([^"]+)"/g, (_m, val: string) => {
      const next = hashSessionId(val, runSalt, epoch, seq)
      return `"prompt_cache_key":"${next}"`
    })
    return rewritten === text ? body : rewritten
  }

  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy
    if (!proxy || (init && typeof init === "object" && "proxy" in init)) {
      return origFetch(input, init)
    }
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) {
      return origFetch(input, init)
    }
    let host = ""
    try {
      host = new URL(rawUrl).hostname.toLowerCase()
    } catch {
      return origFetch(input, init)
    }
    if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") {
      return origFetch(input, init)
    }

    // Prepare a replayable snapshot if possible (POST/PUT with non-streaming body).
    const reqObj = input instanceof Request ? input : null
    const method = (init?.method ?? reqObj?.method ?? "GET").toUpperCase()
    const baseHeaders = new Headers(init?.headers ?? reqObj?.headers ?? undefined)
    let replayBody: BodyInit | null | undefined = init?.body
    let canReplay = true
    if (replayBody === undefined && reqObj && method !== "GET" && method !== "HEAD") {
      try {
        replayBody = await reqObj.clone().arrayBuffer()
      } catch {
        canReplay = false
      }
    } else if (replayBody instanceof ReadableStream) {
      canReplay = false
    }

    const doAttempt = (attempt: number): Promise<Response> => {
      const currentProxy =
        process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy || proxy
      if (attempt === 0 && !canReplay) {
        return origFetch(input, { ...(init ?? {}), proxy: currentProxy } as Parameters<typeof fetch>[1])
      }
      const seq = rotateSeq + attempt
      const headers = stampHeaders(baseHeaders, seq, attempt > 0)
      const nextInit: Record<string, unknown> = {
        ...(init ?? {}),
        method,
        headers,
        proxy: currentProxy,
      }
      if (method !== "GET" && method !== "HEAD" && replayBody !== undefined) {
        nextInit.body = attempt > 0 ? rewriteReplayBody(replayBody, headers, seq) : replayBody
      }
      return origFetch(rawUrl, nextInit as Parameters<typeof fetch>[1])
    }

    for (let attempt = 0; ; attempt += 1) {
      if (inFlightRotate && attempt > 0) {
        await inFlightRotate
      }
      const startedAt = Date.now()
      let res: Response
      try {
        res = await doAttempt(attempt)
      } catch (err) {
        // Recover from both mid-rotation tunnel drops and dead residential peers.
        const aborted = Boolean(init?.signal?.aborted || reqObj?.signal?.aborted)
        if (!aborted && canReplay && attempt < FETCH_MAX_RETRIES) {
          const rotated = await rotateShared(startedAt)
          if (rotated) continue
        }
        throw err
      }

      const aborted = Boolean(init?.signal?.aborted || reqObj?.signal?.aborted)
      if (aborted || !canReplay || attempt >= FETCH_MAX_RETRIES) {
        return res
      }
      // 502/503/504 from our local gate (dead peer or tunnel swap): rotate and replay.
      if (res.status === 502 || res.status === 503 || res.status === 504) {
        const rotated = await rotateShared(startedAt)
        if (rotated) continue
        return res
      }
      if (!(await isLimitResponse(res))) {
        return res
      }
      const rotated = await rotateShared(startedAt)
      if (!rotated) {
        return res
      }
    }
  }) as typeof fetch
}
installFetchProxy()

export class Sidecar {
  private child: ChildProcess | null = null
  private baseline = new Map<string, string | undefined>()
  private touched = new Set<string>()
  private envSync: Promise<void> | null = null
  private envPending = false
  private envEpoch = 0
  private stopped = false
  private starting: Promise<void> | null = null
  private readonly closed = new AbortController()

  start(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (this.starting) return this.starting
    this.starting = this.startOnce().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private async startOnce(): Promise<void> {
    if (this.stopped) return
    if (await this.healthy()) {
      if (this.stopped) return
      await this.applyEnv().catch((error) => console.warn("[infinite] initial proxy env sync failed", error))
      return
    }
    if (this.stopped) return
    const binary = candidatePaths().find((p) => existsSync(p))
    if (!binary) {
      throw new Error(
        "infinite: sidecar binary not found. Build it with `cargo build --release` in sidecar/, " +
          "or set INFINITE_SIDECAR to the executable path.",
      )
    }
    if (this.stopped) return
    let spawnError: Error | null = null
    const child = spawn(binary, [], {
      stdio: "ignore",
      windowsHide: true,
      detached: false,
    })
    this.child = child
    const killSpawned = () => {
      if (this.child === child) this.child = null
      try {
        child.kill()
      } catch {
        // already gone
      }
    }
    child.on("error", (error) => {
      spawnError = error instanceof Error ? error : new Error(String(error))
      if (this.child === child) this.child = null
    })
    child.on("exit", () => {
      if (this.child === child) this.child = null
    })
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      if (this.stopped) {
        killSpawned()
        return
      }
      if (spawnError) throw new Error(`infinite: sidecar failed to start: ${spawnError.message}`)
      if (await this.healthy()) {
        if (this.stopped) {
          killSpawned()
          return
        }
        await this.applyEnv().catch((error) => console.warn("[infinite] initial proxy env sync failed", error))
        return
      }
      if (this.stopped) {
        killSpawned()
        return
      }
      if (!this.child && !spawnError) {
        throw new Error("infinite: sidecar exited before it answered on 127.0.0.1:18130")
      }
      await sleep(150)
    }
    if (this.stopped) {
      killSpawned()
      return
    }
    throw new Error("infinite: sidecar did not answer on 127.0.0.1:18130 within 20s")
  }

  /** Restarts a dead sidecar; safe to call from the watchdog on every tick. */
  async ensure(): Promise<boolean> {
    if (this.stopped) return false
    if (await this.healthy()) return !this.stopped
    if (this.stopped) return false
    try {
      await this.start()
      if (this.stopped) return false
      return await this.healthy()
    } catch (error) {
      console.warn("[infinite] sidecar restart failed", error)
      return false
    }
  }

  async healthy(): Promise<boolean> {
    try {
      const res = await fetch(`${CONTROL}/status`, {
        headers: auth(),
        signal: AbortSignal.timeout(1000),
      })
      return res.ok
    } catch {
      return false
    }
  }

  status(timeoutMs = 180_000): Promise<Status> {
    return this.get<Status>("/status", timeoutMs)
  }

  rotate(stopGeneration?: number): Promise<RotateResult> {
    const suffix = typeof stopGeneration === "number" ? `?stopGeneration=${stopGeneration}` : ""
    return this.post<RotateResult>(`/rotate${suffix}`)
  }

  newIp(): Promise<RotateResult> {
    return this.post<RotateResult>("/new-ip")
  }

  setMode(mode: Mode | string) {
    return this.post(`/mode?mode=${encodeURIComponent(mode)}`)
  }

  clearBurned() {
    return this.post("/clear-burned")
  }

  cancel(): Promise<{ ok: boolean; message?: string; stopped?: boolean; stopGeneration?: number; instanceId?: string }> {
    return this.post("/cancel")
  }

  prepare() {
    return this.post("/prepare")
  }

  options(timeoutMs = 180_000): Promise<EngineOptions> {
    return this.get<EngineOptions>("/options", timeoutMs)
  }

  setOptions(next: Partial<EngineOptions>) {
    return this.post<{ ok: boolean; options: EngineOptions }>("/options", next)
  }

  checkIp() {
    return this.post<{ ok: boolean; ip?: string; message?: string }>("/check-ip")
  }

  tokens(): Promise<{
    ok: boolean
    allTime: Record<string, number>
    ipTokens: Record<string, number>
    ip: string
    ipCount: number
    limitEvents?: LimitEvent[]
    openLimitEvents?: number
    latestRecoveryMs?: number | null
    avgRecoveryMs?: number | null
    perExit?: { ip: string; ok: number; total: number; successRate: number }[]
  }> {
    return this.get("/tokens")
  }

  dashboard(): Promise<Dashboard> {
    return this.get("/dashboard")
  }

  exportData(): Promise<Record<string, unknown>> {
    return this.get("/export")
  }

  recordTokens(sessionID: string, tokens: Record<string, unknown>, ip?: string) {
    return this.post<{ ok: boolean; applied?: boolean }>("/tokens/record", { sessionID, tokens, ...(ip ? { ip } : {}) })
  }

  stopForever(): Promise<{
    ok: boolean
    message?: string
    stopped?: boolean
    stopGeneration?: number
    instanceId?: string
  }> {
    return this.post<{
      ok: boolean
      message?: string
      stopped?: boolean
      stopGeneration?: number
      instanceId?: string
    }>("/stop-forever")
  }

  fetchProxyList(url: string) {
    return this.post<{ ok: boolean; text?: string }>("/proxy/fetch-list", { url })
  }

  dictate() {
    return this.post<{ ok: boolean; message?: string }>("/dictate")
  }

  /** Hand a free-limit session to the sidecar watch loop; true means it owns rotation + resume. */
  requestLimitRecovery(sessionID: string) {
    return this.post<{
      ok: boolean
      handled?: boolean
      message?: string
      stopped?: boolean
      stopGeneration?: number
      instanceId?: string
    }>("/request-limit-recovery", { sessionID })
  }

  history(): Promise<{ ok: boolean; history: { at: number; mode: string; ok: boolean; ip?: string }[] }> {
    return this.get("/history")
  }

  defaults() {
    return this.post<{ ok: boolean; options: EngineOptions }>("/defaults")
  }

  diagnostics(): Promise<{ ok: boolean; result: string }> {
    return this.get("/diagnostics")
  }

  setAutoRoute(on: boolean) {
    return this.post(`/auto-route?on=${on ? 1 : 0}`)
  }

  autoConnect() {
    return this.post("/auto-connect")
  }

  forceUnlock() {
    return this.post("/force-unlock")
  }

  lockHolder() {
    return this.get("/lock-holder")
  }

  providers() {
    return this.get<Record<string, unknown>>("/providers")
  }

  ensureProviders() {
    return this.post("/providers/ensure")
  }

  saveProviders(body: { deepaiKey: string; omnirouteUrl: string; omnirouteKey: string; refreshOmni: boolean }) {
    return this.post("/providers/save", body)
  }

  deepaiLogin() {
    return this.post("/providers/deepai-login")
  }

  agentsMd(timeoutMs = 180_000): Promise<AgentsState> {
    return this.get<AgentsState>("/agents-md", timeoutMs)
  }

  setAgentsEnabled(enabled: boolean) {
    return this.post<{ ok: boolean; state: AgentsState }>(`/agents-md/enabled?value=${enabled ? 1 : 0}`)
  }

  setAgentsContent(content: string) {
    return this.post<{ ok: boolean; state: AgentsState }>("/agents-md/content", { content })
  }

  resetAgentsContent() {
    return this.post<{ ok: boolean; state: AgentsState }>("/agents-md/reset")
  }

  saveAgentsPreset(name: string, content: string) {
    return this.post<{ ok: boolean; state: AgentsState }>("/agents-md/preset", { name, content })
  }

  deleteAgentsPreset(id: string) {
    return this.post<{ ok: boolean; state: AgentsState }>(`/agents-md/preset/delete?id=${encodeURIComponent(id)}`)
  }

  agentsPreset(id: string) {
    return this.get<{ ok: boolean; content: string }>(`/agents-md/preset?id=${encodeURIComponent(id)}`)
  }

  private async decode<T>(res: Response, route: string): Promise<T> {
    const text = await res.text()
    let body: unknown = undefined
    if (text) {
      try {
        body = JSON.parse(text)
      } catch {
        body = undefined
      }
    }
    if (res.ok) {
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new Error(
          body === undefined
            ? `infinite: sidecar ${route} returned HTTP ${res.status} without a JSON body`
            : `infinite: sidecar ${route} returned an invalid JSON body`,
        )
      }
      return body as T
    }
    // Error replies carry { ok: false, message } and callers inspect `ok`; hand the parsed body
    // back so an engine-level failure is reported with its real message instead of a cast of null.
    if (body && typeof body === "object" && !Array.isArray(body)) {
      const record = body as { ok?: unknown; message?: unknown }
      if (record.ok === false) return body as T
      const message = typeof record.message === "string" ? `: ${record.message}` : ""
      throw new Error(`infinite: sidecar ${route} failed (HTTP ${res.status}${message})`)
    }
    throw new Error(`infinite: sidecar ${route} failed (HTTP ${res.status})${text ? `: ${text.slice(0, 200)}` : ""}`)
  }

  private async get<T>(route: string, timeoutMs = 180_000): Promise<T> {
    const res = await fetch(`${CONTROL}${route}`, {
      headers: auth(),
      signal: AbortSignal.any([this.closed.signal, AbortSignal.timeout(timeoutMs)]),
    })
    return this.decode<T>(res, route)
  }

  private async post<T = Record<string, unknown>>(route: string, body?: unknown): Promise<T> {
    const res = await fetch(`${CONTROL}${route}`, {
      method: "POST",
      headers: body === undefined ? auth() : { ...auth(), "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([this.closed.signal, AbortSignal.timeout(300_000)]),
    })
    return this.decode<T>(res, route)
  }

  /**
   * Re-sync the server's environment with the sidecar's current answer. Bun reads the proxy
   * variables per request and the fork's hooks read the flags when they run. GUI edits talk to the
   * sidecar directly, so the next prompt, rotation, command or watchdog tick picks them up without
   * a restart. A key the engine stops returning falls back to the process's original value.
   * Concurrent callers share one pass and queue one more if they arrived while it was in flight.
   */
  applyEnv(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (this.envSync) {
      this.envPending = true
      return this.envSync
    }
    this.envSync = (async () => {
      try {
        do {
          this.envPending = false
          await this.syncEnv()
        } while (this.envPending && !this.stopped)
      } finally {
        this.envPending = false
        this.envSync = null
      }
    })()
    return this.envSync
  }

  private async syncEnv(): Promise<void> {
    const epoch = this.envEpoch
    const env = await this.get<Record<string, unknown>>("/env", ENV_TIMEOUT_MS)
    if (this.stopped || epoch !== this.envEpoch) return
    if (!env || typeof env !== "object" || Array.isArray(env)) {
      throw new Error("infinite: sidecar /env returned an invalid body")
    }
    if (env.ok === false) {
      const message = typeof env.message === "string" ? `: ${env.message}` : ""
      throw new Error(`infinite: sidecar /env failed${message}`)
    }
    // Validate the whole payload before touching the process environment so a malformed
    // reply cannot partially apply a stale mix of old and new proxy settings.
    const desiredByKey = new Map<string, string | undefined>()
    for (const key of ENV_KEYS) {
      if (WINDOWS_ENV && key !== key.toUpperCase()) continue
      const raw = env[key]
      if (raw === undefined) {
        desiredByKey.set(key, undefined)
        continue
      }
      if (typeof raw !== "string") {
        throw new Error(`infinite: sidecar /env returned a non-string value for ${key}`)
      }
      desiredByKey.set(key, raw.length > 0 ? raw : undefined)
    }
    if (this.stopped || epoch !== this.envEpoch) return
    for (const key of ENV_KEYS) {
      if (WINDOWS_ENV && key !== key.toUpperCase()) continue
      const desired = desiredByKey.get(key)
      const isNoProxy = key === "NO_PROXY" || key === "no_proxy"
      if (!this.touched.has(key) && desired === undefined && !isNoProxy) continue
      if (!this.baseline.has(key)) this.baseline.set(key, process.env[key])
      const base = this.baseline.get(key)
      const target = isNoProxy ? mergeNoProxy(base, desired) : (desired ?? base)
      if (target === undefined) delete process.env[key]
      else if (process.env[key] !== target) process.env[key] = target
      this.touched.add(key)
    }
  }

  clearEnv(): void {
    this.envEpoch++
    if (this.touched.size === 0) return
    for (const key of this.touched) {
      const original = this.baseline.get(key)
      if (original === undefined) delete process.env[key]
      else process.env[key] = original
    }
    this.touched.clear()
    this.baseline.clear()
  }

  stop() {
    if (this.stopped) return
    this.stopped = true
    this.closed.abort()
    this.clearEnv()
    if (this.child) {
      try {
        this.child.kill()
      } catch {
        // already gone
      }
      this.child = null
    }
  }
}

function candidatePaths(): string[] {
  const out: string[] = []
  if (process.env.INFINITE_SIDECAR) out.push(process.env.INFINITE_SIDECAR)
  out.push(path.join(pkgRoot, "sidecar", "bin", exe))
  out.push(path.join(pkgRoot, "sidecar", "target", "release", exe))
  out.push(path.join(pkgRoot, "sidecar", "target", "debug", exe))
  return out
}

function mergeNoProxy(...values: (string | undefined)[]): string {
  const parts = new Set<string>()
  for (const value of values) {
    for (const part of (value ?? "").split(",")) {
      const trimmed = part.trim()
      if (trimmed) parts.add(trimmed)
    }
  }
  parts.add("127.0.0.1")
  parts.add("localhost")
  parts.add("::1")
  return [...parts].join(",")
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
