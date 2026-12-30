#!/usr/bin/env bash
# ============================================================
# build-fpk.sh — 组装 ai-app-portal 的飞牛 FPK 包（原生形态）
#
# 形态（app-develop-internal.skill §8，v0.3 定稿）：
#   - 原生 FPK：载荷 = deploy/native 自包含包（自带 glibc Node 22 + 按目标
#     C 库编译的 better-sqlite3），运行时依赖声明 install_dep_apps=python312
#   - 双入口并存：飞牛桌面图标经统一网关（/app/ai-app-portal + app.sock）同源
#     iframe 打开，同时保留向导可配的独立 TCP 端口（wizard_port，默认 8080）
#   - 签名：提供 FPK_KEY + FPK_CERT（开发者私钥/证书 PEM 文件路径）且未设
#     FPK_NOSIGN=1 时，调用官方 fnpack 产出已签名 .fpk（含 META-INF 签名）；
#     否则降级产未签名包（本地调试）。
#
# 包源：fpk-root/（manifest 内 __VERSION__/__PLATFORM__ 占位符）
# 用法：./build-fpk.sh <版本号> <x86|arm|all> [原生包tar.gz路径]
#   例：FPK_KEY=./developer.key FPK_CERT=./developer.crt ./build-fpk.sh 0.3.4 all
# 前置：deploy/native/dist 下有对应版本与架构的原生包（缺省自动查找）。
# ============================================================
set -euo pipefail

VERSION="${1:?用法: ./build-fpk.sh <版本号> <x86|arm|all> [原生包tar.gz路径]}"
PLATFORMS="${2:-all}"
NATIVE_TARBALL="${3:-}"
ROOT="$(cd "$(dirname "$0")" && pwd)"
NATIVE_DIST="$ROOT/../native/dist"
OUT="$ROOT/dist"
REPO="$(cd "$ROOT/../.." && pwd)"

case "$PLATFORMS" in x86|arm|all) ;; *) echo "✗ 平台参数必须是 x86|arm|all" >&2; exit 1;; esac
[ -d "$ROOT/fpk-root" ] || { echo "✗ 缺少包源目录 $ROOT/fpk-root" >&2; exit 1; }
mkdir -p "$OUT"
TMP_DIRS=()
trap 'if [ "${#TMP_DIRS[@]}" -gt 0 ]; then rm -rf -- "${TMP_DIRS[@]}"; fi' EXIT

build_one() {
  local platform="$1"   # fnOS platform 值：x86 | arm
  local arch            # 原生包架构：amd64 | arm64
  case "$platform" in
    x86) arch=amd64 ;;
    arm) arch=arm64 ;;
  esac

  # ① 原生包定位（显式参数 > dist 目录按版本+架构查找）
  local tarball="$NATIVE_TARBALL"
  if [ -z "$tarball" ]; then
    tarball="$NATIVE_DIST/ai-app-portal-native_${VERSION}_linux_${arch}.tar.gz"
  fi
  if [ ! -f "$tarball" ]; then
    echo "✗ 缺少原生包 $tarball" >&2
    echo "  先执行 ./deploy/native/build-native.sh linux/${arch}，或把 tar.gz 路径作为第三个参数传入" >&2
    exit 1
  fi

  local tmp_root stage pack_out
  tmp_root="$(mktemp -d)"
  TMP_DIRS+=("$tmp_root")
  stage="$tmp_root/ai-app-portal"
  pack_out="$tmp_root/out"
  mkdir -p "$stage" "$pack_out"

  # ② 模板 + 占位符（manifest 版本 / 平台）
  cp -R "$ROOT/fpk-root/." "$stage/"
  [ -f "$REPO/LICENSE" ] && cp "$REPO/LICENSE" "$stage/LICENSE"
  mkdir -p "$stage/wizard"   # git 不跟踪空目录，fnpack 必检项，打包时补齐
  grep -rl "__VERSION__\|__PLATFORM__" "$stage" | while read -r f; do
    sed -i.bak -e "s|__VERSION__|${VERSION}|g" -e "s|__PLATFORM__|${platform}|g" "$f" && rm -f "$f.bak"
  done

  # ③ 载荷：原生自包含包 → app/server/（安装后 $TRIM_APPDEST/server）
  mkdir -p "$stage/app"
  tar -xzf "$tarball" -C "$stage/app"
  mv "$stage/app/ai-app-portal-native_${VERSION}_linux_${arch}" "$stage/app/server"
  # 开发指南/平台文档随包（guideRouter 定位 <载荷根>/assets/；旧 native 包亦补齐）
  mkdir -p "$stage/app/server/assets"
  cp "$REPO/ai-app-portal-docs/app-develop.skill-v0.3.md" \
     "$REPO/README.md" \
     "$REPO/ai-app-portal-docs/app-develop-internal.skill.md" \
     "$stage/app/server/assets/"

  # ④ 剔除编译进 dist 的测试文件与缓存（不随包分发）
  rm -rf "$stage/app/server/dist/__tests__"
  find "$stage" \( -name '.DS_Store' -o -name 'Thumbs.db' -o -name '._*' -o -name '*.bak' \) -delete 2>/dev/null || true

  # ⑤ 图标（包根 ICON.PNG/ICON_256.PNG + 入口 images/icon_{0}.png）
  cp "$ROOT/icon_64.png" "$stage/ICON.PNG"
  cp "$ROOT/icon_256.png" "$stage/ICON_256.PNG"
  mkdir -p "$stage/app/ui/images"
  cp "$ROOT/icon_64.png" "$stage/app/ui/images/icon_64.png"
  cp "$ROOT/icon_256.png" "$stage/app/ui/images/icon_256.png"
  chmod 755 "$stage/cmd/"* "$stage/app/server/start.sh" "$stage/app/server/bin/node"
  [ -f "$stage/app/server/bin/bwrap" ] && chmod 755 "$stage/app/server/bin/bwrap"

  # ⑥ 打包：
  #    - 当提供 FPK_KEY + FPK_CERT 且未指定 FPK_NOSIGN=1 时，调用官方 fnpack 产出已签名 .fpk
  #      （内含 META-INF/developer.crt、signature.json、checksums.json）
  #    - 未提供签名凭据时：优先 fnpack --nosign，无 fnpack 时回退兼容 tar.gz 打包（本地调试）
  local out="$OUT/ai-app-portal_${VERSION}_${platform}.fpk"
  rm -f "$out"
  export COPYFILE_DISABLE=1

  if [ "${FPK_NOSIGN:-0}" != "1" ] && [ -n "${FPK_KEY:-}" ] && [ -n "${FPK_CERT:-}" ]; then
    if ! command -v fnpack >/dev/null 2>&1; then
      echo "✗ 已提供 FPK_KEY/FPK_CERT 要求签名，但未在 PATH 中找到 fnpack" >&2
      exit 1
    fi
    ( cd "$pack_out" && fnpack build --key "$FPK_KEY" --cert "$FPK_CERT" -d "$stage" )
    local fpk_raw
    fpk_raw="$(find "$pack_out" -maxdepth 2 -name '*.fpk' | head -n 1)"
    if [ -z "$fpk_raw" ] || [ ! -f "$fpk_raw" ]; then
      echo "✗ fnpack build 未产出 .fpk 文件" >&2
      exit 1
    fi
    mv "$fpk_raw" "$out"
    echo "✓ 产出（已签名，fnpack）: ${out}（platform=${platform}，载荷 ${tarball##*/}）"
    return 0
  fi

  if command -v fnpack >/dev/null 2>&1; then
    ( cd "$pack_out" && fnpack build --nosign -d "$stage" )
    local fpk_raw
    fpk_raw="$(find "$pack_out" -maxdepth 2 -name '*.fpk' | head -n 1)"
    if [ -z "$fpk_raw" ] || [ ! -f "$fpk_raw" ]; then
      echo "✗ fnpack build --nosign 未产出 .fpk 文件" >&2
      exit 1
    fi
    mv "$fpk_raw" "$out"
    echo "✓ 产出（未签名，fnpack）: ${out}（platform=${platform}，载荷 ${tarball##*/}）"
    return 0
  fi

  # 兜底（无 fnpack 本地环境）：手动组装对齐官方格式的未签名 .fpk
  ( cd "$stage/app" && tar --no-xattrs -czf "$stage/app.tgz" \
      --exclude='.DS_Store' --exclude='Thumbs.db' --exclude='__MACOSX' --exclude='._*' --exclude='*.bak' \
      server ui -C "$stage" config )
  rm -rf "$stage/app"
  local md5 width
  md5="$(md5 -q "$stage/app.tgz" 2>/dev/null || md5sum "$stage/app.tgz" | awk '{print $1}')"
  width="$(awk -F= '{k=$1; sub(/[ \t]+$/,"",k); if(length(k)>w) w=length(k)} END{print w+0}' "$stage/manifest")"
  awk -F= -v w="$width" '{k=$1; sub(/[ \t]+$/,"",k); v=substr($0, index($0,"=")+1); sub(/^[ ]/,"",v); printf "%-*s = %s\n", w, k, v}' \
      "$stage/manifest" > "$stage/manifest.packed"
  printf '%-*s = %s\n' "$width" "checksum" "$md5" >> "$stage/manifest.packed"
  mv "$stage/manifest.packed" "$stage/manifest"
  local extras=(app.tgz cmd config ICON.PNG ICON_256.PNG manifest wizard)
  [ -f "$stage/LICENSE" ] && extras+=(LICENSE)
  ( cd "$stage" && tar --no-xattrs -czf "$out" --exclude='.DS_Store' --exclude='._*' "${extras[@]}" )
  echo "✓ 产出（未签名，tar 兜底）: ${out}（platform=${platform}，载荷 ${tarball##*/}，checksum=${md5}）"
}

for p in $([ "$PLATFORMS" = all ] && echo "x86 arm" || echo "$PLATFORMS"); do
  echo "=== platform=$p ==="
  build_one "$p"
done

echo "⚠ 真机验证清单：安装 → 飞牛桌面图标经统一网关 /app/ai-app-portal（app.sock）同源内嵌打开 → 局域网亦可直连 http://NAS:wizard_port → 启停/状态（停止后回收 app.sock）→ 初始管理员密码在数据目录 app.log（TRIM_PKGVAR）"
