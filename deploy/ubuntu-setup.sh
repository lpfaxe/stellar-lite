#!/usr/bin/env bash
# Stellar Lite — Ubuntu 初始化（用 root 执行）
# 只装环境，不碰代码/数据；可重复执行。
set -euo pipefail

APP_DIR=${APP_DIR:-/opt/stellar-lite}
DATA_DIR=${DATA_DIR:-/var/lib/stellar-lite}
SVC_USER=${SVC_USER:-stellar}
SWAP_MB=${SWAP_MB:-2048}

log() { printf '\n== %s\n' "$*"; }

[ "$(id -u)" = 0 ] || { echo "请用 root 执行：sudo -i"; exit 1; }
. /etc/os-release
echo "系统：$PRETTY_NAME"

log "1/6 基础包"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl ca-certificates rsync unzip

log "2/6 Node.js >= 22.13"
need=1
if command -v node >/dev/null 2>&1; then
  major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
  [ "$major" -ge 22 ] 2>/dev/null && need=0
fi
if [ "$need" = 1 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
node -v
node -e "require('node:sqlite')" && echo "node:sqlite 可用"

log "3/6 用户与目录"
id -u "$SVC_USER" >/dev/null 2>&1 || useradd -r -m -s /usr/sbin/nologin "$SVC_USER"
mkdir -p "$APP_DIR" "$DATA_DIR"
chown -R "$SVC_USER:$SVC_USER" "$DATA_DIR"
chmod 700 "$DATA_DIR"

log "4/6 swap（${SWAP_MB}MB，已有则跳过）"
if ! swapon --show | grep -q .; then
  fallocate -l "${SWAP_MB}M" /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count="$SWAP_MB" status=none
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
free -h | head -3

log "5/6 时区"
timedatectl set-timezone Asia/Shanghai
date '+%F %T %Z'

log "6/6 完成"
echo "下一步："
echo "  1) 代码放到 $APP_DIR（含 deploy/ 目录）"
echo "  2) 数据放到 $DATA_DIR（characters/ sessions/ config.json state/）"
echo "  3) 运行 bash $APP_DIR/deploy/enable-service.sh"
