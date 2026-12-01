<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/banner-dark.svg?v=2">
    <source media="(prefers-color-scheme: light)" srcset="docs/banner-light.svg?v=2">
    <img src="docs/banner-light.svg?v=2" alt="Homelab Dashboard — All in One" width="100%">
  </picture>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0f766e" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/All--in--One-0f766e" alt="All in One">
  <img src="https://img.shields.io/badge/python-3.9%2B-3776AB?logo=python&logoColor=white" alt="Python 3.9+">
  <img src="https://img.shields.io/badge/dependencies-0-2ea44f" alt="Zero dependencies">
  <img src="https://img.shields.io/badge/tests-unittest-2ea44f" alt="unittest">
  <img src="https://img.shields.io/badge/PRs-welcome-brightgreen" alt="PRs welcome">
  <a href="https://github.com/iridite/homelab-dashboard/stargazers"><img src="https://img.shields.io/github/stars/iridite/homelab-dashboard?style=flat" alt="GitHub stars"></a>
</p>

<p align="center">
  一个页面，看全家里的一切：主机、组网、DNS、服务。<br>
  <sub>All-in-One · 一个 Python 文件 · 零依赖 · 上游挂了也不白屏</sub>
</p>

<p align="center">
  <img src="docs/screenshot.png" alt="面板截图" width="860">
</p>

## All in One

以前查个东西要开四个后台：Glances 看负载、EasyTier 看组网、AdGuard 看拦截、Homepage 看服务。这个项目把它们收进同一个页面，用同一个进程、同一份配置、同一条隧道暴露出来。

| 一块 | 看到什么 | 数据来源 |
| --- | --- | --- |
| 🖥 **主机** | CPU / 内存 / 磁盘 / 运行时间，配 60 点平滑曲线 | Glances `/api/4/all` |
| 🌐 **组网** | 在线节点、最佳中继、每个 peer 的延迟与 p2p / relay 路径 | `easytier-cli -o json` |
| 🛡 **DNS** | 24 小时查询趋势、拦截率、Top 拦截域名与 Top 客户端 | AdGuard `querylog.json` + `AdGuardHome.yaml` |
| 🔌 **服务** | 每个入口的 TCP 连通性与毫秒耗时 | 直接探测 `[host, port]` |

**AIO 指入口合一，不是权限合一**：面板只读，不提供任何写接口，也不下发凭据。它把分散的状态收拢到一处看，改配置仍然去各自的系统里改。

想加一块新的东西？在 `config.json` 里多写一个 `hosts[]` 条目就多一张卡，不用改代码、不用装插件。

## 特性

- 🕯 **上游挂了不白屏** — last-good 落盘，重启后首次请求就有数据，过期会明确标出来而不是假装新鲜
- 📦 **一个文件，零依赖** — 只用 Python 3.9+ 标准库，没有 npm、没有构建、没有容器
- 🎨 **明暗自适应** — 跟随系统，也可手动切换，首屏不闪
- 🧩 **配置即页面** — 主机、指标字段、服务探测全部由 `config.json` 描述
- 🔒 **默认安全姿态** — 只读 + 无鉴权，请绑内网或只走隧道 + Access

## 和其他面板比

同类项目各有取舍，下面只说事实，方便你按需求选：

| 项目 | 形态 | 与本项目的差别 |
| --- | --- | --- |
| [Homepage](https://github.com/gethomepage/homepage) | Next.js 面板 | 书签与服务 widget 为主，指标聚合要按 widget 逐个配 |
| [Dashy](https://github.com/Lissy93/dashy) | Vue 面板 | 强在书签组织与主题，取数走服务端代理 |
| [Glance](https://github.com/glanceapp/glance) | Go 面板 | 轻量、widget 生态丰富，配置按 widget 写 |
| [Gatus](https://github.com/TwiN/gatus) | Go 健康检查 | 专注可用性告警与历史曲线，不做主机指标与 DNS 统计 |
| **本项目** | 单文件 Python | 只做四件事：主机指标、组网拓扑、DNS 统计、端口探测；加一块内容就是加一行配置 |

如果你要的是「一张纸看全家」，选这个；如果你要书签墙、告警规则或插件市场，上面几个更合适。

## 快速开始

```bash
git clone https://github.com/iridite/homelab-dashboard && cd homelab-dashboard
cp examples/config.example.json /tmp/config.json
HOMELAB_CONFIG=/tmp/config.json HOMELAB_STATE=/tmp/state python3 daemon.py
# 打开 http://127.0.0.1:19998/
```

## 架构

```mermaid
flowchart LR
  B[浏览器] -->|GET / + /api/*| D[daemon.py]
  D -->|TTL 缓存 + last-good| S[(状态目录)]
  D --> G1[Glances NAS]
  D --> G2[Glances Fedora]
  D --> R[路由器 status.json]
  D --> E[easytier-cli]
  D --> A[AdGuard querylog / YAML / docker inspect]
  D --> T[TCP 端口探测]
  C[cloudflared 隧道] --> D
```

页面每 2 秒拉一次主机数据，10 秒拉一次网络、AdGuard 与服务。取数失败时保留上一次成功的数据并标记过期（`stale` + `age_s`），不出现空白卡片或红色报错横幅。状态文件落在 `HOMELAB_STATE`，因此进程重启后第一次请求就能返回上次的好数据。

## 配置

`config.json`（结构见 `examples/config.example.json`）：

| 字段 | 说明 |
| --- | --- |
| `bind` / `port` | 监听地址与端口，可被 `HOMELAB_BIND` / `HOMELAB_PORT` 覆盖 |
| `hosts[]` | 每个主机一张卡：`id`、`name`、`sub`、`url`（JSON 接口）、`spark`（曲线取值的字段路径）、`metrics[]` |
| `metrics[].field` | 点号路径，支持列表下标，如 `fs.0.percent` |
| `metrics[].kind` | `number`（默认，取整后拼 `suffix`）、`uptime`（秒或 `"3 days, 3:23:52"` / `"226天"` / `"5:00"` 转 `3d` / `5h`）、`text`、`status`（`Online` → `在线`，其余 `离线`） |
| `services[]` | `name`、`desc`、`href`、`check: [host, port]`，TCP 连通即 `up` |
| `integrations.easytier` | `cli`（easytier-cli 路径）、`rpc`、`network` |
| `integrations.adguard` | `log`（querylog.json）、`yaml`（AdGuardHome.yaml，读 `protection_enabled`）、`container`（docker 名，读版本与启动时间，可留空） |

环境变量：`HOMELAB_CONFIG`（默认 `/opt/homelab-dashboard/config.json`）、`HOMELAB_STATE`（默认 `/var/lib/homelab-dashboard`）、`HOMELAB_BIND`、`HOMELAB_PORT`。

## API

所有响应带 `Cache-Control: no-store`，JSON 为 UTF-8 且不转义中文。

`GET /api/hosts`

```json
{"updated": "2026-12-01T16:00:00+0800",
 "hosts": [{"id": "nas", "name": "Home NAS", "sub": "nas.example.lan",
   "metrics": [{"label": "CPU", "value": "8%"}],
   "spark": 8.2, "stale": false, "age_s": 0}]}
```

`GET /api/easytier` → `network`、`ipv4`、`peers_online`、`peers_total`、`best_public_ms`、`peers[]`（`name` / `label` / `relay`）、`updated`、`stale`、`age_s`

`GET /api/adguard` → `enabled`、`queries`、`blocked`、`rate`、`avg_ms`、`trend[]`（24 个小时桶，`t` / `q` / `b`）、`top_domains[]`、`top_clients[]`、`version`、`uptime`、`updated`、`stale`、`age_s`

`GET /api/services` → `updated`、`services[]`（`name` / `desc` / `href` / `meta` / `up`）

`GET /healthz` → `{"ok": true, "config": true, "time": "..."}`

## 部署

```bash
cp examples/env.example .env && $EDITOR .env      # 填 HOMELAB_HOST、HOMELAB_CONFIG
set -a; . ./.env; set +a
HOMELAB_SUDO=sudo ./deploy.sh
```

`deploy.sh` 用 rsync 推代码、推私有 `config.json`、装 `homelab-dashboard.service` 并重启，最后在远端 `curl /healthz`。ssh 用户不是 root 时用 `HOMELAB_SUDO=sudo`；daemon 需要 root 才能读 AdGuard 的 root:600 文件。

## 隧道切换

`tunnel_cutover.py` 把某个域名从旧服务指到新服务，其余 ingress 规则原样保留，`404` 兜底仍在最后：

```bash
python3 tunnel_cutover.py --dry-run            # 打印 diff，不改任何东西
python3 tunnel_cutover.py --apply              # 备份到 backup/ingress-<时间>.json 后 PUT
python3 tunnel_cutover.py --rollback backup/ingress-<时间>.json
```

环境变量见 `examples/env.example`；token 只从环境读，不落盘。

## 安全模型

- **只读**：不提供任何写接口；页面上的 AdGuard 开关是纯展示，点击只弹提示。
- **无鉴权**：daemon 自己不做认证。请把它绑定在内网地址，或只经 Cloudflare 隧道 + Access 暴露，不要直接放到公网。
- **最小暴露面**：上游只读 JSON 与本地日志，不下发任何凭据；上游失败只会降级为 stale。
- `config.json` 含真实主机名与内网地址，已列入 `.gitignore`，只存在于部署机。

## 测试

```bash
python3 -m unittest discover -s tests -v
```

覆盖 uptime 格式化、Glances/路由器字段归一化、AdGuard querylog 解析（固定 `now`，结果确定）、last-good/stale 与重启后恢复、TCP 服务探测。

## 许可证

MIT，见 [LICENSE](LICENSE)。
