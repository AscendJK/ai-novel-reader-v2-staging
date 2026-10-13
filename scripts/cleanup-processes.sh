#!/usr/bin/env bash
# 清理 AI Novel Reader 残留进程（Unix / macOS）
# 被 start.sh / start-backend.sh / stop.sh 调用（含打包后端包内的 start.sh）
#
# 清理对象（只认本项目，避免误杀其他项目的 node/python）：
#   1. Python 进程：命令行含 tts-worker.py（服务端 TTS 推理常驻进程）
#   2. Node.js 进程：命令行含本项目路径（前端 dev / 绝对路径起的后端 / worker）
#   3. 兜底：占用本项目端口 (8443/5173/5174) 的 node 进程
#      固有代价（与 scripts/cleanup-processes.ps1 同一份）：5173/5174 是 Vite 的默认端口，
#      别的项目正好占着它时会被一起停掉。这是"相对路径启动、命令行里不带项目路径"那种起法
#      唯一的接住方式（start.sh:69 / start-backend.sh:80 就是这么起的），所以留着；
#      要改就得先把那两处换成绝对路径起法，再摘掉端口那两条。
# 所有匹配都先验证进程类型（comm 名），防止误杀同目录下其他程序。
# 与 .ps1 保持同一条认人规则：以前这里并着 `pgrep -f "server/index\.js"`，那是任何项目都
# 可能有的文件名 —— 第 5 行承诺的"不误杀其他项目"当时并没兑现（round 3 R-76 在 .ps1 上
# 已经把它摘掉并写了理由，这次是把同一刀同步到 Unix 这边，R3-24）。
PROJ_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORTS="8443 5173 5174"
FOUND=0

# pgrep -f 使用扩展正则：转义路径中的特殊字符，避免误匹配
escape_regex() { printf '%s' "$1" | sed 's/[][\\.*^$()+?{|}]/\\&/g'; }
PROJ_RE="$(escape_regex "$PROJ_DIR")"

is_node() { case "$(ps -p "$1" -o comm= 2>/dev/null || true)" in *node*) return 0 ;; *) return 1 ;; esac; }
is_py() { case "$(ps -p "$1" -o comm= 2>/dev/null || true)" in python*|py*) return 0 ;; *) return 1 ;; esac; }

kill_if() {
  local pid="$1" name="$2"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    echo "  Stopping $name PID $pid"
    kill -9 "$pid" 2>/dev/null || true
    FOUND=1
  fi
}

# 1) 按命令行精确匹配（验证进程类型后再杀）
for pid in $(pgrep -f "tts-worker\.py" 2>/dev/null); do
  is_py "$pid" && kill_if "$pid" "python(tts-worker.py)"
done
for pid in $(pgrep -f "$PROJ_RE" 2>/dev/null); do
  is_node "$pid" && kill_if "$pid" "node(project dir)"
done

# 2) 端口兜底（lsof 可用时）：验证是 node 才杀
if command -v lsof >/dev/null 2>&1; then
  for port in $PORTS; do
    pid=$(lsof -ti:"$port" 2>/dev/null | head -1 || true)
    if [ -n "$pid" ] && is_node "$pid"; then
      kill_if "$pid" "node(port $port)"
    fi
  done
fi

if [ "$FOUND" -eq 0 ]; then echo "  No leftover processes found."; fi
