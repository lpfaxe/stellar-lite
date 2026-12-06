# 远程记忆维护（服务器跑重活，本地照常聊天）

> 目标：夜晚的记忆维护（整理、做梦、复盘、侧写）放到云服务器上跑；QQ 聊天、B站、空间、小镇仍在本地跑。
> 适用范围：Stellar Lite（`<PATH_TO_STELLAR_LITE>`）。

## 1. 为什么需要「交接」而不是「共享」

记忆库是一个 SQLite 文件（`data/characters/<id>/memory/memory.db`，WAL 模式，`core/memory/memory-db.js:40-47`）。
SQLite 没有跨机共享写的能力：两台机器同时写 = 库损坏。历史事故的类型是「静默写坏」，比报错更糟。

因此选 **单写者交接**：

1. 本地服务停着 → 把库快照（`VACUUM INTO`，不是文件拷贝，因为 WAL 里可能有未落盘页）传到服务器；
2. 服务器在同一份库上跑维护，产出新的库；
3. 本地下次启动前，校验「本地库自快照之后没再变过」，再整体换回。

放弃的方案：
- 服务器常驻一份库、本地实时读写 → 需要把记忆库重构成远程服务 API，工程量大且每个记忆调用都要过网络；
- 只回传派生行做合并 → 记忆表主键自增，跨机合并必然撞号。

## 2. 链路在哪里

| 环节 | 文件 | 说明 |
| --- | --- | --- |
| 维护作业本体 | `core/memory/service.js:639-691` `runMaintenance()` | 服务器调用的是**同一个函数**，不是第二套实现 |
| 单次执行器 | `scripts/maint/run-once.mjs` | 建 paths/config/logger/MemoryService，自建 `askDream` 走 LlmClient |
| 快照与装回 | `scripts/maint/lib.mjs` | `snapshotDb` / `integrityCheck` / `buildManifest` / `installDb` |
| 交接编排 | `scripts/maint/sync.mjs` | 配置、状态、单写者守卫、上传下载 |
| SSH 传输 | `scripts/maint/transport.mjs` | 纯 JS `ssh2`（本机没有 ssh.exe） |
| 服务器部署 | `scripts/maint/deploy-server.mjs` | 装 Node 22 + 只上维护需要的代码 |
| 启动钩子 | `scripts/service-ctl.mjs` `startService()` | 服务启动前跑一次交接，失败只警告不阻断 |

维护只依赖记忆库和 `data/state/contacts.json`，**不读会话、不碰 QQ**——所以两边跑同一份函数，行为一致。

## 3. 配置

`data/config.json`：

```json
{ "memory": { "remoteMaintenance": {
  "enabled": true,
  "sshTarget": "root@<YOUR_SERVER_IP>",
  "keyPath": "<dataDir>/state/ssh/id_ed25519",
  "appDir": "/opt/stellar-lite",
  "dataDir": "/var/lib/stellar-lite",
  "jobs": ["dream", "review", "profile"],
  "timeoutMs": 900000,
  "keepSnapshots": 3
} } }
```

- `enabled:false` → 一切照旧，本地跑维护（默认）。
- `jobs:[]` → 只跑纯代码的切分/场景维护，零模型调用（用来验证链路，不花钱）。
- `keepSnapshots` → 服务器和本地各留几份快照/备份。

`windowHour` 默认 0 点（`run-once` 的默认），所以服务器半夜跑不会被 `dreamDue` 的 06:30 门槛拦掉。

## 4. 服务器上装什么

```bash
# 1) 本机生成部署密钥（已生成，公钥见下）
#    data/state/ssh/id_ed25519.pub
# 2) 把公钥贴进服务器（阿里云 Workbench 里执行）
mkdir -p /root/.ssh && chmod 700 /root/.ssh && echo 'ssh-ed25519 AAAA...' >> /root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys
# 3) 本机部署（装 Node 22 + 传代码）
node scripts/maint/deploy-server.mjs --check   # 只体检
node scripts/maint/deploy-server.mjs           # 真部署
```

`deploy-server.mjs` 只上传 `core/`、`scripts/`、`package.json`、`config.example.json`、`index.js`（约 1.5 MB），
不上传 `data/`、不上传 `node_modules/`——维护链路零第三方依赖（已实测：把这五个条目拷到空目录，`run-once` 能跑完）。

## 5. 手动验收

```bash
node scripts/maint/sync.mjs status          # 看配置与上次交接
node scripts/maint/sync.mjs pre-start       # 跑一次完整交接（服务必须停着）
node scripts/maint/run-once.mjs --work <dir> --out <out.db> --jobs dream --json   # 只跑维护
node scripts/test-maint-handoff.mjs         # 10 个用例
```

成功的返回值里有：`dbFile`、`outDbFile`、`outHash`、`jobs`、`usage{calls,in,out}`、`durationMs`。
`warnings` 里出现 `scene-failed:model-returned-non-json` 表示做梦的场景提取没拿到 JSON——这是已知缺陷，见 §8。

## 6. 失败面（都会出现在启动日志里，不静默）

| code | 含义 | 下一步 |
| --- | --- | --- |
| `maint.service-running` | 本地服务还活着，不能交接 | 先 `node scripts/service-ctl.mjs stop` |
| `maint.ssh-no-key` | 没密钥也没密码 | 公钥贴进服务器，或写 `<dataDir>/state/ssh/password` |
| `maint.ssh-auth` | 密钥/密码被拒 | 检查 `authorized_keys` 与 `sshTarget` |
| `maint.ssh-timeout` | 连不上（服务器关着/安全组没放 22） | 看安全组与实例状态 |
| `maint.local-changed` | 快照之后本地库又变了 | 结果作废，下次启动重新交接 |
| `maint.db-missing` | 没有记忆库 | 先本地聊一轮，或指定 `--character` |
| `maint.character-ambiguous` | 多个角色库且没指定 | 传 `--character` 或配 `characterId` |
| `maint.model.missing_api_key`（`model.missing_api_key`） | 服务器没有 DeepSeek key | 服务器写 `DEEPSEEK_API_KEY`，或本地 config 带 `model.apiKey` |

启动时交接失败 **不阻断启动**：打印 code/error/hint，然后照常起服务（记忆维护只是延迟到下次，聊天不能因此起不来）。

## 7. 回滚

- 关掉开关：`memory.remoteMaintenance.enabled=false` → 下次启动走本地维护；
- 数据：装回前一定会把旧库备份成 `data/backups/memory-<stamp>.db`，直接拷回去即可；
- 服务器上什么都没写进本地 `data/`，删掉 `/opt/stellar-lite` 与 `/var/lib/stellar-lite` 不影响本地。

## 8. 已知限制（写清，不假装没有）

1. **现在的钩子是「启动时同步交接」**：服务器必须那一刻可达。如果夜里电脑关着，维护实际上是早上开机才跑。
   要真正做到「夜里在服务器跑」，需要两段式：关机前 push（已快照上传）→ 服务器 cron 半夜跑 → 开机 pull 装回。**尚未实现**。
2. `runDream` 的场景提取失败（`model-returned-non-json`）只写进 `stats.sceneError`，作业状态仍记 `done`，当天不重试
   （`core/memory/memory-worker.js:791-812`、`runDreamScenes` 在 `:616`）。这是「维护老是没做完」的另一半原因，**未修**（等拍板）。
3. 服务器只跑维护，不跑控制台：`console/` 没上传，`/api/*` 在服务器上不存在。
4. 服务器上的 Node 22 装到 `/opt/node22`，软链到 `/usr/local/bin`；系统自带的 12.x 不动（Ubuntu 22.04 apt 源太老）。
