const DEFAULTS = {
  enabled: true,
  turnGuardEnabled: true,
  openMindsEnabled: true,
  callGuardEnabled: true,
  tokenProviders: ["openminds"],
  callProviders: ["pirten"],
  mode: "checkpoint",
  maxTurns: 85,
  keepRecentTurns: 30,
  handoffKeepTurns: 12,
  openMindsTokenBudget: 260000,
  openMindsFoldStep: 50000,
  callPolicyVersion: 3,
  callRotateMinutes: 0,
  callRotateTurns: 75,
  callFoldEnabled: true,
  callFoldMaxTurns: 80,
  callFoldKeepTurns: 20,
  callFoldTokenBudget: 240000,
  providers: ["xingchiapi"],
  hostPatterns: ["xingchiapi.com"],
  rotateCacheKey: true,
  maxDigestChars: 18000,
  logCompactions: true,
}

const KNOWN_PROVIDER_HOSTS = {
  xingchiapi: ["xingchiapi.com"],
}

const MIN_SAVE_INTERVAL_MS = 1150
const INPUT_DEBOUNCE_MS = 650
const CALL_SYNC_HEADER_ARGS = [
  "'header.Session-Id=${threadId}'",
  "'header.Session_id=${threadId}'",
  "'header.Conversation_id=${threadId}'",
  "'header.Thread-Id=${threadId}'",
  "'header.X-Codex-Session-Id=${threadId}'",
  "'header.X-Client-Request-Id=${threadId}'",
  "'header.X-Codex-Window-Id=${threadId}:0'",
  `'header.X-Codex-Turn-Metadata={"session_id":"\${threadId}","thread_id":"\${threadId}","window_id":"\${threadId}:0"}'`,
]

let knownProviders = []
let tokenProviders = new Set()
let callProviders = new Set()
let currentMaxDigestChars = DEFAULTS.maxDigestChars
let currentCallFoldMaxTurns = DEFAULTS.callFoldMaxTurns
let currentCallFoldKeepTurns = DEFAULTS.callFoldKeepTurns
let currentCallFoldTokenBudget = DEFAULTS.callFoldTokenBudget
let lastSaveAt = 0
let saveTimer = null
let saveInFlight = false
let pendingReason = ""
let pendingNormalize = false
let lastSavedSerialized = ""
let toastTimer = null
let badgeTimer = null
let copyStatusTimer = null
let currentSyncCommand = ""

function parseList(str, fallback = null) {
  const seen = new Set()
  const arr = []
  String(str || "")
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .forEach((item) => {
      const key = item.toLowerCase()
      if (!seen.has(key)) {
        seen.add(key)
        arr.push(item)
      }
    })
  return arr.length || fallback === null ? arr : fallback
}

function normalizeHostPattern(raw) {
  let s = String(raw || "").trim().toLowerCase()
  if (!s) return ""
  s = s.replace(/^https?:\/\//, "")
  s = s.replace(/[/?#].*$/, "")
  s = s.replace(/^\*\./, "")
  return s.trim()
}

function isDomainLike(str) {
  const s = normalizeHostPattern(str)
  if (!s || /\s/.test(s)) return false
  const host = s.split(":")[0]
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(host)
}

function extractProviderHosts(provider) {
  if (!provider || typeof provider !== "object") return []
  const hosts = []
  const push = (val) => {
    const h = normalizeHostPattern(val)
    if (h && !hosts.includes(h)) hosts.push(h)
  }

  const candidates = [
    provider.origin,
    provider.host,
    provider.hostname,
    provider.url,
    provider.baseUrl,
    provider.baseURL,
    provider.responses,
    provider.chat,
    provider.anthropic,
    provider.gemini,
    provider.website,
  ]
  for (let i = 0; i < candidates.length; i++) {
    if (typeof candidates[i] === "string" && candidates[i].trim()) {
      push(candidates[i])
    }
  }

  if (typeof provider.name === "string" && isDomainLike(provider.name)) {
    push(provider.name)
  }

  const pid = typeof provider.id === "string" ? provider.id.trim().toLowerCase() : ""
  if (pid && isDomainLike(pid)) {
    push(pid)
  }
  if (pid && KNOWN_PROVIDER_HOSTS[pid]) {
    KNOWN_PROVIDER_HOSTS[pid].forEach(push)
  }

  return hosts
}

function syncHostsForProviderToggle(provider, selectedNow, activeProviderIds) {
  const hosts = extractProviderHosts(provider)
  if (!hosts.length) return
  const hostsInput = document.getElementById("hosts-input")
  const currentHosts = parseList(hostsInput.value)
  const currentNorm = new Set(currentHosts.map(normalizeHostPattern).filter(Boolean))

  if (selectedNow) {
    hosts.forEach((h) => {
      if (!currentNorm.has(h)) {
        currentHosts.push(h)
        currentNorm.add(h)
      }
    })
    hostsInput.value = currentHosts.join(", ")
    return
  }

  const stillCovered = new Set()
  knownProviders.forEach((item) => {
    if (!item || !item.id) return
    const idLower = item.id.trim().toLowerCase()
    if (!activeProviderIds.has("*") && !activeProviderIds.has(idLower)) return
    extractProviderHosts(item).forEach((h) => stillCovered.add(h))
  })

  const toRemove = new Set(hosts.filter((h) => !stillCovered.has(h)))
  if (!toRemove.size) return
  const nextHosts = currentHosts.filter((item) => !toRemove.has(normalizeHostPattern(item)))
  hostsInput.value = nextHosts.join(", ")
}

function setBadgeState(kind, text, autoResetMs = 0) {
  const badge = document.getElementById("autosave-badge")
  if (!badge) return
  if (badgeTimer) {
    clearTimeout(badgeTimer)
    badgeTimer = null
  }
  badge.textContent = text
  badge.className = kind ? `autosave-badge is-${kind}` : "autosave-badge"
  if (autoResetMs > 0) {
    badgeTimer = setTimeout(() => {
      badge.textContent = "更改自动保存"
      badge.className = "autosave-badge"
      badgeTimer = null
    }, autoResetMs)
  }
}

function syncModeUI() {
  const enabled = document.getElementById("enabled-toggle").checked
  const pill = document.getElementById("status-pill")
  pill.textContent = enabled ? "已启用" : "已暂停"
  pill.className = enabled ? "pill pill-on" : "pill pill-off"

  const selectedRadio = document.querySelector('input[name="mode"]:checked')
  const mode = selectedRadio ? selectedRadio.value : "checkpoint"
  document.querySelectorAll(".mode-card").forEach((card) => {
    card.classList.toggle("active", card.dataset.mode === mode)
  })
  document.getElementById("keep-checkpoint-wrap").hidden = mode !== "checkpoint"
  document.getElementById("keep-handoff-wrap").hidden = mode !== "handoff"

  const maxTurns = Math.max(20, Math.min(98, parseInt(document.getElementById("max-turns").value, 10) || 85))
  const keepTurns = Math.max(4, Math.min(maxTurns - 5, parseInt(document.getElementById("keep-recent").value, 10) || 30))
  const stride = Math.max(5, maxTurns - keepTurns)
  document.getElementById("keep-recent").max = maxTurns - 5
  document.getElementById("handoff-keep").max = maxTurns - 5
  document.getElementById("stride-hint").textContent =
    `每次折叠 ${stride} 轮，保留至少 ${keepTurns} 轮完整上下文。`
  const budget = tokenSetting("token-budget", DEFAULTS.openMindsTokenBudget)
  document.getElementById("token-hint").textContent =
    `以 OpenMinds 的 32 万上限为例，预留 ${(320000 - budget) / 10000} 万 token。`
  const parsedCallMinutes = parseInt(document.getElementById("call-rotate-minutes").value, 10)
  const callMinutes = Number.isFinite(parsedCallMinutes)
    ? (parsedCallMinutes <= 0 ? 0 : Math.max(15, Math.min(360, parsedCallMinutes)))
    : DEFAULTS.callRotateMinutes
  const parsedCallTurns = parseInt(document.getElementById("call-rotate-turns").value, 10)
  const callTurns = Number.isFinite(parsedCallTurns)
    ? Math.max(15, Math.min(85, parsedCallTurns))
    : DEFAULTS.callRotateTurns
  const keepMin = Math.max(15, Math.min(currentCallFoldKeepTurns, Math.max(15, 96 - callTurns)))
  const keepMax = keepMin + callTurns - 1
  document.getElementById("call-time-hint").textContent =
    callMinutes <= 0
      ? "已关闭定时切分（推荐），避免健康会话在未满 15 轮时被时钟提前切碎。"
      : `从会话创建起每满 ${callMinutes} 分钟兜底轮换（当前段未满 15 轮前暂缓切换）。`
  document.getElementById("call-turn-hint").textContent =
    `每满 ${callTurns} 轮切换会话标识（推荐 75 轮，减少短尾段并留出 25 次重试余量）。`
  document.getElementById("call-fold-label").textContent =
    `长会话在轮换边界自动折叠历史（每段保持 ${keepMin}..${keepMax} 轮并保留真实用户提问，超 ${Math.round(currentCallFoldTokenBudget / 10000)} 万 token 时紧急兜底且不切新会话）`
}

function quoteShellArg(raw) {
  const text = String(raw || "").trim()
  if (/^[A-Za-z0-9._-]+$/.test(text)) return text
  return `'${text.replace(/'/g, "'\\''")}'`
}

function buildSyncHeadersCommand(targetIds) {
  const list = targetIds.length ? targetIds : ["pirten"]
  return list
    .map((pid) => `magpie provider set ${quoteShellArg(pid)} \\\n  ${CALL_SYNC_HEADER_ARGS.join(" \\\n  ")}`)
    .join("\n\n")
}

function renderCallSyncCommand(choices, active) {
  const selectedIds = []
  for (const provider of choices) {
    const key = provider.id.toLowerCase()
    if ((active.has("*") || active.has(key)) && getPolicyForKey(key) === "call") {
      selectedIds.push(provider.id)
    }
  }
  const fallbackIds = selectedIds.length
    ? selectedIds
    : Array.from(callProviders).filter(Boolean)
  currentSyncCommand = buildSyncHeadersCommand(fallbackIds)
  const codeEl = document.getElementById("call-sync-cmd")
  if (codeEl) codeEl.textContent = currentSyncCommand
}

async function copyText(text) {
  if (typeof magpie !== "undefined" && typeof magpie.copy === "function") {
    await magpie.copy(text)
    return true
  }
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    await navigator.clipboard.writeText(text)
    return true
  }
  const ta = document.createElement("textarea")
  ta.value = text
  ta.setAttribute("readonly", "")
  ta.style.position = "fixed"
  ta.style.opacity = "0"
  document.body.appendChild(ta)
  ta.select()
  const ok = document.execCommand("copy")
  document.body.removeChild(ta)
  return ok
}

function showCopyStatus(msg, isError = false) {
  const el = document.getElementById("copy-sync-status")
  if (!el) return
  if (copyStatusTimer) {
    clearTimeout(copyStatusTimer)
    copyStatusTimer = null
  }
  el.textContent = msg
  el.className = isError ? "copy-status is-error" : "copy-status"
  if (msg) {
    copyStatusTimer = setTimeout(() => {
      el.textContent = ""
      el.className = "copy-status"
      copyStatusTimer = null
    }, 2400)
  }
}

function tokenSetting(id, fallback) {
  const input = document.getElementById(id)
  if (!input.value) return fallback
  return Math.min(Number(input.max), Math.max(Number(input.min), Number(input.value))) * 10000
}

function getPolicyForKey(key) {
  if (tokenProviders.has(key)) return "token"
  if (callProviders.has(key)) return "call"
  return "turn"
}

function selectProvider(provider, targetPolicy, selected, choices) {
  const field = document.getElementById("providers-input")
  const key = provider.id.toLowerCase()
  let ids = parseList(field.value)
  const active = ids.includes("*") || ids.some(id => id.toLowerCase() === key)
  if (selected) {
    if (ids.includes("*")) ids = choices.map(item => item.id)
    ids = ids.filter(id => id.toLowerCase() !== key)
  } else {
    if (!active) ids.push(provider.id)
    tokenProviders.delete(key)
    callProviders.delete(key)
    if (targetPolicy === "token") tokenProviders.add(key)
    else if (targetPolicy === "call") callProviders.add(key)
  }
  field.value = ids.join(", ")
  if (selected || !active) {
    syncHostsForProviderToggle(provider, !selected, new Set(ids.map(id => id.toLowerCase())))
  }
  renderProviderChips()
  const policyLabel = {
    token: "按 token 压缩",
    turn: "按轮数压缩",
    call: "按调用轮换",
  }[targetPolicy]
  scheduleSave({ immediate: true, reason: selected ? `已移除 ${provider.id}` : `${provider.id} 已设为${policyLabel}` })
}

function renderProviderChips() {
  const ids = parseList(document.getElementById("providers-input").value)
  const active = new Set(ids.map(id => id.toLowerCase()))
  const byId = new Map()
  for (const provider of knownProviders) {
    if (!provider || typeof provider.id !== "string") continue
    const id = provider.id.trim()
    if (id && id !== "*") byId.set(id.toLowerCase(), { ...provider, id })
  }
  for (const id of ids) {
    if (id !== "*" && !byId.has(id.toLowerCase())) byId.set(id.toLowerCase(), { id })
  }
  const choices = Array.from(byId.values())
  const groups = [
    { policy: "token", boxId: "token-provider-chips", countId: "token-count" },
    { policy: "turn", boxId: "provider-chips", countId: "turn-count" },
    { policy: "call", boxId: "call-provider-chips", countId: "call-count" },
  ]
  for (const group of groups) {
    const box = document.getElementById(group.boxId)
    box.replaceChildren()
    let count = 0
    for (const provider of choices) {
      const key = provider.id.toLowerCase()
      const assigned = active.has("*") || active.has(key)
      const selected = assigned && getPolicyForKey(key) === group.policy
      if (selected) count++
      const button = document.createElement("button")
      button.type = "button"
      button.className = selected ? "chip selected" : "chip"
      button.setAttribute("aria-pressed", String(selected))
      button.textContent = provider.name && provider.name !== provider.id ? `${provider.name} (${provider.id})` : provider.id
      button.title = selected ? "取消选择" : assigned ? "从其他策略移到这里" : "加入当前策略"
      button.addEventListener("click", () => selectProvider(provider, group.policy, selected, choices))
      box.appendChild(button)
    }
    document.getElementById(group.countId).textContent = `已选 ${count} 家`
    if (!choices.length) box.textContent = "可在通用设置中手动添加供应商 ID。"
  }
  renderCallSyncCommand(choices, active)
}

function fillForm(raw) {
  const src = raw && typeof raw === "object" ? raw : {}
  const isPreviousCallDefaults =
    Number(src.callPolicyVersion) === 2 &&
    parseInt(String(src.callRotateMinutes ?? ""), 10) === 0 &&
    parseInt(String(src.callRotateTurns ?? ""), 10) === 60
  const isLegacyCallDefaults =
    !src.callPolicyVersion &&
    parseInt(String(src.callRotateMinutes ?? ""), 10) === 15 &&
    parseInt(String(src.callRotateTurns ?? ""), 10) === 20
  const isLegacyFoldDefaults =
    isLegacyCallDefaults &&
    parseInt(String(src.callFoldKeepTurns ?? ""), 10) === 30 &&
    parseInt(String(src.callFoldTokenBudget ?? ""), 10) === 200000
  const o = {
    ...DEFAULTS,
    ...src,
    ...(isLegacyCallDefaults ? {
      callPolicyVersion: DEFAULTS.callPolicyVersion,
      callRotateMinutes: DEFAULTS.callRotateMinutes,
      callRotateTurns: DEFAULTS.callRotateTurns,
    } : {}),
    ...(isPreviousCallDefaults ? {
      callPolicyVersion: DEFAULTS.callPolicyVersion,
      callRotateTurns: DEFAULTS.callRotateTurns,
    } : {}),
    ...(isLegacyFoldDefaults ? {
      callFoldKeepTurns: DEFAULTS.callFoldKeepTurns,
      callFoldTokenBudget: DEFAULTS.callFoldTokenBudget,
    } : {}),
  }
  const mode = o.mode === "handoff" ? "handoff" : "checkpoint"
  document.getElementById("enabled-toggle").checked = o.enabled !== false && o.mode !== "paused"
  document.getElementById("turn-guard-toggle").checked = o.turnGuardEnabled !== false
  const radio = document.querySelector(`input[name="mode"][value="${mode}"]`)
  if (radio) radio.checked = true
  document.getElementById("max-turns").value = o.maxTurns
  document.getElementById("keep-recent").value = o.keepRecentTurns
  document.getElementById("handoff-keep").value = o.handoffKeepTurns
  document.getElementById("token-budget").value = o.openMindsTokenBudget / 10000
  document.getElementById("token-step").value = o.openMindsFoldStep / 10000
  document.getElementById("call-guard-toggle").checked = o.callGuardEnabled !== false
  document.getElementById("call-rotate-minutes").value = o.callRotateMinutes
  document.getElementById("call-rotate-turns").value = o.callRotateTurns
  document.getElementById("call-fold-toggle").checked = o.callFoldEnabled !== false
  document.getElementById("rotate-cache-key").checked = o.rotateCacheKey !== false
  document.getElementById("log-compactions").checked = o.logCompactions !== false
  const parsedDigest = parseInt(String(o.maxDigestChars ?? ""), 10)
  currentMaxDigestChars = Number.isFinite(parsedDigest)
    ? Math.max(2000, Math.min(60000, parsedDigest))
    : DEFAULTS.maxDigestChars
  const parsedCallFoldMax = parseInt(String(o.callFoldMaxTurns ?? ""), 10)
  currentCallFoldMaxTurns = Number.isFinite(parsedCallFoldMax)
    ? Math.max(20, Math.min(200, parsedCallFoldMax))
    : DEFAULTS.callFoldMaxTurns
  const parsedCallFoldKeep = parseInt(String(o.callFoldKeepTurns ?? ""), 10)
  currentCallFoldKeepTurns = Number.isFinite(parsedCallFoldKeep)
    ? Math.max(15, Math.min(Math.max(15, Math.min(45, currentCallFoldMaxTurns - 10)), parsedCallFoldKeep))
    : DEFAULTS.callFoldKeepTurns
  const parsedCallFoldBudget = parseInt(String(o.callFoldTokenBudget ?? ""), 10)
  currentCallFoldTokenBudget = Number.isFinite(parsedCallFoldBudget)
    ? Math.max(100000, Math.min(320000, parsedCallFoldBudget))
    : DEFAULTS.callFoldTokenBudget
  const providers = Array.isArray(o.providers) ? o.providers : DEFAULTS.providers
  document.getElementById("providers-input").value = providers.join(", ")
  document.getElementById("token-guard-toggle").checked = o.openMindsEnabled !== false
  const tokenIds = Array.isArray(o.tokenProviders) ? o.tokenProviders : DEFAULTS.tokenProviders
  tokenProviders = new Set(tokenIds.filter(id => typeof id === "string").map(id => id.trim().toLowerCase()))
  const callIds = Array.isArray(o.callProviders) ? o.callProviders : DEFAULTS.callProviders
  callProviders = new Set(
    callIds
      .filter(id => typeof id === "string" && id.trim())
      .map(id => id.trim().toLowerCase())
      .filter(id => !tokenProviders.has(id))
  )
  document.getElementById("hosts-input").value = (Array.isArray(o.hostPatterns) ? o.hostPatterns : DEFAULTS.hostPatterns).join(", ")
  syncModeUI()
  renderProviderChips()
  return isLegacyCallDefaults || isLegacyFoldDefaults || isPreviousCallDefaults
}

function collectForm() {
  const enabled = document.getElementById("enabled-toggle").checked
  const selectedRadio = document.querySelector('input[name="mode"]:checked')
  const mode = selectedRadio ? selectedRadio.value : "checkpoint"
  const maxTurns = Math.max(20, Math.min(98, parseInt(document.getElementById("max-turns").value, 10) || 85))
  const keepRecentTurns = Math.max(4, Math.min(maxTurns - 5, parseInt(document.getElementById("keep-recent").value, 10) || 30))
  const handoffKeepTurns = Math.max(4, Math.min(maxTurns - 5, parseInt(document.getElementById("handoff-keep").value, 10) || 12))
  const parsedCallMinutes = parseInt(document.getElementById("call-rotate-minutes").value, 10)
  const callRotateMinutes = Number.isFinite(parsedCallMinutes)
    ? (parsedCallMinutes <= 0 ? 0 : Math.max(15, Math.min(360, parsedCallMinutes)))
    : DEFAULTS.callRotateMinutes
  const parsedCallTurns = parseInt(document.getElementById("call-rotate-turns").value, 10)
  const callRotateTurns = Number.isFinite(parsedCallTurns)
    ? Math.max(15, Math.min(85, parsedCallTurns))
    : DEFAULTS.callRotateTurns
  const providers = parseList(document.getElementById("providers-input").value)
  const rawHosts = parseList(document.getElementById("hosts-input").value)
  const hostPatterns = []
  rawHosts.forEach((item) => {
    const normalized = normalizeHostPattern(item)
    if (normalized && !hostPatterns.includes(normalized)) hostPatterns.push(normalized)
  })
  return {
    enabled,
    turnGuardEnabled: document.getElementById("turn-guard-toggle").checked,
    callGuardEnabled: document.getElementById("call-guard-toggle").checked,
    mode,
    maxTurns,
    keepRecentTurns,
    handoffKeepTurns,
    openMindsEnabled: document.getElementById("token-guard-toggle").checked,
    tokenProviders: Array.from(tokenProviders),
    callProviders: Array.from(callProviders),
    openMindsTokenBudget: tokenSetting("token-budget", DEFAULTS.openMindsTokenBudget),
    openMindsFoldStep: tokenSetting("token-step", DEFAULTS.openMindsFoldStep),
    callPolicyVersion: DEFAULTS.callPolicyVersion,
    callRotateMinutes,
    callRotateTurns,
    callFoldEnabled: document.getElementById("call-fold-toggle").checked,
    callFoldMaxTurns: currentCallFoldMaxTurns,
    callFoldKeepTurns: currentCallFoldKeepTurns,
    callFoldTokenBudget: currentCallFoldTokenBudget,
    providers,
    hostPatterns,
    rotateCacheKey: document.getElementById("rotate-cache-key").checked,
    maxDigestChars: currentMaxDigestChars,
    logCompactions: document.getElementById("log-compactions").checked,
  }
}

function showToast(msg, kind = "ok", durationMs = 2600) {
  const el = document.getElementById("save-toast")
  if (toastTimer) {
    clearTimeout(toastTimer)
    toastTimer = null
  }
  el.textContent = msg
  el.className = kind === "error" ? "toast toast-error" : kind === "pending" ? "toast toast-pending" : "toast"
  if (durationMs > 0) {
    toastTimer = setTimeout(() => {
      if (el.textContent === msg) {
        el.textContent = ""
        el.className = "toast"
      }
      toastTimer = null
    }, durationMs)
  }
}

function isRateLimitError(err) {
  const msg = String((err && err.message) || err || "")
  return /429|once a second|too many/i.test(msg)
}

async function flushSave() {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (saveInFlight) return

  const next = collectForm()
  const serialized = JSON.stringify(next)
  const reason = pendingReason
  const shouldNormalize = pendingNormalize
  pendingReason = ""
  pendingNormalize = false

  if (shouldNormalize) {
    fillForm(next)
  }

  if (serialized === lastSavedSerialized) {
    if (shouldNormalize) {
      const msg = reason === "reset" ? "已是默认设置" : "当前配置已生效（无需重复保存）"
      showToast(msg)
      setBadgeState("saved", "已自动保存 ✓", 2400)
    }
    return
  }

  if (typeof magpie === "undefined" || !magpie.options) {
    lastSavedSerialized = serialized
    showToast(reason && reason !== "manual" && reason !== "reset" ? `预览已更新（${reason}）` : "预览已更新")
    setBadgeState("saved", "已更新 ✓", 2400)
    return
  }

  saveInFlight = true
  let shouldRetryAfter = false
  setBadgeState("saving", "正在同步…")
  showToast("正在同步配置…", "pending", 0)
  try {
    await magpie.options.set(next)
    lastSaveAt = Date.now()
    lastSavedSerialized = serialized
    const dirtyWhileInFlight = JSON.stringify(collectForm()) !== serialized
    if (!dirtyWhileInFlight) {
      const emptyScope = next.providers.length === 0 && next.hostPatterns.length === 0
      let okMsg
      if (emptyScope) {
        okMsg = "已自动保存（当前未配置任何供应商或域名，守护暂不匹配请求）"
      } else if (reason === "manual") {
        okMsg = "已保存，下一个请求起立即生效"
      } else if (reason === "reset") {
        okMsg = "已恢复默认设置，下一个请求起立即生效"
      } else if (reason) {
        okMsg = `已自动保存（${reason}），下一个请求起立即生效`
      } else {
        okMsg = "已自动保存，下一个请求起立即生效"
      }
      showToast(okMsg, "ok", 3000)
      setBadgeState("saved", "已自动保存 ✓", 2600)
    }
    shouldRetryAfter = true
  } catch (err) {
    if (isRateLimitError(err)) {
      lastSaveAt = Date.now()
      if (!pendingReason) pendingReason = reason
      pendingNormalize = pendingNormalize || shouldNormalize
      setBadgeState("saving", "等待同步…")
      showToast("操作较快，即将自动同步…", "pending", 0)
      saveTimer = setTimeout(flushSave, MIN_SAVE_INTERVAL_MS)
    } else {
      const detail = String((err && err.message) || err || "未知错误")
      setBadgeState("error", "保存失败")
      showToast(`保存失败：${detail}（可点击“保存配置”重试）`, "error", 5000)
    }
  } finally {
    saveInFlight = false
    if (!saveTimer && (JSON.stringify(collectForm()) !== serialized || (shouldRetryAfter && pendingNormalize))) {
      scheduleSave({ immediate: true })
    }
  }
}

function scheduleSave({ immediate = false, reason = "", normalize = false } = {}) {
  if (reason) pendingReason = reason
  if (normalize) pendingNormalize = true

  const currentSerialized = JSON.stringify(collectForm())
  if (currentSerialized === lastSavedSerialized) {
    if (!pendingNormalize) {
      if (saveTimer) {
        clearTimeout(saveTimer)
        saveTimer = null
      }
      setBadgeState("", "更改自动保存")
      const toastEl = document.getElementById("save-toast")
      if (toastEl && toastEl.className.indexOf("toast-pending") >= 0) {
        showToast("", "ok", 0)
      }
      return
    }
    if (!saveInFlight) {
      flushSave()
      return
    }
  }

  if (saveInFlight) {
    setBadgeState("saving", "等待同步…")
    if (immediate) showToast("操作较快，即将自动同步…", "pending", 0)
    return
  }

  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }

  const elapsed = Date.now() - lastSaveAt
  const cooldown = Math.max(0, MIN_SAVE_INTERVAL_MS - elapsed)
  const delay = immediate ? cooldown : Math.max(cooldown, INPUT_DEBOUNCE_MS)

  if (delay <= 0) {
    flushSave()
  } else {
    setBadgeState("saving", "等待同步…")
    if (immediate) showToast("操作较快，即将自动同步…", "pending", 0)
    saveTimer = setTimeout(flushSave, delay)
  }
}

async function init() {
  if (typeof magpie !== "undefined") {
    await magpie.ready
    try {
      const list = await magpie.read("providers:list")
      if (Array.isArray(list)) knownProviders = list
    } catch {}
    let migratedLegacy = false
    try {
      const saved = await magpie.options.get()
      migratedLegacy = fillForm(saved)
    } catch {
      fillForm(DEFAULTS)
    }
    lastSavedSerialized = migratedLegacy ? "" : JSON.stringify(collectForm())
    if (typeof magpie.onVisibility === "function") {
      magpie.onVisibility((visible) => {
        if (!visible && JSON.stringify(collectForm()) !== lastSavedSerialized) {
          scheduleSave({ immediate: true })
        }
      })
    }
  } else {
    fillForm(DEFAULTS)
    lastSavedSerialized = JSON.stringify(collectForm())
  }

  document.getElementById("enabled-toggle").addEventListener("change", () => {
    syncModeUI()
    scheduleSave({
      immediate: true,
      reason: document.getElementById("enabled-toggle").checked ? "已启用守护" : "已暂停守护",
    })
  })
  document.querySelectorAll('input[name="mode"]').forEach((r) =>
    r.addEventListener("change", () => {
      syncModeUI()
      scheduleSave({ immediate: true, reason: "已切换策略" })
    })
  )
  document.getElementById("rotate-cache-key").addEventListener("change", () => {
    scheduleSave({ immediate: true })
  })
  document.getElementById("log-compactions").addEventListener("change", () => {
    scheduleSave({ immediate: true })
  })

  document.getElementById("token-guard-toggle").addEventListener("change", () => {
    scheduleSave({ immediate: true })
  })
  document.getElementById("turn-guard-toggle").addEventListener("change", () => {
    scheduleSave({ immediate: true })
  })
  document.getElementById("call-guard-toggle").addEventListener("change", () => {
    scheduleSave({ immediate: true })
  })
  document.getElementById("call-fold-toggle").addEventListener("change", () => {
    scheduleSave({ immediate: true })
  })
  const fields = [
    "token-budget",
    "token-step",
    "max-turns",
    "keep-recent",
    "handoff-keep",
    "call-rotate-minutes",
    "call-rotate-turns",
    "providers-input",
    "hosts-input",
  ]
  fields.forEach((id) => {
    const field = document.getElementById(id)
    field.addEventListener("input", () => {
      if (id === "providers-input") {
        renderProviderChips()
      } else if (field.type === "number") {
        syncModeUI()
      }
      scheduleSave()
    })
    field.addEventListener("blur", () => {
      if (field.type === "number") {
        const next = collectForm()
        field.value = {
          "token-budget": next.openMindsTokenBudget / 10000,
          "token-step": next.openMindsFoldStep / 10000,
          "max-turns": next.maxTurns,
          "keep-recent": next.keepRecentTurns,
          "handoff-keep": next.handoffKeepTurns,
          "call-rotate-minutes": next.callRotateMinutes,
          "call-rotate-turns": next.callRotateTurns,
        }[id]
        syncModeUI()
      }
      if (JSON.stringify(collectForm()) !== lastSavedSerialized) {
        scheduleSave({ immediate: true })
      }
    })
  })

  document.getElementById("save-btn").addEventListener("click", () => {
    scheduleSave({ immediate: true, reason: "manual", normalize: true })
  })

  document.getElementById("reset-btn").addEventListener("click", () => {
    fillForm(DEFAULTS)
    scheduleSave({ immediate: true, reason: "reset", normalize: true })
  })

  const copyBtn = document.getElementById("copy-sync-cmd-btn")
  if (copyBtn) {
    copyBtn.addEventListener("click", async () => {
      if (!currentSyncCommand) return
      try {
        const ok = await copyText(currentSyncCommand)
        showCopyStatus(ok ? "已复制 ✓" : "复制失败，请手动选中复制", !ok)
      } catch {
        showCopyStatus("复制失败，请手动选中复制", true)
      }
    })
  }
}

init()
