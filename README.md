<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/banner-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/banner-light.svg">
    <img src="docs/banner-light.svg" alt="Homelab Dashboard" width="100%">
  </picture>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0f766e" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/python-3.9%2B-3776AB?logo=python&logoColor=white" alt="Python 3.9+">
  <img src="https://img.shields.io/badge/dependencies-0-2ea44f" alt="Zero dependencies">
  <img src="https://img.shields.io/badge/tests-unittest-2ea44f" alt="unittest">
  <img src="https://img.shields.io/badge/PRs-welcome-brightgreen" alt="PRs welcome">
  <a href="https://github.com/iridite/homelab-dashboard/stargazers"><img src="https://img.shields.io/github/stars/iridite/homelab-dashboard?style=flat" alt="GitHub stars"></a>
</p>

<p align="center">
  一个 Python 文件，把 Glances、EasyTier、AdGuard Home 和端口探测聚成一张只读面板。<br>
  <sub>零依赖 · 上游挂了不白屏 · 明暗自适应</sub>
</p>

<p align="center">
  <img src="docs/screenshot.png" alt="面板截图" width="860">
</p>

## 特性

- 🖥 **一台主机一张卡** — Glances 的 CPU / 内存 / 磁盘 / 运行时间，配 60 点平滑曲线
- 🌐 **EasyTier 拓扑** — 在线节点、最佳中继、每个 peer 的延迟与 p2p / relay 路径
- 🛡 **AdGuard 概览** — 24 小时查询趋势、拦截率、Top 拦截域名与 Top 客户端
- 🔌 **服务探测** — TCP 连通性与毫秒耗时，离线项直接标红
- 🕯 **上游挂了不白屏** — last-good 落盘，重启后首次请求就有数据，过期会明确标出来
- 🎨 **明暗自适应** — 跟随系统，也可手动切换，首屏不闪

## 快速开始

```bash
git clone https://github.com/iridite/homelab-dashboard && cd homelab-dashboard
cp examples/config.example.json /tmp/config.json
HOMELAB_CONFIG=/tmp/config.json HOMELAB_STATE=/tmp/state python3 daemon.py
# 打开 http://127.0.0.1:19998/
```

只用 Python 3.9+ 标准库，没有依赖、没有构建步骤。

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
