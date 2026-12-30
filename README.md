<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/hero-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/hero-light.svg">
    <img src="docs/hero-light.svg" alt="Homelab Dashboard — All in One" width="100%">
  </picture>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0f766e" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/python-3.9%2B-3776AB?logo=python&logoColor=white" alt="Python 3.9+">
  <img src="https://img.shields.io/badge/dependencies-0-2ea44f" alt="Zero dependencies">
  <a href="https://github.com/iridite/homelab-dashboard/stargazers"><img src="https://img.shields.io/github/stars/iridite/homelab-dashboard?style=flat" alt="GitHub stars"></a>
</p>

<p align="center">
  <img src="docs/not-backed-by-y.png" alt="Not Backed by Y" height="30">&nbsp;&nbsp;
  <img src="docs/human-coded-comment.png" alt="// Human Coded {" height="30">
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
| **主机** | CPU / 内存 / 磁盘 / 运行时间，配实时 / 1H / 24H 单调历史曲线与悬停读数；点击展开看温度、分卷、实时网速与守护进程状态 | Glances `/api/4/all` + 1 分钟环形历史 |
| **组网** | 在线节点、最佳中继、延迟分级着色、p2p / relay 路径与一键复制 IP | `easytier-cli -o json` |
| **DNS** | 24 小时查询/拦截趋势（悬停读数）、拦截率、Top 5 拦截域名与 Top 5 客户端（自动 `alias → rDNS → mDNS` 反查设备名 + 占比条） | AdGuard `querylog.json` + `AdGuardHome.yaml` + PTR/Avahi |
| **服务** | 每个入口的在线状态点、TCP 连通耗时与多网络自动测速分流（直连 / 隧道） | 直接探测 `[host, port]` |

**AIO 指入口合一，不是权限合一**：面板只读，不提供任何写接口，也不下发凭据。它把分散的状态收拢到一处看，改配置仍然去各自的系统里改。

想加一块新的东西？在 `config.json` 里多写一个 `hosts[]` 条目就多一张卡，不用改代码、不用装插件。

## 特性

- **上游挂了不白屏**：last-good 落盘，重启后首次请求就有数据，过期会明确标出来而不是假装新鲜
- **轻量 24H 主机历史曲线**：后台每分钟采样落盘（24 小时环形缓冲仅数十 KB），支持 `实时 / 1H / 24H` 切换、单调三次插值（零过冲）、真实时间戳多卡对齐与悬停读数
- **主机只读抽屉与守护进程静默监控**：直接复用 Glances 已有字段，点击卡片展开看温度、分卷磁盘、物理网卡实时网速及白名单进程；守护进程全正常时隐身，离线时亮琥珀角标
- **三级局域网客户端名称反查（`alias → rDNS → mDNS`）**：AdGuard Top 客户端自动把内网 IP 解析为设备名（先查配置别名，再向路由器查 PTR rDNS，最后用 Avahi mDNS 兜底补齐不报 DHCP 主机名的 IoT 设备），10 分钟内存缓存、零额外依赖
- **多网络自适应入口与后台省电**：自动探测直连/隧道线路；页面切到后台标签页时自动暂停轮询，切回前台瞬间补拉
- **一个文件，零依赖**：只用 Python 3.9+ 标准库，没有 npm、没有构建、没有容器；自带明暗自适应 SVG Favicon
- **默认安全姿态**：纯只读、无鉴权，请绑内网或只走隧道 + Access

### 局域网客户端名称解析对比

局域网里不同设备暴露名字的方式不一致，单一反查手段总会漏掉一部分设备：

| 解析方式 | 能识别的设备 | 盲区 |
| --- | --- | --- |
| 仅显示原始 IP | 全部（但不可读） | 需要靠记忆对应每台终端 |
| 仅路由器 rDNS（PTR） | 报了 DHCP 主机名的电脑/手机（如 `OPPO-Reno12-Pro`） | 不报 DHCP 主机名的智能音箱/IoT 设备 |
| 仅 mDNS（Avahi `.local`） | 广播 Bonjour/mDNS 的苹果与部分 IoT 设备（如 `LX06`） | 安卓手机、普通 Linux/Windows 终端 |
| **本项目三级反查** | **`client_aliases` → 路由器 rDNS → Avahi mDNS** | 互补覆盖，未命中则优雅退回原 IP，点击可直接复制 |

## 和其他面板比

同类项目各有取舍，下面只说事实，方便你按需求选：

| 项目 | 形态 | 与本项目的差别 |
| --- | --- | --- |
| [Cockpit](https://cockpit-project.org/) | 系统级 Web 管理台 | 可读写（启停服务/存储/终端），偏单机深度运维；本项目纯只读、同屏多机+组网+DNS 聚合 |
| [Homepage](https://github.com/gethomepage/homepage) | Next.js 面板 | 书签与服务 widget 为主，指标聚合要按 widget 逐个配 |
| [Dashy](https://github.com/Lissy93/dashy) | Vue 面板 | 强在书签组织与主题，取数走服务端代理 |
| [Glance](https://github.com/glanceapp/glance) | Go 面板 | 轻量、widget 生态丰富，配置按 widget 写 |
| [Gatus](https://github.com/TwiN/gatus) | Go 健康检查 | 专注可用性告警与历史曲线，不做主机指标与 DNS 统计 |
| **本项目** | 单文件 Python | 只做四件事：主机指标与 24H 历史、组网拓扑、DNS 统计与反查、多网络端口探测；加一块内容就是加一行配置 |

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

页面每 2 秒拉一次主机数据，10 秒拉一次网络、AdGuard 与服务。有缓存后请求不再等上游：过期数据立即返回，刷新在后台线程跑，`stale` 只表示「上一次刷新失败」。快照落在 `HOMELAB_STATE`，进程重启后第一次请求就有数据可回。首屏的 CSS 与 JS 由 daemon 内联进同一个文档，整页只发一次请求。

## 配置

`config.json`（结构见 `examples/config.example.json`）：

| 字段 | 说明 |
| --- | --- |
| `bind` / `port` | 监听地址与端口，可被 `HOMELAB_BIND` / `HOMELAB_PORT` 覆盖 |
| `hosts[]` | 每个主机一张卡：`id`、`name`、`sub`、`url`（JSON 接口）、`spark`（曲线取值的字段路径）、`metrics[]`、可选 `watch_procs[]`（核心守护进程白名单）与 `endpoints[]` |
| `metrics[].field` | 点号路径，支持列表下标，如 `fs.0.percent` |
| `metrics[].kind` | `number`（默认，取整后拼 `suffix`）、`uptime`（秒或 `"3 days, 3:23:52"` / `"226天"` / `"5:00"` 转 `3d` / `5h`）、`text`、`status`（`Online` → `在线`，其余 `离线`） |
| `network_profiles[]` | 可选，多网络测速分流配置（`id`、`label`、`short`、`priority`、`host_patterns`、`probe_url`） |
| `services[]` | `name`、`desc`、`href`（或 `endpoints[]`）、`check: [host, port]`，TCP 连通即 `up` |
| `integrations.easytier` | `cli`（easytier-cli 路径）、`rpc`、`network` |
| `integrations.adguard` | `log`（querylog.json）、`yaml`（AdGuardHome.yaml，读 `protection_enabled` 与 `local_ptr_upstreams`）、`container`（docker 名，可留空）、可选 `rdns_server`、`mdns`（默认开启）、`client_aliases`（IP→别名映射） |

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

`GET /api/hosts/history?range=1h|24h` → `updated`、`range`、`hosts`（每台主机的 `[epoch_sec, value]` 序列；`1h` 为 1 分钟粒度，`24h` 为 15 分钟均值聚合）

`GET /api/easytier` → `ready`、`network`、`ipv4`、`peers_online`、`peers_total`、`best_public_ms`、`peers[]`（`name` / `label` / `relay` / `lat_ms` / `cost` / `ipv4` / `online`）、`updated`、`stale`、`age_s`

`GET /api/adguard` → `ready`、`enabled`、`queries`、`blocked`、`rate`、`avg_ms`、`trend[]`（24 个小时桶，`t` / `q` / `b`）、`top_domains[]`、`top_clients[]`、`client_names`（IP→可读设备名映射）、`version`、`uptime`、`updated`、`stale`、`age_s`

`ready` 为 `false` 表示这一类数据还没成功取到过，此时其余字段是占位默认值，页面显示破折号而不是 0。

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
