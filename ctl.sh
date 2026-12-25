#!/usr/bin/env bash
set -euo pipefail

PLUGIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_NAME="xingchi-turn-guard"

resolve_magpie() {
  if command -v magpie >/dev/null 2>&1; then
    command -v magpie
  elif [ -x "/Applications/magpie.app/Contents/MacOS/magpie" ]; then
    printf '%s\n' "/Applications/magpie.app/Contents/MacOS/magpie"
  elif [ -x "$HOME/Applications/magpie.app/Contents/MacOS/magpie" ]; then
    printf '%s\n' "$HOME/Applications/magpie.app/Contents/MacOS/magpie"
  else
    echo "未找到 magpie 可执行文件，请确认已安装 magpie.app。" >&2
    exit 1
  fi
}

MAGPIE_BIN="$(resolve_magpie)"
MAGPIE_CFG_DIR="${MAGPIE_CONFIG_DIR:-$HOME/.config/magpie}"

usage() {
  cat <<EOF
百轮守护 (xingchi-turn-guard) 管理工具

用法:
  ./ctl.sh install               安装并启用插件（零侵入热加载，无需重启）
  ./ctl.sh enable  | on          启用插件
  ./ctl.sh disable | off         关闭插件（保留已存参数）
  ./ctl.sh status                查看插件当前状态与网关调用统计
  ./ctl.sh mode <checkpoint|handoff> [maxTurns] [keepTurns]
                                 快捷切换「锚点摘要压缩 (checkpoint)」或「轻量新会话交接 (handoff)」
  ./ctl.sh sync-headers [供应商ID...]
                                 为「按调用轮换」供应商写入 8 个会话轮换请求头模板（默认按当前配置或 pirten，热加载生效）
  ./ctl.sh clear-headers [供应商ID...]
                                 清理写入的 8 个会话轮换请求头模板
  ./ctl.sh pack [输出路径.zip]    打包生成干净无隐私残留的离线分享压缩包 (.zip)
  ./ctl.sh uninstall [--purge]   卸载插件并自动清理全部配置与缓存残留；
                                 加 --purge 会连同当前插件源码目录一并彻底删除
EOF
}

resolve_call_providers() {
  python3 - "$MAGPIE_BIN" "$PLUGIN_DIR" "$PLUGIN_NAME" <<'PY'
import json, subprocess, sys
magpie_bin, plugin_dir, plugin_name = sys.argv[1:4]
providers = []
try:
    out = subprocess.check_output([magpie_bin, "plugin", "list", "--json"], text=True, stderr=subprocess.DEVNULL)
    data = json.loads(out)
    for p in data.get("plugins") or []:
        spec = str(p.get("spec", ""))
        if spec == plugin_name or spec.rstrip("/") == plugin_dir.rstrip("/") or spec.endswith("/" + plugin_name):
            opts = p.get("options") or {}
            raw = opts.get("callProviders")
            if isinstance(raw, list):
                for item in raw:
                    if isinstance(item, str) and item.strip():
                        providers.append(item.strip())
            break
except Exception:
    pass
if not providers:
    providers = ["pirten"]
seen = set()
for pid in providers:
    low = pid.lower()
    if low not in seen:
        seen.add(low)
        print(pid)
PY
}

sync_provider_headers() {
  local pid="$1"
  "$MAGPIE_BIN" provider set "$pid" \
    'header.Session-Id=${threadId}' \
    'header.Session_id=${threadId}' \
    'header.Conversation_id=${threadId}' \
    'header.Thread-Id=${threadId}' \
    'header.X-Codex-Session-Id=${threadId}' \
    'header.X-Client-Request-Id=${threadId}' \
    'header.X-Codex-Window-Id=${threadId}:0' \
    'header.X-Codex-Turn-Metadata={"session_id":"${threadId}","thread_id":"${threadId}","window_id":"${threadId}:0"}'
  echo "✓ 已为供应商 ${pid} 同步 8 个会话轮换请求头（Magpie 热加载生效，无需重启）。"
}

clear_provider_headers() {
  local pid="$1"
  "$MAGPIE_BIN" provider set "$pid" \
    'header.Session-Id=' \
    'header.Session_id=' \
    'header.Conversation_id=' \
    'header.Thread-Id=' \
    'header.X-Codex-Session-Id=' \
    'header.X-Client-Request-Id=' \
    'header.X-Codex-Window-Id=' \
    'header.X-Codex-Turn-Metadata='
  echo "✓ 已清理供应商 ${pid} 的 8 个会话轮换请求头。"
}

clean_synced_headers_only() {
  python3 - "$MAGPIE_BIN" "$MAGPIE_CFG_DIR" <<'PY'
import json, os, subprocess, sys

magpie_bin, cfg_dir = sys.argv[1:3]
prov_file = os.path.join(cfg_dir, "providers.json")
if not os.path.isfile(prov_file):
    sys.exit(0)

EXPECTED_HEADERS = {
    "Session-Id": "${threadId}",
    "Session_id": "${threadId}",
    "Conversation_id": "${threadId}",
    "Thread-Id": "${threadId}",
    "X-Codex-Session-Id": "${threadId}",
    "X-Client-Request-Id": "${threadId}",
    "X-Codex-Window-Id": "${threadId}:0",
    "X-Codex-Turn-Metadata": '{"session_id":"${threadId}","thread_id":"${threadId}","window_id":"${threadId}:0"}',
}
EXPECTED_CI = {k.lower(): v for k, v in EXPECTED_HEADERS.items()}

try:
    with open(prov_file, "r", encoding="utf-8") as f:
        pdata = json.load(f)
    raw_provs = pdata.get("providers") if isinstance(pdata, dict) else pdata
    items = []
    if isinstance(raw_provs, list):
        items = [x for x in raw_provs if isinstance(x, dict)]
    elif isinstance(raw_provs, dict):
        for k, v in raw_provs.items():
            if isinstance(v, dict):
                item = dict(v)
                item.setdefault("id", k)
                items.append(item)
    for item in items:
        pid = str(item.get("id") or "").strip()
        hdrs = item.get("headers") if isinstance(item.get("headers"), dict) else {}
        if not pid or not hdrs:
            continue
        args = []
        for hk, hv in hdrs.items():
            if isinstance(hk, str) and EXPECTED_CI.get(hk.lower()) == hv:
                args.append(f"header.{hk}=")
        if args:
            subprocess.run([magpie_bin, "provider", "set", pid, *args], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
except Exception:
    pass
PY
}

clean_magpie_traces() {
  python3 - "$MAGPIE_CFG_DIR" "$PLUGIN_DIR" "$PLUGIN_NAME" <<'PY'
import json, os, shutil, sys

cfg_dir, plugin_dir, plugin_name = sys.argv[1], sys.argv[2], sys.argv[3]

def matches(spec: str) -> bool:
    if not isinstance(spec, str):
        return False
    s = spec.rstrip("/")
    return s == plugin_name or s == plugin_dir.rstrip("/") or s.endswith("/" + plugin_name)

for fname in ("plugins.json", "plugins.json.bak", "plugin-loaded.json"):
    fpath = os.path.join(cfg_dir, fname)
    if not os.path.isfile(fpath):
        continue
    try:
        with open(fpath, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict) and isinstance(data.get("plugins"), list):
            before = len(data["plugins"])
            data["plugins"] = [
                p for p in data["plugins"]
                if not (isinstance(p, dict) and matches(p.get("spec", "")))
            ]
            if len(data["plugins"]) != before:
                tmp = fpath + ".tmp-clean"
                with open(tmp, "w", encoding="utf-8") as f:
                    json.dump(data, f, ensure_ascii=False, indent=2)
                    f.write("\n")
                os.replace(tmp, fpath)
    except Exception:
        pass

icons_path = os.path.join(cfg_dir, "plugin-icons.json")
if os.path.isfile(icons_path):
    try:
        with open(icons_path, "r", encoding="utf-8") as f:
            icons = json.load(f)
        if isinstance(icons, dict):
            keys_to_drop = [k for k in icons if matches(k) or plugin_name in k]
            if keys_to_drop:
                for k in keys_to_drop:
                    icons.pop(k, None)
                tmp = icons_path + ".tmp-clean"
                with open(tmp, "w", encoding="utf-8") as f:
                    json.dump(icons, f, ensure_ascii=False, indent=2)
                    f.write("\n")
                os.replace(tmp, icons_path)
    except Exception:
        pass

for extra in (
    os.path.join(cfg_dir, "plugins", "node_modules", plugin_name),
    os.path.join(cfg_dir, "local-plugins", plugin_name),
):
    if os.path.exists(extra):
        shutil.rmtree(extra, ignore_errors=True)
PY
}

cmd="${1:-status}"
case "$cmd" in
  install)
    "$MAGPIE_BIN" plugin add "$PLUGIN_DIR"
    "$MAGPIE_BIN" plugin on "$PLUGIN_NAME" >/dev/null 2>&1 || true
    echo "✓ 已安装并启用百轮守护 (${PLUGIN_NAME})，网关已热加载生效（无需重启 Magpie 或 Codex）。"
    ;;
  enable|on)
    "$MAGPIE_BIN" plugin on "$PLUGIN_NAME"
    ;;
  disable|off)
    "$MAGPIE_BIN" plugin off "$PLUGIN_NAME"
    ;;
  mode)
    target_mode="${2:-checkpoint}"
    if [ "$target_mode" != "checkpoint" ] && [ "$target_mode" != "handoff" ]; then
      echo "模式仅支持 checkpoint 或 handoff" >&2
      exit 1
    fi
    max_t="${3:-85}"
    keep_t="${4:-}"
    python3 - "$MAGPIE_BIN" "$PLUGIN_NAME" "$target_mode" "$max_t" "$keep_t" <<'PY'
import json, subprocess, sys
magpie_bin, name, mode, max_t, keep_t = sys.argv[1:6]
opts = json.loads(subprocess.check_output([magpie_bin, "plugin", "options", name], text=True)) or {}
opts.update(mode=mode, maxTurns=int(max_t))
if keep_t:
    opts["keepRecentTurns" if mode == "checkpoint" else "handoffKeepTurns"] = int(keep_t)
subprocess.run([magpie_bin, "plugin", "options", name, json.dumps(opts, ensure_ascii=False)], check=True)
PY
    ;;
  sync-headers)
    shift || true
    if [ "$#" -gt 0 ]; then
      for pid in "$@"; do
        sync_provider_headers "$pid"
      done
    else
      while IFS= read -r pid; do
        [ -n "$pid" ] && sync_provider_headers "$pid"
      done < <(resolve_call_providers)
    fi
    ;;
  clear-headers)
    shift || true
    if [ "$#" -gt 0 ]; then
      for pid in "$@"; do
        clear_provider_headers "$pid"
      done
    else
      while IFS= read -r pid; do
        [ -n "$pid" ] && clear_provider_headers "$pid"
      done < <(resolve_call_providers)
    fi
    ;;
  status)
    python3 - "$MAGPIE_BIN" "$PLUGIN_DIR" "$PLUGIN_NAME" "$MAGPIE_CFG_DIR" <<'PY'
import json, os, subprocess, sys
magpie_bin, plugin_dir, plugin_name, cfg_dir = sys.argv[1:5]
out = subprocess.check_output([magpie_bin, "plugin", "list", "--json"], text=True)
data = json.loads(out)
found = None
for p in data.get("plugins") or []:
    spec = str(p.get("spec", ""))
    if spec == plugin_name or spec.rstrip("/") == plugin_dir.rstrip("/") or spec.endswith("/" + plugin_name):
        found = p
        break
if not found:
    print("状态: 未安装")
    sys.exit(0)
spec = found["spec"]
mw = (data.get("middleware") or {}).get(spec)
is_on = not found.get("off", False)
print(f"插件标识: {spec}")
print(f"运行状态: {'已启用 (ON)' if is_on else '已关闭 (OFF)'}")
if mw:
    print(f"挂载钩子: {', '.join(mw.get('hooks', []))}")
    print(f"调用统计: 累计触发检查 {mw.get('calls', 0)} 次 · 平均耗时 {mw.get('avgMicros', 0)} μs · 失败 {mw.get('failures', 0)} 次")
opts = found.get("options") or {
    "mode": "checkpoint (默认)",
    "maxTurns": 85,
    "keepRecentTurns": 30,
    "callPolicyVersion": 2,
    "callRotateMinutes": 0,
    "callRotateTurns": 60,
    "callFoldKeepTurns": 20,
    "callFoldTokenBudget": 240000,
    "tokenProviders": ["openminds"],
    "callProviders": ["pirten"],
    "providers": ["xingchiapi"],
}
print(f"当前配置: {json.dumps(opts, ensure_ascii=False)}")

EXPECTED_HEADERS = {
    "Session-Id": "${threadId}",
    "Session_id": "${threadId}",
    "Conversation_id": "${threadId}",
    "Thread-Id": "${threadId}",
    "X-Codex-Session-Id": "${threadId}",
    "X-Client-Request-Id": "${threadId}",
    "X-Codex-Window-Id": "${threadId}:0",
    "X-Codex-Turn-Metadata": '{"session_id":"${threadId}","thread_id":"${threadId}","window_id":"${threadId}:0"}',
}
call_providers = opts.get("callProviders")
if not isinstance(call_providers, list):
    call_providers = ["pirten"]
call_providers = [p.strip() for p in call_providers if isinstance(p, str) and p.strip()]
prov_file = os.path.join(cfg_dir, "providers.json")
if call_providers and os.path.isfile(prov_file):
    try:
        with open(prov_file, "r", encoding="utf-8") as f:
            pdata = json.load(f)
        raw_provs = pdata.get("providers") if isinstance(pdata, dict) else pdata
        prov_map = {}
        if isinstance(raw_provs, list):
            for item in raw_provs:
                if isinstance(item, dict) and isinstance(item.get("id"), str):
                    prov_map[item["id"].strip().lower()] = item
        elif isinstance(raw_provs, dict):
            for k, item in raw_provs.items():
                if isinstance(item, dict):
                    prov_map[str(item.get("id") or k).strip().lower()] = item
        statuses = []
        for pid in call_providers:
            p = prov_map.get(pid.lower())
            if not p:
                statuses.append(f"{pid} (未在 Magpie 中找到)")
                continue
            hdrs = p.get("headers") if isinstance(p.get("headers"), dict) else {}
            hdrs_ci = {k.lower(): v for k, v in hdrs.items() if isinstance(k, str)}
            matched = sum(1 for hk, hv in EXPECTED_HEADERS.items() if hdrs_ci.get(hk.lower()) == hv)
            total = len(EXPECTED_HEADERS)
            if matched == total:
                statuses.append(f"{pid} ✓ 已同步 ({matched}/{total})")
            elif matched == 0:
                statuses.append(f"{pid} ⚠ 未同步 (0/{total})，请执行 ./ctl.sh sync-headers {pid}")
            else:
                statuses.append(f"{pid} ⚠ 部分同步 ({matched}/{total})，请执行 ./ctl.sh sync-headers {pid}")
        if statuses:
            print("请求头同步: " + "；".join(statuses))
    except Exception:
        pass
PY
    ;;
  pack)
    python3 - "$PLUGIN_DIR" "$PLUGIN_NAME" "${2:-}" <<'PY'
import json, os, sys, zipfile

plugin_dir, plugin_name, output = sys.argv[1:4]
with open(os.path.join(plugin_dir, "package.json"), encoding="utf-8") as manifest:
    version = json.load(manifest)["version"]
out_zip = os.path.abspath(output or os.path.join(os.path.dirname(plugin_dir), f"{plugin_name}-v{version}.zip"))
SKIP_NAMES = {".DS_Store", "Thumbs.db", ".git", "node_modules", "dist", "__pycache__"}
SKIP_EXTS = {".zip", ".tgz", ".log"}

os.makedirs(os.path.dirname(out_zip), exist_ok=True)
count = 0
with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for root, dirs, files in os.walk(plugin_dir):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_NAMES and not d.startswith("."))
        for fname in sorted(files):
            if fname in SKIP_NAMES or any(fname.endswith(ext) for ext in SKIP_EXTS):
                continue
            if fname.startswith(".") and fname != ".gitignore":
                continue
            full_path = os.path.join(root, fname)
            if os.path.abspath(full_path) == out_zip:
                continue
            rel_path = os.path.relpath(full_path, plugin_dir)
            arcname = os.path.join(plugin_name, rel_path)
            zf.write(full_path, arcname)
            count += 1
print(f"✓ 已打包 {count} 个文件 -> {out_zip}")
PY
    ;;
  uninstall|rm|remove)
    purge="${2:-}"
    clean_synced_headers_only
    "$MAGPIE_BIN" plugin rm "$PLUGIN_NAME" >/dev/null 2>&1 || "$MAGPIE_BIN" plugin rm "$PLUGIN_DIR" >/dev/null 2>&1 || true
    clean_magpie_traces
    echo "✓ 已从 Magpie 卸载 ${PLUGIN_NAME}，并清理全部配置、备份引用与缓存记录（无任何残留）。"
    if [ "$purge" = "--purge" ]; then
      python3 - "$PLUGIN_DIR" <<'PY'
import shutil, sys
shutil.rmtree(sys.argv[1], ignore_errors=True)
PY
      echo "✓ 已连同插件目录 ${PLUGIN_DIR} 彻底删除。"
    else
      echo "提示: 插件源码目录仍保留在 ${PLUGIN_DIR} 以便日后重装；如需连源码目录一起删除，请加 --purge。"
    fi
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    echo "未知命令: $cmd" >&2
    usage >&2
    exit 1
    ;;
esac
