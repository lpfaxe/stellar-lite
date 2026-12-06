# deploy/ — 把 Stellar Lite 放到 Ubuntu 服务器（家机只留隧道）

> 架构说明：云端 Ubuntu 服务器运行主实例，家机通过 `scripts/tunnel.mjs` SSH 反向隧道把本机 `127.0.0.1:3002 / 3003`（OneBot / SnowLuma）转发给云端使用。
> 完整部署流程见 [`MIGRATE.md`](MIGRATE.md)。

## 1. 两套 token，别混用

| 文件 | 长度 | 用途 |
|---|---|---|
| `/var/lib/stellar-lite/state/console-token` | 48 hex（49B，含换行） | `POST /api/remote-link` 的 `x-console-token` 请求头 |
| `/var/lib/stellar-lite/state/panel-token.txt` | 8 字符（9B，含换行） | `POST /api/login {"code":"<这 8 位>"}`，换 `set-cookie` 会话 |

- 拿 `panel-token` 当 `x-console-token` 会 401「需要已登录会话或 x-console-token」。
- 不要在任何日志/文档/聊天里打印 token 原文。

验收命令（服务器上执行，输出自行脱敏）：

```bash
CODE=$(cat /var/lib/stellar-lite/state/panel-token.txt)
curl -s -c /tmp/cj -H 'content-type: application/json' \
  -d "{\"code\":\"$CODE\"}" http://127.0.0.1:3400/api/login
curl -s -b /tmp/cj http://127.0.0.1:3400/api/status | head -c 300
```

## 2. systemd 必须给数据目录写权限

`ProtectSystem=strict` 会让 `/var/lib/stellar-lite` 只读，启动几十秒后写 `state/daily-plan.json.tmp` 直接 `EROFS`：

```
errno: -30, code: 'EROFS', syscall: 'open',
path: '/var/lib/stellar-lite/state/daily-plan.json.tmp-...'
```

单元里必须有：

```ini
ProtectSystem=strict
ReadWritePaths=/var/lib/stellar-lite
```

确认：`systemctl cat stellar-lite | grep ReadWrite`。

## 3. 从家机往云上推文件

本机没有 `ssh.exe`，建议统一通过复用 `scripts/maint/transport.mjs`（内置 `data/state/ssh/known_hosts.json` SHA-256 主机指纹校验，防止 MITM）在临时脚本里上传与执行命令；原切云临时脚本 `scripts/.tmp-remote.mjs` 等已按安全规范清理。

- **在 Git Bash 下传 Linux 路径必带 `MSYS_NO_PATHCONV=1`**：不加时 Git Bash 会把 `/root/x` 转成 `C:\Users\...`，远端会出现带反斜杠的错误文件名。
- **传完必须回读校验**：`md5sum` 或 `stat -c '%s %a %n'`，与本地对齐才算成功；「命令没报错」不等于文件到位。

## 4. 隧道与守护（家机）

- `scripts/tunnel.mjs`：通过 SSH 连 `<YOUR_SERVER_IP>:22`（传 `--host` 或 `ECS_HOST`），把远端 `127.0.0.1:3002/3003` 转回本机，另把远端 `3400` 映射到本机 `3401`（控制台入口）。
- `scripts/tunnel-keepalive.mjs`：守 `tunnel.mjs` 子进程，退出 10 秒重启；pid 单实例（`data/state/tunnel-keepalive.pid`）；日志 `data/logs/tunnel.log`。
- `scripts/start-tunnel.vbs`：隐藏窗口起 keepalive，Startup 里的 `StellarLite-Keepalive.vbs` 指向它。
- **家机不能再起本机实例**（`start-service.vbs` / `keepalive-watchdog.mjs`）：会和云端抢同一个 OneBot WS，实测表现为两边都掉线、回复重复。

自检：

```bash
tail -20 data/logs/tunnel.log     # 应有「SSH 已连接」「控制台已映射」「远程 … 已指向本机」
cat data/state/tunnel-keepalive.pid
```

## 5. 网关与端口隔离

| 端口 | 归属 | 谁能动 |
|---|---|---|
| 云端 `127.0.0.1:3400` | 本项目 systemd | 可 `systemctl restart stellar-lite` |
| 家机 `127.0.0.1:3002 / 3003` | SnowLuma | **只读，禁止停止/重启** |
| 家机 `127.0.0.1:3401` | 隧道映射的云端控制台 | 可访问 |
| `3000 / 3001 / 5099` | 原版 Stellar / SnowLuma WebUI | **禁止触碰** |

## 6. 回滚

1. 家机：把 Startup 的 `StellarLite-Keepalive.vbs` 恢复为指向 `start-service.vbs`，再 `node scripts/keepalive-watchdog.mjs`（注意先停隧道，否则抢 3003）。
2. 云端：`systemctl stop stellar-lite`，代码回退至升级前备份目录后重新启动。
3. 数据：`/var/lib/stellar-lite` 独立于代码，回退代码不影响数据；升级前后都建议先 `tar czf` 一份。

## 7. 可选：Tailscale 私网远程访问控制台（零公网暴露）

如希望不开放公网 `3400` 端口、免域名备案即可在手机与电脑稳定访问云端控制台，可在云端接入 Tailscale 私网：

1. **安装并启动（Ubuntu 22.04 官方 APT 源 + 保护既有 DNS）**：
   ```bash
   curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/jammy.noarmor.gpg | tee /usr/share/keyrings/tailscale-archive-keyring.gpg >/dev/null
   curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/jammy.tailscale-keyring.list | tee /etc/apt/sources.list.d/tailscale.list >/dev/null
   apt-get update && apt-get install -y tailscale
   systemctl enable --now tailscaled
   tailscale up --hostname=stellar-lite --accept-dns=false
   ```
2. **开启仅限 Tailnet 的私网反向代理（切勿开 `funnel`）**：
   ```bash
   tailscale serve --bg --http=80 http://127.0.0.1:3400
   # 若已在 Tailscale Admin 后台开启 HTTPS 证书，可改用：
   # tailscale serve --bg --https=443 http://127.0.0.1:3400
   ```
3. **（可选）放行 Tailnet 私网设备写入权限**：
   控制台对非本机回环来源默认只读；若需通过 Tailscale 在手机/外网修改配置，可在登录控制台「安全与访问控制」或通过本机接口将 `["100.", "fd7a:115c:a1e0:"]` 写入 `/var/lib/stellar-lite/state/remote-allow.json`。
4. **访问方式**：使用 `http://stellar-lite.<你的tailnet>.ts.net`（或开启 HTTPS 后的 `https://` 地址）访问；`tailscale serve` 按域名路由，直接访问裸 IP 会返回 `404`。

## 8. 云端记忆与核心数据自动回传本地备份

- **自动调度**：`scripts/tunnel-keepalive.mjs` 在启动 15 秒后及每 15 分钟自动执行 `scripts/cloud-backup.mjs`（设 `STELLAR_CLOUD_BACKUP_INTERVAL_MS=0` 可关闭）。
- **手动触发**：`npm run cloud:backup`（需先传 `--host`、设 `ECS_HOST` 或配好 `memory.remoteMaintenance.sshTarget`；无更新秒跳过）或 `npm run cloud:backup:force`。
- **一致性与安全边界**：
  - 在云端以 `stellar` 身份执行 `SQLite VACUUM INTO` + `PRAGMA integrity_check`，不影响云端在线写入，也不污染文件属主。
  - 仅拉回记忆库（`characters/*/memory/memory.db`）、人设卡、`images`、`inbox`、`sessions`、`notepad`、`safety-boundary.md` 及非密钥 `state/` 文件；严密排除 `config.json`、`console-token`、`panel-token.txt`、`bili-credentials.json` 等所有密钥。
- **本地落盘位置**：
  - 最新完整镜像：`data/backups/cloud-sync/latest/`
  - 历史快照压缩包（默认滚动保留最新 14 份）：`data/backups/cloud-sync/snapshots/cloud-backup-*.tar.gz`
