#!/usr/bin/env python3
"""Read-only homelab dashboard: static page + same-origin JSON API.

Standard library only. Importing this module never starts a server and never
touches the network: configuration and upstream sources are built lazily on
the first request, so tests can import it freely.
"""
import datetime
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(HERE, "static")
CONFIG_PATH = os.environ.get("HOMELAB_CONFIG", "/opt/homelab-dashboard/config.json")
STATE_DIR = os.environ.get("HOMELAB_STATE", "/var/lib/homelab-dashboard")

CONTENT_TYPES = {
    "index.html": "text/html; charset=utf-8",
    "app.css": "text/css; charset=utf-8",
    "app.js": "application/javascript; charset=utf-8",
    "favicon.svg": "image/svg+xml",
    "favicon.ico": "image/x-icon",
    "apple-touch-icon.png": "image/png",
}
STATIC_ROUTES = {
    "/": "index.html",
    "/index.html": "index.html",
    "/app.css": "app.css",
    "/app.js": "app.js",
    "/favicon.svg": "favicon.svg",
    "/favicon.ico": "favicon.ico",
    "/apple-touch-icon.png": "apple-touch-icon.png",
}


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%S%z")


def fetch_json(url, timeout=3):
    with urllib.request.urlopen(url, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def fmt_num(value):
    """Whole numbers for card metrics, matching the demo's rounded percentages."""
    try:
        return str(int(round(float(value))))
    except (TypeError, ValueError):
        return "—" if value is None else str(value)


def format_uptime(value):
    """Render an uptime (seconds, or a human string) as a compact 3d / 5h / 12m."""
    if value is None or isinstance(value, bool):
        return "—"
    if isinstance(value, (int, float)):
        secs = int(value)
    else:
        text = str(value).strip()
        if not text:
            return "—"
        m = re.match(r"^(\d+)\s*(?:天|days?)", text, re.I)
        if m:
            return m.group(1) + "d"
        m = re.match(r"^(\d+):(\d+)", text)  # "5:00" -> hours:minutes
        if m:
            secs = int(m.group(1)) * 3600 + int(m.group(2)) * 60
        else:
            m = re.match(r"^(\d+(?:\.\d+)?)", text)
            if not m:
                return text
            secs = int(float(m.group(1)))
    if secs >= 86400:
        return "%dd" % (secs // 86400)
    if secs >= 3600:
        return "%dh" % (secs // 3600)
    if secs >= 60:
        return "%dm" % (secs // 60)
    return "%ds" % max(secs, 0)


def pick(data, path):
    """Read a dotted field path, supporting numeric list indexes ("fs.0.percent")."""
    cur = data
    for part in str(path).split("."):
        if isinstance(cur, list):
            try:
                cur = cur[int(part)]
            except (ValueError, IndexError):
                return None
        elif isinstance(cur, dict):
            cur = cur.get(part)
        else:
            return None
    return cur


class Source:
    """Fetch with TTL caching plus a last-good snapshot that survives restarts.

    Once anything is cached, a request never waits for an upstream: expired data
    is served as-is and refreshed on a background thread. `stale` therefore means
    "the last refresh failed", not "the cache is old" — the two are different
    facts and only one of them is worth showing the user.
    """

    def __init__(self, name, fetch, ttl=5.0, state_dir=None):
        self.name = name
        self.fetch = fetch
        self.ttl = ttl
        self.state_dir = state_dir if state_dir is not None else STATE_DIR
        self.data = None
        self.saved = 0.0
        self.last_error = None
        self._refreshing = False
        self.lock = threading.Lock()
        self._load()

    def _path(self):
        return os.path.join(self.state_dir, self.name + ".json")

    def _load(self):
        try:
            with open(self._path(), encoding="utf-8") as f:
                blob = json.load(f)
            self.data = blob.get("data")
            self.saved = float(blob.get("saved_at") or 0)
        except (OSError, ValueError, TypeError):
            pass

    def _save(self, data, saved):
        try:
            os.makedirs(self.state_dir, exist_ok=True)
            path = self._path()
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"saved_at": saved, "data": data}, f, ensure_ascii=False)
            os.replace(tmp, path)
        except OSError:
            pass

    def get(self):
        """Return (data|None, stale, age_s). Never raises, never fakes freshness."""
        with self.lock:
            now = time.time()
            if self.data is None:
                # Nothing cached yet: this one request has to wait for upstream.
                try:
                    data = self.fetch()
                except Exception as exc:
                    self.last_error = exc
                    return None, True, 0
                self.data, self.saved, self.last_error = data, time.time(), None
                self._save(data, self.saved)
                return data, False, 0
            age = now - self.saved
            expired = age >= self.ttl
            if expired and not self._refreshing:
                self._refreshing = True
                threading.Thread(target=self._refresh, daemon=True).start()
            stale = expired and self.last_error is not None
            return self.data, stale, int(max(0, age)) if stale else 0

    def _refresh(self):
        try:
            data = self.fetch()
        except Exception as exc:
            with self.lock:
                self.last_error = exc
            self._refreshing = False
            return
        with self.lock:
            self.data, self.saved, self.last_error = data, time.time(), None
        self._save(data, self.saved)
        # Cleared last so a test (or a shutdown) can tell when the write is done.
        self._refreshing = False

    def refresh_now(self):
        """Synchronous refresh used by background keep-fresh daemon threads."""
        with self.lock:
            if self._refreshing:
                return
            self._refreshing = True
        self._refresh()


def fmt_bytes(n):
    try:
        v = float(n)
    except (TypeError, ValueError):
        return "—"
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if abs(v) < 1024.0 or unit == "TB":
            return ("%d %s" % (round(v), unit)) if unit in ("B", "KB") else ("%.1f %s" % (v, unit))
        v /= 1024.0
    return "—"


def fmt_rate(bps):
    try:
        v = float(bps)
    except (TypeError, ValueError):
        return "—"
    if v < 0:
        v = 0.0
    for unit in ("B/s", "KB/s", "MB/s", "GB/s"):
        if v < 1024.0 or unit == "GB/s":
            return ("%d %s" % (round(v), unit)) if unit == "B/s" else ("%.1f %s" % (v, unit))
        v /= 1024.0
    return "—"


def extract_host_details(cfg, data):
    """Extract optional read-only drawer details (temps, disks, net, watched procs)."""
    if not isinstance(data, dict) or not data:
        return {}
    out = {}

    # 1. Temperatures from Glances sensors
    sensors = data.get("sensors")
    if isinstance(sensors, list) and sensors:
        core_vals = []
        named = []
        seen_labels = set()
        for s in sensors:
            if not isinstance(s, dict):
                continue
            unit = str(s.get("unit") or "").upper()
            stype = str(s.get("type") or "")
            if unit != "C" and "temp" not in stype:
                continue
            try:
                val = float(s.get("value"))
            except (TypeError, ValueError):
                continue
            if val <= 0 or val > 130:
                continue
            raw_label = str(s.get("label") or "").strip()
            low = raw_label.lower()
            if low.startswith("core ") or low.startswith("package") or low == "tctl":
                core_vals.append(val)
            elif low == "composite":
                if "NVMe" not in seen_labels:
                    named.append({"label": "NVMe", "value": round(val)})
                    seen_labels.add("NVMe")
            elif low.startswith("sensor"):
                continue
            elif raw_label and raw_label not in seen_labels:
                named.append({"label": raw_label[:12], "value": round(val)})
                seen_labels.add(raw_label)
        temps = []
        if core_vals:
            temps.append({"label": "CPU", "value": round(max(core_vals))})
        temps.extend(named[:2])
        if temps:
            out["temps"] = temps

    # 2. Disk mountpoints from Glances fs (skip container overlays & duplicate btrfs subvolumes)
    fs_list = data.get("fs")
    if isinstance(fs_list, list) and fs_list:
        skip_prefixes = ("/var/lib/containers", "/var/lib/docker", "/snap/", "/boot", "/run/")
        disks = []
        seen_pool = set()
        for item in fs_list:
            if not isinstance(item, dict):
                continue
            mnt = str(item.get("mnt_point") or "").strip()
            if not mnt or any(mnt.startswith(p) for p in skip_prefixes):
                continue
            if "overlay" in str(item.get("fs_type") or "").lower():
                continue
            size = item.get("size")
            used = item.get("used")
            pct = item.get("percent")
            if size is None or pct is None:
                continue
            pool_key = (int(size), int(used or 0))
            if pool_key in seen_pool:
                continue
            seen_pool.add(pool_key)
            try:
                pct_f = round(float(pct), 1)
            except (TypeError, ValueError):
                continue
            disks.append({
                "mnt": mnt,
                "pct": pct_f,
                "used": fmt_bytes(used or 0),
                "size": fmt_bytes(size),
            })
        if disks:
            out["disks"] = disks[:5]

    # 3. Real-time network throughput from Glances network (physical NICs preferred)
    net_list = data.get("network")
    if isinstance(net_list, list) and net_list:
        virtual_prefixes = ("lo", "veth", "docker", "br-", "virbr", "tun", "tap", "tailscale", "wg", "utun")
        phys = [n for n in net_list if isinstance(n, dict) and not str(n.get("interface_name") or "").lower().startswith(virtual_prefixes)]
        chosen = phys or [n for n in net_list if isinstance(n, dict) and str(n.get("interface_name") or "").lower() != "lo"]
        if chosen:
            rx = sum(float(n.get("bytes_recv_rate_per_sec") or 0) for n in chosen)
            tx = sum(float(n.get("bytes_sent_rate_per_sec") or 0) for n in chosen)
            out["net"] = {"rx": fmt_rate(rx), "tx": fmt_rate(tx)}

    # 4. Silent daemon/process watchdog via Glances programlist / processlist
    watch_cfg = cfg.get("watch_procs")
    procs = data.get("programlist") if isinstance(data.get("programlist"), list) else data.get("processlist")
    if isinstance(watch_cfg, list) and watch_cfg and isinstance(procs, list):
        running = {(str(p.get("name") or "")).lower() for p in procs if isinstance(p, dict) and p.get("name")}
        watched = []
        for w in watch_cfg:
            if isinstance(w, dict):
                pname = str(w.get("name") or "").strip()
                label = str(w.get("label") or pname).strip()
            else:
                pname = str(w or "").strip()
                label = pname
            if not pname:
                continue
            low = pname.lower()
            up = any(low == r or low in r for r in running)
            watched.append({"name": pname, "label": label, "up": up})
        if watched:
            out["watch"] = watched

    # 5. Router-style lightweight summary fallback
    if not out and ("mem_used_mb" in data or "load_1" in data):
        notes = []
        if data.get("mem_used_mb") is not None and data.get("mem_total_mb") is not None:
            notes.append({"label": "内存详情", "value": "%s / %s MB" % (data["mem_used_mb"], data["mem_total_mb"])})
        if data.get("load_1") is not None and data.get("load_5") is not None:
            notes.append({"label": "1m / 5m 负载", "value": "%s / %s" % (data["load_1"], data["load_5"])})
        if notes:
            out["notes"] = notes

    return out


def norm_host(cfg, data):
    """Turn one upstream payload into the card shape declared by its config entry."""
    data = data or {}
    metrics = []
    for m in cfg.get("metrics", []):
        raw = pick(data, m["field"])
        kind = m.get("kind", "number")
        if kind == "uptime":
            value = format_uptime(raw)
        elif kind == "status":
            value = "在线" if raw == "Online" else "离线"
        elif kind == "text":
            value = "—" if raw is None else str(raw)
        else:
            value = "—" if raw is None else fmt_num(raw) + m.get("suffix", "")
        metrics.append({"label": m["label"], "value": value})
    spark_field = cfg.get("spark", "cpu.total")
    spark = pick(data, spark_field)
    try:
        spark = float(spark)
    except (TypeError, ValueError):
        spark = None
    spark_label = "负载"
    spark_suffix = "%"
    for m in cfg.get("metrics", []):
        if m.get("field") == spark_field:
            spark_label = m.get("label") or spark_label
            spark_suffix = m.get("suffix", "")
            break
    out = {
        "metrics": metrics,
        "spark": spark,
        "spark_label": spark_label,
        "spark_suffix": spark_suffix,
    }
    details = extract_host_details(cfg, data)
    if details:
        out["details"] = details
    return out


def easytier_build(integ):
    cli = integ.get("cli") or "easytier-cli"
    rpc = integ.get("rpc") or "127.0.0.1:15888"
    network = integ.get("network") or "easytier"

    def run(*args):
        out = subprocess.check_output([cli, "-o", "json", "-p", rpc] + list(args), timeout=12)
        return json.loads(out)

    node = run("node")
    peers = run("peer")
    local = node.get("hostname", "")
    online = total = 0
    public_ms = []
    rows = []
    for p in peers:
        host = (p.get("hostname") or "").strip()
        if not host or host == local:
            continue
        lat = p.get("lat_ms") or "-"
        cost = p.get("cost") or "-"
        relay = host.startswith("PublicServer_")
        name = host[len("PublicServer_"):] if relay else host
        if relay:
            try:
                public_ms.append(float(lat))
            except (TypeError, ValueError):
                pass
        else:
            total += 1
            if p.get("ipv4"):
                online += 1
        try:
            lat_num = round(float(lat), 1)
        except (TypeError, ValueError):
            lat_num = None
        ipv4 = str(p.get("ipv4") or "").split("/")[0]
        rows.append({
            "name": name,
            "label": "%sms · %s" % (lat, cost),
            "relay": relay,
            "lat_ms": lat_num,
            "cost": str(cost),
            "ipv4": ipv4,
            "online": True if relay else bool(ipv4),
        })
    best = min(public_ms) if public_ms else -1
    return {
        "network": network,
        "ipv4": node.get("ipv4_addr", ""),
        "peers_online": online,
        "peers_total": total,
        "best_public_ms": round(best, 1) if best >= 0 else -1,
        "peers": rows,
        "updated": now_iso(),
    }


def protection_enabled(yaml_path):
    if not yaml_path:
        return None
    try:
        with open(yaml_path, encoding="utf-8") as f:
            for line in f:
                m = re.match(r"\s*protection_enabled:\s*(true|false)", line)
                if m:
                    return m.group(1) == "true"
    except OSError:
        pass
    return None


def docker_info(container):
    """(image tag, human uptime) for a container, or (None, None) when unavailable."""
    if not container:
        return None, None
    try:
        out = subprocess.run(
            ["docker", "inspect", container, "--format", "{{.Config.Image}}|{{.State.StartedAt}}"],
            capture_output=True, text=True, timeout=3,
        )
        if out.returncode != 0:
            return None, None
        image, _, started = out.stdout.strip().partition("|")
    except (OSError, subprocess.SubprocessError):
        return None, None
    version = image.split(":")[-1] if ":" in image else image
    uptime = None
    try:
        dt = datetime.datetime.strptime(started[:19], "%Y-%m-%dT%H:%M:%S").replace(
            tzinfo=datetime.timezone.utc)
        secs = int((datetime.datetime.now(datetime.timezone.utc) - dt).total_seconds())
        if secs >= 86400:
            uptime = "%d 天" % (secs // 86400)
        elif secs >= 3600:
            uptime = "%d 小时" % (secs // 3600)
        elif secs >= 60:
            uptime = "%d 分钟" % (secs // 60)
        else:
            uptime = "%d 秒" % max(secs, 0)
    except (ValueError, TypeError):
        pass
    return version or None, uptime


def adguard_ptr_upstream(yaml_path):
    """Read the first local_ptr_upstreams entry from AdGuardHome.yaml, if present."""
    if not yaml_path:
        return None
    try:
        in_block = False
        with open(yaml_path, encoding="utf-8", errors="replace") as f:
            for line in f:
                if re.match(r"\s*local_ptr_upstreams:\s*$", line):
                    in_block = True
                    continue
                if in_block:
                    m = re.match(r"\s*-\s*([^\s#]+)", line)
                    if m:
                        return m.group(1).strip().strip('"').strip("'")
                    if line.strip() and not line.lstrip().startswith("#"):
                        break
    except OSError:
        pass
    return None


def _clean_hostname(raw):
    name = str(raw or "").strip().rstrip(".")
    for suffix in (".local", ".lan"):
        if name.lower().endswith(suffix):
            name = name[:-len(suffix)]
    return name.strip()


class ClientNameResolver:
    """Cached 3-tier LAN IP -> hostname resolver: static alias -> rDNS (PTR) -> mDNS (Avahi)."""

    def __init__(self, ttl=600, rdns_fn=None, mdns_fn=None):
        self.ttl = ttl
        self.rdns_fn = rdns_fn or self._default_rdns
        self.mdns_fn = mdns_fn or self._default_mdns
        self.lock = threading.Lock()
        self.cache = {}  # (ip, server, use_mdns) -> (saved_ts, resolved_name_or_None)

    @staticmethod
    def _default_rdns(ip, server):
        if server:
            try:
                out = subprocess.run(
                    ["dig", "+short", "+time=1", "+tries=1", "@" + server, "-x", ip],
                    capture_output=True, text=True, timeout=2.5,
                )
                if out.returncode == 0:
                    first = next((l.strip() for l in out.stdout.splitlines() if l.strip()), "")
                    cleaned = _clean_hostname(first)
                    if cleaned and cleaned != ip:
                        return cleaned
            except (OSError, subprocess.SubprocessError):
                pass
        try:
            host, _, _ = socket.gethostbyaddr(ip)
            cleaned = _clean_hostname(host)
            if cleaned and cleaned != ip:
                return cleaned
        except OSError:
            pass
        return None

    @staticmethod
    def _default_mdns(ip):
        try:
            out = subprocess.run(
                ["avahi-resolve", "-a", ip],
                capture_output=True, text=True, timeout=2.0,
            )
            if out.returncode == 0:
                parts = out.stdout.strip().split()
                if len(parts) >= 2:
                    cleaned = _clean_hostname(parts[1])
                    if cleaned and cleaned != ip:
                        return cleaned
        except (OSError, subprocess.SubprocessError):
            pass
        return None

    def resolve(self, ip, aliases=None, rdns_server=None, use_mdns=True, now=None):
        ip = str(ip or "").strip()
        if not ip or ip == "-":
            return None
        if isinstance(aliases, dict) and aliases.get(ip):
            return str(aliases[ip]).strip()
        key = (ip, rdns_server or "", bool(use_mdns))
        now = time.time() if now is None else float(now)
        with self.lock:
            hit = self.cache.get(key)
            if hit and (now - hit[0]) < self.ttl:
                return hit[1]
        name = self.rdns_fn(ip, rdns_server)
        if not name and use_mdns:
            name = self.mdns_fn(ip)
        with self.lock:
            self.cache[key] = (now, name)
        return name


_client_resolver = ClientNameResolver()


def adguard_build(integ, now=None, resolver=None):
    log = integ.get("log")
    now = now or datetime.datetime.now(datetime.timezone.utc)
    cutoff = (now - datetime.timedelta(hours=24)).strftime("%Y-%m-%dT%H:%M")
    local_hours = [
        (now - datetime.timedelta(hours=i) + datetime.timedelta(hours=8)).strftime("%Y-%m-%dT%H")
        for i in range(23, -1, -1)
    ]
    buckets = {k: [0, 0] for k in local_hours}
    queries = blocked = elapsed = 0
    clients = Counter()
    domains = Counter()
    with open(log, encoding="utf-8", errors="replace") as f:
        for line in f:
            i = line.find('"T":"')
            if i < 0:
                continue
            ts = line[i + 5:i + 24]
            if ts < cutoff:
                continue
            try:
                d = json.loads(line)
            except ValueError:
                continue
            queries += 1
            try:
                elapsed += int(d.get("Elapsed") or 0)
            except (TypeError, ValueError):
                pass
            clients[d.get("IP") or "-"] += 1
            filt = bool((d.get("Result") or {}).get("IsFiltered"))
            if filt:
                blocked += 1
                domains[d.get("QH") or "-"] += 1
            local = datetime.datetime.strptime(ts[:19], "%Y-%m-%dT%H:%M:%S") + datetime.timedelta(hours=8)
            key = local.strftime("%Y-%m-%dT%H")
            if key in buckets:
                buckets[key][0] += 1
                if filt:
                    buckets[key][1] += 1
    version, uptime = docker_info(integ.get("container"))
    top_domains = [[d, c] for d, c in domains.most_common(5)]
    top_clients = [[d, c] for d, c in clients.most_common(5)]

    aliases = integ.get("client_aliases") if isinstance(integ.get("client_aliases"), dict) else {}
    rdns_server = integ.get("rdns_server") or adguard_ptr_upstream(integ.get("yaml"))
    should_resolve = bool(integ.get("resolve_clients") or rdns_server or aliases or resolver is not None)
    use_mdns = integ.get("mdns", True) is not False
    client_names = {}
    if should_resolve and top_clients:
        res = resolver or _client_resolver
        for ip, _cnt in top_clients:
            name = res.resolve(ip, aliases=aliases, rdns_server=rdns_server, use_mdns=use_mdns)
            if name:
                client_names[ip] = name

    out = {
        "enabled": protection_enabled(integ.get("yaml")),
        "queries": queries,
        "blocked": blocked,
        "rate": round(blocked * 100.0 / queries, 1) if queries else 0,
        "avg_ms": round(elapsed / queries / 1e6, 1) if queries else 0,
        "trend": [{"t": k[11:13] + ":00", "q": buckets[k][0], "b": buckets[k][1]} for k in local_hours],
        "top_domains": top_domains,
        "top_clients": top_clients,
        "client_names": client_names,
        "version": version,
        "uptime": uptime,
        "updated": now_iso(),
    }
    return out


def normalize_endpoints(item):
    """Return cleaned multi-network endpoint dicts, falling back to legacy href."""
    raw = item.get("endpoints")
    if isinstance(raw, list):
        out = []
        for ep in raw:
            if not isinstance(ep, dict):
                continue
            href = str(ep.get("href") or "").strip()
            if not href:
                continue
            net = str(ep.get("net") or "default")
            out.append({
                "net": net,
                "label": str(ep.get("label") or net or "直达"),
                "href": href,
            })
        return out
    href = str(item.get("href") or "").strip()
    if href:
        return [{"net": "default", "label": "直达", "href": href}]
    return []


def normalize_profiles(raw):
    """Return public network-profile descriptors for client-side route selection."""
    out = []
    for p in raw or []:
        if not isinstance(p, dict) or not p.get("id"):
            continue
        out.append({
            "id": str(p["id"]),
            "label": str(p.get("label") or p["id"]),
            "short": str(p.get("short") or p.get("label") or p["id"]),
            "priority": int(p.get("priority") or 50),
            "host_patterns": [str(pat) for pat in (p.get("host_patterns") or []) if pat],
            "probe_url": str(p.get("probe_url") or ""),
        })
    return out


def services_build(services):
    out = []
    for s in services:
        host, port = s["check"][0], int(s["check"][1])
        start = time.time()
        try:
            with socket.create_connection((host, port), timeout=2):
                meta, up = "%d ms" % int(round((time.time() - start) * 1000)), True
        except OSError:
            meta, up = "离线", False
        endpoints = normalize_endpoints(s)
        href = str(s.get("href") or "") or (endpoints[0]["href"] if endpoints else "")
        out.append({
            "id": str(s.get("id") or ""),
            "name": s["name"],
            "desc": s.get("desc", ""),
            "href": href,
            "endpoints": endpoints,
            "meta": meta,
            "up": up,
            "optional": bool(s.get("optional")),
        })
    return out


_config = None
_sources = None
# Reentrant: sources() calls config() while holding it.
_lock = threading.RLock()


def config():
    global _config
    with _lock:
        if _config is None:
            with open(CONFIG_PATH, encoding="utf-8") as f:
                _config = json.load(f)
        return _config


def sources():
    global _sources
    with _lock:
        if _sources is None:
            cfg = config()
            integ = cfg.get("integrations", {})
            built = {}
            for h in cfg.get("hosts", []):
                timeout = float(h.get("timeout") or 3)
                ttl = float(h.get("ttl") if h.get("ttl") is not None else 1.5)
                built["host:" + h["id"]] = Source(
                    "host-" + h["id"],
                    lambda h=h, timeout=timeout: fetch_json(h["url"], timeout=timeout),
                    ttl=ttl,
                )
            built["easytier"] = Source(
                "easytier", lambda: easytier_build(integ.get("easytier", {})), ttl=5)
            built["adguard"] = Source(
                "adguard", lambda: adguard_build(integ.get("adguard", {})), ttl=10)
            svc_src = Source(
                "services", lambda: services_build(cfg.get("services", [])), ttl=30)
            try:
                if svc_src.saved and os.path.getmtime(CONFIG_PATH) > svc_src.saved:
                    svc_src.data, svc_src.saved = None, 0.0
            except OSError:
                pass
            built["services"] = svc_src
            _sources = built
        return _sources


class HostHistory:
    """Lightweight 1-minute 24h disk ring buffer + in-memory live ring buffer."""

    WINDOW_S = 86400
    STEP_S = 60
    LIVE_MAX = 60
    LIVE_MIN_GAP_S = 2

    def __init__(self, state_dir=None):
        self.state_dir = state_dir if state_dir is not None else STATE_DIR
        self.lock = threading.Lock()
        self.series = {}  # host_id -> list of [ts_minute, value]
        self.live = {}    # host_id -> list of [ts_sec, value] (recent 60 samples)
        self._last_save = 0.0
        self._dirty = False
        self._load()

    def _path(self):
        return os.path.join(self.state_dir, "host-history.json")

    def _load(self):
        try:
            with open(self._path(), encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                hosts = raw.get("hosts", raw)
                if isinstance(hosts, dict):
                    cleaned = {}
                    for hid, pts in hosts.items():
                        if isinstance(pts, list):
                            cleaned[str(hid)] = [
                                [int(p[0]), float(p[1])]
                                for p in pts
                                if isinstance(p, (list, tuple)) and len(p) >= 2
                            ]
                    self.series = cleaned
        except (OSError, ValueError, TypeError):
            pass

    def _save_locked(self, now):
        try:
            os.makedirs(self.state_dir, exist_ok=True)
            tmp = self._path() + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"updated": int(now), "hosts": self.series}, f, separators=(",", ":"))
            os.replace(tmp, self._path())
            self._last_save = now
            self._dirty = False
        except OSError:
            pass

    def record(self, host_id, value, now=None):
        if value is None:
            return
        try:
            val = round(float(value), 2)
        except (TypeError, ValueError):
            return
        now = time.time() if now is None else float(now)
        bucket = int(now // self.STEP_S) * self.STEP_S
        cutoff = bucket - self.WINDOW_S
        with self.lock:
            pts = self.series.setdefault(str(host_id), [])
            new_bucket = False
            if pts and pts[-1][0] == bucket:
                pts[-1][1] = val
            elif pts and pts[-1][0] > bucket:
                # Out-of-order timestamp: replace matching bucket or ignore stale
                for p in reversed(pts):
                    if p[0] == bucket:
                        p[1] = val
                        break
            else:
                pts.append([bucket, val])
                new_bucket = True
            if pts and pts[0][0] < cutoff:
                pts[:] = [p for p in pts if p[0] >= cutoff]
            self._dirty = True
            if new_bucket or (now - self._last_save >= self.STEP_S):
                self._save_locked(now)

    def record_live(self, host_id, value, now=None):
        if value is None:
            return
        try:
            val = round(float(value), 2)
        except (TypeError, ValueError):
            return
        now = time.time() if now is None else float(now)
        ts = int(now)
        with self.lock:
            pts = self.live.setdefault(str(host_id), [])
            if pts and (ts - pts[-1][0]) < self.LIVE_MIN_GAP_S:
                pts[-1][1] = val
            else:
                pts.append([ts, val])
                if len(pts) > self.LIVE_MAX:
                    del pts[:-self.LIVE_MAX]
        self.record(host_id, val, now=now)

    def live_points(self, host_id):
        with self.lock:
            pts = self.live.get(str(host_id))
            if pts:
                return [[p[0], round(p[1], 1)] for p in pts]
            # Cold start fallback: seed from recent 1-minute history so page never opens flat
            hist_pts = self.series.get(str(host_id)) or []
            if hist_pts:
                return [[p[0], round(p[1], 1)] for p in hist_pts[-self.LIVE_MAX:]]
            return []

    def query(self, range_name="1h", host_ids=None, now=None):
        now = time.time() if now is None else float(now)
        if range_name == "24h":
            span_s, agg_s = 86400, 900  # 15-minute buckets -> up to 96 points
        else:
            range_name = "1h"
            span_s, agg_s = 3600, 60  # 1-minute buckets -> up to 60 points
        cutoff = int((now - span_s) // self.STEP_S) * self.STEP_S
        with self.lock:
            keys = list(host_ids) if host_ids is not None else list(self.series.keys())
            out = {}
            for hid in keys:
                pts = [p for p in self.series.get(str(hid), []) if p[0] >= cutoff]
                if agg_s <= self.STEP_S:
                    out[str(hid)] = [[p[0], round(p[1], 1)] for p in pts]
                else:
                    buckets = {}
                    for ts, v in pts:
                        b = (ts // agg_s) * agg_s
                        acc = buckets.get(b)
                        if acc is None:
                            buckets[b] = [v, 1]
                        else:
                            acc[0] += v
                            acc[1] += 1
                    out[str(hid)] = [
                        [b, round(buckets[b][0] / buckets[b][1], 1)]
                        for b in sorted(buckets)
                    ]
        return {"updated": now_iso(), "range": range_name, "hosts": out}


_history = None
_history_lock = threading.Lock()


def history():
    global _history
    with _history_lock:
        if _history is None:
            _history = HostHistory()
        return _history


def api_hosts():
    cfg = config()
    hist = history()
    hosts = []
    for h in cfg.get("hosts", []):
        src = sources().get("host:" + h["id"])
        data, stale, age = src.get() if src else (None, True, 0)
        entry = {
            "id": h["id"],
            "name": h["name"],
            "sub": h.get("sub", ""),
            "metrics": [],
            "spark": None,
            "stale": stale,
            "age_s": age,
        }
        endpoints = normalize_endpoints(h)
        if endpoints:
            entry["endpoints"] = endpoints
        entry.update(norm_host(h, data))
        entry["stale"] = stale
        entry["age_s"] = age
        if not stale and entry["spark"] is not None:
            hist.record_live(h["id"], entry["spark"])
        entry["live_series"] = hist.live_points(h["id"])
        hosts.append(entry)
    return {"updated": now_iso(), "hosts": hosts}


def api_hosts_history(range_name="1h"):
    cfg = config()
    ids = [h["id"] for h in cfg.get("hosts", [])]
    return history().query(range_name=range_name, host_ids=ids)


def start_background_refresh(host_interval_s=3, slow_interval_s=60):
    """Keep host live/24h history and slow integrations (AdGuard/EasyTier/Services)
    continuously fresh in the background even when no browser tab is open.
    """
    def _hosts_loop():
        while True:
            try:
                cfg = config()
                srcs = sources()
                hist = history()

                def _one(h):
                    src = srcs.get("host:" + h["id"])
                    if src is None:
                        return
                    src.refresh_now()
                    data, stale, _age = src.get()
                    if not stale and data is not None:
                        norm = norm_host(h, data)
                        if norm["spark"] is not None:
                            hist.record_live(h["id"], norm["spark"])

                workers = [threading.Thread(target=_one, args=(h,), daemon=True) for h in cfg.get("hosts", [])]
                for w in workers:
                    w.start()
                for w in workers:
                    w.join(timeout=10)
            except Exception as exc:
                sys.stderr.write("host sampler error: %r\n" % (exc,))
            time.sleep(host_interval_s)

    def _slow_loop():
        while True:
            try:
                srcs = sources()
                for key in ("adguard", "easytier", "services"):
                    src = srcs.get(key)
                    if src is not None:
                        src.refresh_now()
            except Exception as exc:
                sys.stderr.write("slow sampler error: %r\n" % (exc,))
            time.sleep(slow_interval_s)

    t1 = threading.Thread(target=_hosts_loop, name="host-live-sampler", daemon=True)
    t2 = threading.Thread(target=_slow_loop, name="slow-source-sampler", daemon=True)
    t1.start()
    t2.start()
    return t1, t2


def _merge(name, defaults):
    data, stale, age = sources()[name].get()
    out = dict(defaults)
    if isinstance(data, dict):
        out.update(data)
    out["ready"] = isinstance(data, dict)
    out["stale"] = stale
    out["age_s"] = age
    return out


def api_easytier():
    return _merge("easytier", {
        "network": "",
        "ipv4": "",
        "peers_online": 0,
        "peers_total": 0,
        "best_public_ms": -1,
        "peers": [],
        "updated": now_iso(),
    })


def api_adguard():
    return _merge("adguard", {
        "enabled": None,
        "queries": 0,
        "blocked": 0,
        "rate": 0,
        "avg_ms": 0,
        "trend": [],
        "top_domains": [],
        "top_clients": [],
        "client_names": {},
        "version": None,
        "uptime": None,
        "updated": now_iso(),
    })


def api_services():
    cfg = config()
    data, _stale, _age = sources()["services"].get()
    return {
        "updated": now_iso(),
        "profiles": normalize_profiles(cfg.get("network_profiles")),
        "services": data or [],
    }


def render_skeleton_html(host_count, svc_count):
    """Pre-render exact-geometry skeletons into the initial HTML so first paint has zero shift."""
    metric_cell = (
        '<div class="metric">'
        '<div class="v"><span class="skel skel-v"></span></div>'
        '<div class="l"><span class="skel skel-l"></span></div>'
        '</div>'
    )
    host_card = (
        '<div class="card is-skeleton" aria-hidden="true">'
        '<div class="card-main"><div class="content">'
        '<div class="card-head"><h3><span class="skel skel-title"></span></h3></div>'
        '<div class="sub-row"><div class="sub"><span class="skel skel-sub"></span></div></div>'
        '<div class="metrics">' + (metric_cell * 4) + '</div>'
        '</div></div></div>'
    )
    peer_row = (
        '<li aria-hidden="true"><span class="who"><span class="skel skel-name"></span></span>'
        '<span class="meta"><span class="skel skel-meta"></span></span></li>'
    )
    ag_row = (
        '<li aria-hidden="true"><span class="skel skel-ag-name"></span>'
        '<span class="skel skel-ag-val"></span></li>'
    )
    svc_row = (
        '<div class="service" aria-hidden="true"><span class="svc-main">'
        '<span class="skel skel-dot"></span><span class="skel skel-name"></span></span>'
        '<div class="svc-right"><span class="skel skel-meta"></span></div></div>'
    )
    return {
        "hosts": host_card * max(int(host_count or 3), 1),
        "peers": peer_row * 4,
        "ag": ag_row * 5,
        "services": svc_row * max(int(svc_count or 4), 1),
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "homelab-dashboard"

    def do_HEAD(self):
        self._head_only = True
        self.do_GET()

    def do_GET(self):
        self._head_only = False
        parts = urllib.parse.urlsplit(self.path)
        path = parts.path
        try:
            if path in STATIC_ROUTES:
                return self._static(STATIC_ROUTES[path])
            if path == "/healthz":
                return self._json({"ok": True, "config": os.path.exists(CONFIG_PATH), "time": now_iso()})
            if path == "/api/hosts/history":
                qs = urllib.parse.parse_qs(parts.query)
                rng = (qs.get("range") or ["1h"])[0]
                return self._json(api_hosts_history(rng))
            route = {
                "/api/hosts": api_hosts,
                "/api/easytier": api_easytier,
                "/api/adguard": api_adguard,
                "/api/services": api_services,
            }.get(path)
            if route:
                return self._json(route())
            return self._send(404, b'{"error":"not found"}', "application/json; charset=utf-8")
        except Exception as exc:  # upstream/config failures must not kill the server
            sys.stderr.write("error serving %s: %r\n" % (path, exc))
            body = json.dumps({"error": str(exc)}, ensure_ascii=False).encode("utf-8")
            return self._send(500, body, "application/json; charset=utf-8")

    def _send(self, code, body, ctype):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if not getattr(self, "_head_only", False):
            self.wfile.write(body)

    def _json(self, payload):
        self._send(200, json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                   "application/json; charset=utf-8")

    def _static(self, name):
        if name == "index.html":
            return self._page()
        try:
            with open(os.path.join(STATIC_DIR, name), "rb") as f:
                body = f.read()
        except OSError:
            return self._send(404, b"not found", "text/plain; charset=utf-8")
        return self._send(200, body, CONTENT_TYPES[name])

    def _page(self):
        """Serve index.html with the CSS and JS inlined.

        The tunnel egress sits several hundred ms away from the origin, so every
        extra request costs a full round trip. One document beats three.
        """
        try:
            with open(os.path.join(STATIC_DIR, "index.html"), encoding="utf-8") as f:
                html = f.read()
            with open(os.path.join(STATIC_DIR, "app.css"), encoding="utf-8") as f:
                css = f.read()
            with open(os.path.join(STATIC_DIR, "app.js"), encoding="utf-8") as f:
                js = f.read()
        except OSError:
            return self._send(404, b"not found", "text/plain; charset=utf-8")
        html = html.replace('<link rel="stylesheet" href="/app.css">',
                            "<style>\n%s\n</style>" % css)
        html = html.replace('<script src="/app.js"></script>',
                            "<script>\n%s\n</script>" % js)
        try:
            cfg = config()
            host_count = len(cfg.get("hosts", []))
            svc_count = len(cfg.get("services", []))
        except Exception:
            host_count, svc_count = 3, 4
        skel = render_skeleton_html(host_count, svc_count)
        html = html.replace("<body>", '<body data-hosts="%d" data-services="%d">' % (host_count, svc_count))
        html = html.replace('<div class="hosts" id="hosts"></div>',
                            '<div class="hosts" id="hosts">' + skel["hosts"] + '</div>')
        html = html.replace('<ul class="peers" id="net-peers"></ul>',
                            '<ul class="peers" id="net-peers">' + skel["peers"] + '</ul>')
        html = html.replace('<ul id="ag-domains"></ul>',
                            '<ul id="ag-domains">' + skel["ag"] + '</ul>')
        html = html.replace('<ul id="ag-clients"></ul>',
                            '<ul id="ag-clients">' + skel["ag"] + '</ul>')
        html = html.replace('<div class="service-row" id="services"></div>',
                            '<div class="service-row" id="services">' + skel["services"] + '</div>')
        return self._send(200, html.encode("utf-8"), CONTENT_TYPES["index.html"])

    def log_message(self, fmt, *args):
        pass


def main():
    cfg = config()
    bind = os.environ.get("HOMELAB_BIND") or cfg.get("bind") or "127.0.0.1"
    port = int(os.environ.get("HOMELAB_PORT") or cfg.get("port") or 19998)
    start_background_refresh(host_interval_s=3, slow_interval_s=60)
    server = ThreadingHTTPServer((bind, port), Handler)
    print("homelab-dashboard on http://%s:%d" % (bind, port), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
