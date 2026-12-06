# Stellar Lite 迁到阿里云 Ubuntu（QQ 留家）

> 目标架构：**Lite 在云上跑**（24h 在线，夜里自己跑记忆维护/日报），**家里 Windows 只开 QQNT + SnowLuma 当 QQ 网关**，两边用反向隧道连。
>
> 必须接受的代价（先说清楚）：
> 1. **家里电脑关机 = QQ 掉线**。Lite 不会崩，只是连不上 SnowLuma，起来后自动重连；关机期间的消息腾讯**不补发**（群消息基本丢，私聊可能补一部分）。
> 2. 云上同一时刻**只能有一个 Lite** 连 SnowLuma。家里那个必须先停掉并取消开机自启，否则两边抢同一个 OneBot 连接。
> 3. 鱼缸小镇（town.bridge）依赖 Windows 插件路径，云上**必须先关**，否则启动报 plugin_missing。
> 4. 控制台 3400 **不开公网**，用 SSH 端口转发访问。

产物清单（都在 `deploy/` 下，本次新增，未改任何现有代码）：

| 文件 | 干什么 |
| --- | --- |
| `ubuntu-setup.sh` | 装 Node 22、建用户、建目录、加 2G swap、设时区（root 执行一次） |
| `stellar-lite.service` | systemd 单元模板（沙箱 + 自动重启） |
| `enable-service.sh` | 生成并启用 systemd 服务，顺手清掉 `stop-service.flag` |
| `patch-config.mjs` | 把 Windows 版 config.json 改成 Linux 形态（清 Windows 路径、关小镇、绑回环） |
| `pack-for-server.ps1` | 在家机打包（排除 node_modules / 日志 / 备份 / 停止标记） |
| `windows-tunnel.bat` | 家机反向隧道，断线 10 秒重连 |

---

## 0. 先有登录方式

云服务器**只能用密钥登录**（密码登录会被人扫）。第一次先在阿里云控制台设好密钥对，或用 Workbench 网页终端进去改。

后面的命令都在服务器上执行；`sudo -i` 切 root。

---

## 1. 阿里云控制台（手机上就能点，5 件事）

### 1.1 安全组只留 22，并且限来源

点「**安全组**」→ 入方向：

- 删掉或收紧 22 端口：来源改成**你现在的公网 IP**（家里/学校出口）。不确定就填 `0.0.0.0/0` 先迁移完再收紧。
- **不要**给 3400、3002、3003 加规则。它们是回环口，靠隧道走，公网永远不该看到。

### 1.2 挂一块加密数据盘（可选但推荐）

点「**挂载云盘**」→ 新建云盘：40 GiB、ESSD、**勾选「加密」（用 KMS）**。

⚠️ 加密只在创建时能选，建好不能改；系统盘那块 20G 已经是未加密的，别指望再加密它。

挂载后 SSH 进去：

```bash
lsblk                      # 新盘一般是 /dev/vdb
mkfs.ext4 /dev/vdb         # 只做一次，别对数据盘重复做
mkdir -p /var/lib/stellar-lite
mount /dev/vdb /var/lib/stellar-lite
blkid /dev/vdb             # 抄下 UUID=...
echo 'UUID=<抄来的> /var/lib/stellar-lite ext4 defaults,nofail 0 2' >> /etc/fstab
df -h /var/lib/stellar-lite
```

不想挂盘也行：数据就放系统盘，先把 `/var/lib/stellar-lite` 当普通目录（步骤一样，跳过 mount）。

### 1.3 不要点「更换操作系统」

你截图里那个菜单：**更换操作系统会把整机重装**，数据全没。不需要它。

### 1.4 记下 IP

公网 `<YOUR_SERVER_IP>`（会随重启变，建议绑定弹性公网 IP，不然改隧道脚本）。

### 1.5 费用

按量付费的 2C2G 约 ¥0.1–0.2/小时，记得看余额；试用到期前把数据导出来（见第 9 节）。

---

## 2. 本地打包（Windows PowerShell）

```powershell
cd <PATH_TO_STELLAR_LITE>
powershell -ExecutionPolicy Bypass -File deploy\pack-for-server.ps1
```

产出 `dist/stellar-lite-<时间戳>.zip`（不含 node_modules，通常 8–15 MB）。

---

## 3. 上传

任选一种：

**A. Workbench 文件传输**（推荐，手机上也能点）：控制台 → Workbench 远程连接 → 打开会话 → 右上角「文件」→ 上传 zip 到 `/root/`。

**B. 本机 scp**：

```powershell
scp -P 22 "<PATH_TO_STELLAR_LITE>\dist\stellar-lite-*.zip" root@<YOUR_SERVER_IP>:/root/
```

---

## 4. 服务器初始化

```bash
sudo -i
apt-get install -y unzip
unzip -o /root/stellar-lite-*.zip -d /tmp/stellar-pack
bash /tmp/stellar-pack/deploy/ubuntu-setup.sh
```

跑完应该看到：

- `node -v` → v22.x
- `node:sqlite 可用`
- `free -h` 里 Swap 有 2.0Gi

---

## 5. 放代码、放数据

### 5.1 代码

```bash
rsync -a --delete /tmp/stellar-pack/ /opt/stellar-lite/
ls /opt/stellar-lite/index.js /opt/stellar-lite/deploy
```

（`--delete` 只作用于 /opt/stellar-lite，别手滑写成 / 。）

### 5.2 数据（从家里拷）

需要：`characters/`（含 memory.db）、`sessions/`、`config.json`、`state/panel-token.txt`。

**不要**带 `data/state/stop-service.flag`（带上就是启动即退出，PITFALLS #010），也不要带 `logs/`、`backups/`、`media/`。

家机上打包：

```powershell
cd <PATH_TO_STELLAR_LITE>
Compress-Archive -Path data\characters, data\sessions, data\config.json, data\state\panel-token.txt -DestinationPath $env:TEMP\stellar-data.zip -Force
scp $env:TEMP\stellar-data.zip root@<YOUR_SERVER_IP>:/root/
```

⚠️ 打包前务必先停家里的 Lite（第 7.1 节），否则 memory.db 可能拷到写一半的状态。

服务器上解开：

```bash
cd /var/lib/stellar-lite
unzip -o /root/stellar-data.zip
ls characters sessions config.json state/panel-token.txt
```

### 5.3 改配置

```bash
STELLAR_LITE_HOME=/var/lib/stellar-lite node /opt/stellar-lite/deploy/patch-config.mjs
grep -E '"httpUrl"|"wsUrl"|"host"' /var/lib/stellar-lite/config.json
```

它做四件事并只打印改了哪些键（不打印任何密钥）：`console.host=127.0.0.1`、清空 `snowluma.homeDir/qqExePath`、`town.bridge.enabled=false`、写回 0600。

地址应为 `http://127.0.0.1:3002` / `ws://127.0.0.1:3003`（隧道穿过来的口，代码零改动）。

### 5.4 依赖（可选）

核心不装也能跑；装了才有 resvg（出图）和 pdfjs（读 PDF）：

```bash
cd /opt/stellar-lite
npm install --omit=dev --registry=https://registry.npmmirror.com
```

---

## 6. 起服务

```bash
bash /opt/stellar-lite/deploy/enable-service.sh
journalctl -u stellar-lite -n 50 --no-pager
```

预期：

- `systemctl status stellar-lite` → active (running)
- 日志出现「控制台已启动：http://127.0.0.1:3400」
- 此时 QQ 还**不会**连上（隧道没起），日志里有 ws 连接失败，正常

常用命令：

```bash
systemctl restart stellar-lite
systemctl stop stellar-lite
journalctl -u stellar-lite -f
```

---

## 7. 家里的 QQ 网关 + 隧道

### 7.1 先停掉家里的 Lite，并取消自启（关键）

```powershell
cd <PATH_TO_STELLAR_LITE>
node scripts/service-ctl.mjs stop
node scripts/service-ctl.mjs uninstall-autostart
tasklist | findstr /i node
```

确认 3400 没在听、node 进程里没有 Lite 了。**不取消自启的话，家里一重启就抢回 QQ 连接**，云上会反复掉线。

### 7.2 生成密钥并贴到服务器

```powershell
ssh-keygen -t ed25519 -f $env:USERPROFILE\.ssh\stellar_ecs -N '""'
type $env:USERPROFILE\.ssh\stellar_ecs.pub
```

把输出那一行贴进服务器 `~/.ssh/authorized_keys`（一行，别换行）：

```bash
mkdir -p ~/.ssh && chmod 700 ~/.ssh
echo '<贴进来>' >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
```

### 7.3 起隧道

双击 `deploy\windows-tunnel.bat`（或放进「启动」文件夹 / 任务计划「登录时」）。

服务器上验证：

```bash
ss -tlnp | grep -E '3002|3003'
```

看到两个 127.0.0.1 的监听 = 隧道通了。然后：

```bash
systemctl restart stellar-lite
journalctl -u stellar-lite -n 80 --no-pager | grep -iE 'ws|qq|login'
```

### 7.4 看控制台（不开公网）

家机 PowerShell：

```powershell
ssh -N -L 3400:127.0.0.1:3400 -i $env:USERPROFILE\.ssh\stellar_ecs root@<YOUR_SERVER_IP>
```

浏览器开 `http://127.0.0.1:3400`，用原来的口令（`state/panel-token.txt` 里那个）登录。

---

## 8. 验收清单（逐条打勾）

1. `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3400/login.css` → 200
2. 控制台总览：`qq.wsConnected` / `httpOnline` / `loggedIn` 全 true，selfId = <YOUR_BOT_QQ>
3. 手机 QQ 给 <YOUR_BOT_NAME> 发一句 → 她回一句（端到端通了）
4. 群里 @ 她一次 → 有回应
5. `ls -l /var/lib/stellar-lite/data/memory/memory.db` → 有文件且在长大
6. 第二天看 `job_state`：`dream` / `window` 当天 state=done
7. 重启演练：`reboot` 后 `systemctl status stellar-lite` 自动起来；隧道重连后 QQ 恢复
8. 关掉家机网络 1 分钟再恢复 → 隧道自动重连，Lite 不需要重启

---

## 9. 备份

每天一次，只备数据，不备代码：

```bash
cat > /usr/local/bin/stellar-backup.sh <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
D=/var/lib/stellar-lite
OUT=/var/backups/stellar
mkdir -p "$OUT"
TS=$(date +%Y%m%d-%H%M)
tar czf "$OUT/stellar-data-$TS.tgz" -C "$D" characters sessions config.json state
find "$OUT" -name 'stellar-data-*.tgz' -mtime +7 -delete
EOF
chmod +x /usr/local/bin/stellar-backup.sh

cat > /etc/cron.d/stellar-backup <<'EOF'
17 4 * * * root /usr/local/bin/stellar-backup.sh
EOF
```

再把 `/var/backups/stellar` 定期下载到本机（或推到加密的 OSS）。**memory.db 是唯一不可再生的东西**，丢了就是她失忆。

---

## 10. 回滚（云上不灵时）

1. 云上：`systemctl stop stellar-lite && systemctl disable stellar-lite`
2. 家机：`node scripts/service-ctl.mjs install-autostart` → `node scripts/service-ctl.mjs start`
3. 关掉隧道脚本
4. 家机上如果有比云上新的数据，反向拷回来再起

顺序不能反：**先停一边，再起另一边**，否则两边同时连 SnowLuma。

---

## 11. 已知限制（不是故障）

- 家机关机期间：QQ 消息不补，她的"今天有人找我"会缺一段。
- 小镇功能关闭（`town.bridge.enabled=false`），要用得回家里那套。
- 夜里 B站/空间的定时动作照跑（如果开着），想静默要去配置里关 `bili.night` / `qzone`。
- `data/logs` 没搬：服务器从零开始记日志，这是故意的（只搬必要数据）。
- 图片/文件柜（`files/`、`media/`）没搬，历史附件会找不到；需要的话单独拷 `data/files`。
