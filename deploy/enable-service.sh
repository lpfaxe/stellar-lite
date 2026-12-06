#!/usr/bin/env bash
# 安装并启动 systemd 服务（代码与数据就位后执行，root）
set -euo pipefail

APP_DIR=${APP_DIR:-/opt/stellar-lite}
DATA_DIR=${DATA_DIR:-/var/lib/stellar-lite}
SVC_USER=${SVC_USER:-stellar}

[ "$(id -u)" = 0 ] || { echo "请用 root 执行"; exit 1; }
[ -f "$APP_DIR/index.js" ] || { echo "缺少 $APP_DIR/index.js"; exit 1; }
[ -f "$DATA_DIR/config.json" ] || { echo "缺少 $DATA_DIR/config.json"; exit 1; }
[ -d "$DATA_DIR/characters" ] || { echo "缺少 $DATA_DIR/characters"; exit 1; }

if [ -f "$DATA_DIR/state/stop-service.flag" ]; then
  echo "发现 stop-service.flag（停止标记），已删除，否则启动即退出"
  rm -f "$DATA_DIR/state/stop-service.flag"
fi

chown -R "$SVC_USER:$SVC_USER" "$DATA_DIR"
[ -f "$DATA_DIR/config.json" ] && chmod 600 "$DATA_DIR/config.json"
[ -f "$DATA_DIR/state/panel-token.txt" ] && chmod 600 "$DATA_DIR/state/panel-token.txt"

sed -e "s#@APP_DIR@#$APP_DIR#g" \
    -e "s#@DATA_DIR@#$DATA_DIR#g" \
    -e "s#@SVC_USER@#$SVC_USER#g" \
    "$APP_DIR/deploy/stellar-lite.service" > /etc/systemd/system/stellar-lite.service

systemctl daemon-reload
systemctl enable --now stellar-lite
sleep 3
systemctl --no-pager --full status stellar-lite | head -20
echo
echo "查看日志：journalctl -u stellar-lite -f"
echo "本机状态：curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3400/login.css"
