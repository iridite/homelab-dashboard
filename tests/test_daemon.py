#!/usr/bin/env python3
"""Offline unit tests for daemon.py (no network, no real hosts)."""
import datetime
import json
import os
import socket
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import daemon  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURES = os.path.join(HERE, "fixtures")


def wait_stale(src, timeout=2.0):
    """Poll until a failed background refresh has been reported at least once."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        data, stale, age = src.get()
        if stale:
            return data, stale, age
        time.sleep(0.02)
    return src.get()


def settle(src, timeout=2.0):
    """Wait for any in-flight background refresh to finish writing."""
    deadline = time.time() + timeout
    while time.time() < deadline and src._refreshing:
        time.sleep(0.01)


HOST_CFG = {
    "spark": "cpu.total",
    "metrics": [
        {"label": "CPU", "field": "cpu.total", "suffix": "%"},
        {"label": "MEM", "field": "mem.percent", "suffix": "%"},
        {"label": "DISK", "field": "fs.0.percent", "suffix": "%"},
        {"label": "UPTIME", "field": "uptime", "kind": "uptime"},
    ],
}
ROUTER_CFG = {
    "spark": "mem_percent",
    "metrics": [
        {"label": "运行时间", "field": "uptime", "kind": "uptime"},
        {"label": "系统负载", "field": "load", "kind": "text"},
        {"label": "内存", "field": "mem_percent", "suffix": "%"},
        {"label": "状态", "field": "status", "kind": "status"},
    ],
}


def load(name):
    with open(os.path.join(FIXTURES, name), encoding="utf-8") as f:
        return json.load(f)


class UptimeTest(unittest.TestCase):
    def test_formats(self):
        cases = [
            ("3 days, 3:23:52", "3d"),
            ("226天", "226d"),
            (90000, "1d"),
            ("5:00", "5h"),
        ]
        for raw, want in cases:
            self.assertEqual(daemon.format_uptime(raw), want, raw)


class HostNormalizeTest(unittest.TestCase):
    def test_glances(self):
        out = daemon.norm_host(HOST_CFG, load("glances.json"))
        self.assertEqual([m["label"] for m in out["metrics"]], ["CPU", "MEM", "DISK", "UPTIME"])
        self.assertEqual([m["value"] for m in out["metrics"]], ["8%", "37%", "32%", "3d"])
        self.assertAlmostEqual(out["spark"], 8.2)

    def test_router(self):
        out = daemon.norm_host(ROUTER_CFG, load("router.json"))
        self.assertEqual(out["metrics"][3]["value"], "在线")
        self.assertAlmostEqual(out["spark"], 72.0)

    def test_missing_data_keeps_labels(self):
        out = daemon.norm_host(HOST_CFG, None)
        self.assertEqual(len(out["metrics"]), 4)
        self.assertIsNone(out["spark"])


class AdGuardTest(unittest.TestCase):
    def test_querylog(self):
        now = datetime.datetime(2026, 12, 1, 9, 0, 0, tzinfo=datetime.timezone.utc)
        out = daemon.adguard_build({"log": os.path.join(FIXTURES, "querylog.json")}, now=now)
        self.assertEqual(out["queries"], 3)
        self.assertEqual(out["blocked"], 1)
        self.assertEqual(out["rate"], 33.3)
        self.assertEqual(out["avg_ms"], 8.0)
        self.assertEqual(len(out["trend"]), 24)
        self.assertEqual(out["trend"][22]["q"], 3)
        self.assertEqual(out["trend"][22]["b"], 1)
        self.assertEqual(out["top_domains"], [["ads.example.com", 1]])
        self.assertEqual(out["top_clients"], [["192.0.2.21", 3]])


class SourceTest(unittest.TestCase):
    def test_stale_after_failure(self):
        calls = {"n": 0}

        def flaky():
            calls["n"] += 1
            if calls["n"] == 1:
                return {"v": 1}
            raise RuntimeError("upstream down")

        with tempfile.TemporaryDirectory() as tmp:
            src = daemon.Source("probe", flaky, ttl=0, state_dir=tmp)
            self.assertEqual(src.get(), ({"v": 1}, False, 0))
            time.sleep(1.1)
            # Expired data is served at once; the failing refresh runs behind it.
            data, _stale, _age = src.get()
            self.assertEqual(data, {"v": 1})
            data, stale, age = wait_stale(src)
            settle(src)
            self.assertEqual(data, {"v": 1})
            self.assertTrue(stale)
            self.assertGreater(age, 0)

    def test_expired_data_returns_immediately(self):
        gate = threading.Event()
        calls = {"n": 0}

        def fetch():
            calls["n"] += 1
            if calls["n"] == 1:
                return {"v": 1}
            gate.wait(2)
            return {"v": 2}

        with tempfile.TemporaryDirectory() as tmp:
            src = daemon.Source("slow", fetch, ttl=0, state_dir=tmp)
            self.assertEqual(src.get(), ({"v": 1}, False, 0))
            start = time.time()
            data, stale, _age = src.get()
            elapsed = time.time() - start
            gate.set()
            settle(src)
            self.assertEqual(data, {"v": 1})
            self.assertFalse(stale)
            self.assertLess(elapsed, 0.2)

    def test_no_last_good(self):
        def boom():
            raise RuntimeError("upstream down")

        with tempfile.TemporaryDirectory() as tmp:
            data, stale, age = daemon.Source("empty", boom, ttl=0, state_dir=tmp).get()
            self.assertIsNone(data)
            self.assertTrue(stale)
            self.assertEqual(age, 0)

    def test_last_good_survives_restart(self):
        with tempfile.TemporaryDirectory() as tmp:
            daemon.Source("persist", lambda: {"v": 7}, ttl=0, state_dir=tmp).get()

            def boom():
                raise RuntimeError("upstream down")

            src = daemon.Source("persist", boom, ttl=0, state_dir=tmp)
            data, _stale, _age = src.get()
            self.assertEqual(data, {"v": 7})
            data, stale, _age = wait_stale(src)
            settle(src)
            self.assertEqual(data, {"v": 7})
            self.assertTrue(stale)


class ServicesTest(unittest.TestCase):
    def test_up_and_down(self):
        srv = socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        port = srv.getsockname()[1]
        cfg = [{"name": "Probe", "desc": "local", "href": "", "check": ["127.0.0.1", port]}]
        try:
            up = daemon.services_build(cfg)[0]
            self.assertTrue(up["up"])
            self.assertTrue(up["meta"].endswith("ms"), up["meta"])
        finally:
            srv.close()
        down = daemon.services_build(cfg)[0]
        self.assertFalse(down["up"])
        self.assertEqual(down["meta"], "离线")

    def test_legacy_service_compat(self):
        srv = socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        port = srv.getsockname()[1]
        cfg = [{"name": "Legacy", "desc": "old", "href": "https://legacy.example/", "check": ["127.0.0.1", port]}]
        try:
            out = daemon.services_build(cfg)[0]
            self.assertEqual(out["href"], "https://legacy.example/")
            self.assertEqual(
                out["endpoints"],
                [{"net": "default", "label": "直达", "href": "https://legacy.example/"}],
            )
        finally:
            srv.close()

    def test_multi_endpoint_service(self):
        srv = socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        port = srv.getsockname()[1]
        cfg = [{
            "id": "openalice",
            "name": "OpenAlice",
            "desc": "AI",
            "check": ["127.0.0.1", port],
            "endpoints": [
                {"net": "campus-lan", "label": "办公网", "href": "http://192.0.2.20:47330/"},
                {"net": "easytier", "label": "EasyTier", "href": "http://198.51.100.20:47330/"},
                {"net": "empty", "label": "skip", "href": ""},
            ],
        }]
        try:
            out = daemon.services_build(cfg)[0]
            self.assertEqual(out["id"], "openalice")
            self.assertEqual(out["href"], "http://192.0.2.20:47330/")
            self.assertEqual(len(out["endpoints"]), 2)
            self.assertTrue(out["up"])
            self.assertFalse(out["optional"])
        finally:
            srv.close()

    def test_optional_service_flag(self):
        out = daemon.services_build([{
            "id": "sync",
            "name": "Syncthing",
            "href": "https://sync.example.com/",
            "check": ["127.0.0.1", 1],
            "optional": True,
        }])[0]
        self.assertFalse(out["up"])
        self.assertTrue(out["optional"])

    def test_api_profiles_and_host_endpoints(self):
        cfg_data = {
            "network_profiles": [
                {
                    "id": "home-lan",
                    "label": "家里 LAN",
                    "short": "家",
                    "priority": 10,
                    "host_patterns": ["^192\\.168\\.1\\."],
                    "probe_url": "http://192.168.1.10:19998/healthz",
                }
            ],
            "hosts": [
                {
                    "id": "nas",
                    "name": "NAS",
                    "url": "http://127.0.0.1:61208/api/4/all",
                    "timeout": 7,
                    "ttl": 5,
                    "metrics": [],
                },
                {
                    "id": "router",
                    "name": "CR660x",
                    "url": "http://127.0.0.1:18080/api/status.json",
                    "endpoints": [
                        {"net": "home-lan", "label": "直连", "href": "http://192.168.1.1/"},
                    ],
                    "metrics": [],
                },
            ],
            "services": [],
        }

        class FakeSource:
            def __init__(self, payload):
                self.payload = payload

            def get(self):
                return self.payload, False, 0

        old_cfg, old_src = daemon._config, daemon._sources
        try:
            daemon._config = cfg_data
            daemon._sources = {
                "host:nas": FakeSource({"cpu": {"total": 1.0}}),
                "host:router": FakeSource({"status": "Online"}),
                "services": FakeSource([]),
            }
            svc_resp = daemon.api_services()
            self.assertEqual(len(svc_resp["profiles"]), 1)
            self.assertEqual(svc_resp["profiles"][0]["id"], "home-lan")

            host_resp = daemon.api_hosts()
            self.assertNotIn("endpoints", host_resp["hosts"][0])
            self.assertEqual(host_resp["hosts"][1]["endpoints"][0]["href"], "http://192.168.1.1/")

            cfg_data_no_profiles = dict(cfg_data)
            del cfg_data_no_profiles["network_profiles"]
            daemon._config = cfg_data_no_profiles
            self.assertEqual(daemon.api_services()["profiles"], [])
        finally:
            daemon._config, daemon._sources = old_cfg, old_src


class FaviconStaticTest(unittest.TestCase):
    def test_favicon_routes_and_files(self):
        expected = {
            "/favicon.svg": ("favicon.svg", "image/svg+xml"),
            "/favicon.ico": ("favicon.ico", "image/x-icon"),
            "/apple-touch-icon.png": ("apple-touch-icon.png", "image/png"),
        }
        for route, (filename, ctype) in expected.items():
            self.assertEqual(daemon.STATIC_ROUTES.get(route), filename)
            self.assertEqual(daemon.CONTENT_TYPES.get(filename), ctype)
            fpath = os.path.join(daemon.STATIC_DIR, filename)
            self.assertTrue(os.path.isfile(fpath), fpath)
            self.assertGreater(os.path.getsize(fpath), 0, fpath)

        with open(os.path.join(daemon.STATIC_DIR, "index.html"), encoding="utf-8") as f:
            html = f.read()
        self.assertIn('href="/favicon.svg"', html)
        self.assertIn('href="/favicon.ico"', html)
        self.assertIn('href="/apple-touch-icon.png"', html)

    def test_ssr_skeleton_html_counts(self):
        skel = daemon.render_skeleton_html(4, 8)
        self.assertEqual(skel["hosts"].count("card is-skeleton"), 4)
        self.assertEqual(skel["services"].count('class="service"'), 8)
        self.assertEqual(skel["peers"].count("<li "), 4)
        self.assertEqual(skel["ag"].count("<li "), 5)


class HostHistoryTest(unittest.TestCase):
    def test_record_persist_prune_and_query(self):
        base = 1798300800  # exact minute boundary
        with tempfile.TemporaryDirectory() as tmp:
            h = daemon.HostHistory(state_dir=tmp)
            # Old point (>24h ago) should be pruned once newer points arrive
            h.record("nas", 5.0, now=base - 90000)
            # Two writes inside the same minute overwrite cleanly
            h.record("nas", 10.0, now=base - 1800 + 5)
            h.record("nas", 14.0, now=base - 1800 + 40)
            # Another point 15 minutes later
            h.record("nas", 20.0, now=base - 900 + 10)
            h.record("nas", 30.0, now=base - 840 + 10)  # same 15m bucket as -900

            # Reload from disk
            h2 = daemon.HostHistory(state_dir=tmp)
            q1h = h2.query("1h", host_ids=["nas", "router"], now=base)
            self.assertEqual(q1h["range"], "1h")
            self.assertEqual(q1h["hosts"]["nas"], [
                [base - 1800, 14.0],
                [base - 900, 20.0],
                [base - 840, 30.0],
            ])
            self.assertEqual(q1h["hosts"]["router"], [])

            q24h = h2.query("24h", host_ids=["nas"], now=base)
            self.assertEqual(q24h["range"], "24h")
            # 15-minute buckets: -1800 -> 14.0, -900 -> avg(20.0, 30.0) = 25.0
            self.assertEqual(q24h["hosts"]["nas"], [
                [base - 1800, 14.0],
                [base - 900, 25.0],
            ])

            # Cold-start live_points seeds from disk history so fresh page loads never start flat
            self.assertEqual(h2.live_points("nas"), [
                [base - 1800, 14.0],
                [base - 900, 20.0],
                [base - 840, 30.0],
            ])
            # record_live tracks 2s-deduped in-memory live series + persists 1m bucket
            h2.record_live("nas", 35.0, now=base)
            h2.record_live("nas", 36.0, now=base + 1)  # within 2s -> overwrites last live point
            h2.record_live("nas", 42.0, now=base + 3)
            self.assertEqual(h2.live_points("nas"), [[base, 36.0], [base + 3, 42.0]])

    def test_norm_host_spark_metadata(self):
        out = daemon.norm_host(HOST_CFG, load("glances.json"))
        self.assertEqual(out["spark_label"], "CPU")
        self.assertEqual(out["spark_suffix"], "%")
        out_r = daemon.norm_host(ROUTER_CFG, load("router.json"))
        self.assertEqual(out_r["spark_label"], "内存")
        self.assertEqual(out_r["spark_suffix"], "%")


class HostDetailsAndWatchdogTest(unittest.TestCase):
    def test_extract_glances_details_and_watchdog(self):
        payload = {
            "sensors": [
                {"label": "Core 0", "unit": "C", "value": 34, "type": "temperature_core"},
                {"label": "Core 1", "unit": "C", "value": 41, "type": "temperature_core"},
                {"label": "Composite", "unit": "C", "value": 38, "type": "temperature_core"},
                {"label": "Sensor 1", "unit": "C", "value": 49, "type": "temperature_core"},
            ],
            "fs": [
                {"mnt_point": "/", "percent": 20.0, "used": 10737418240, "size": 53687091200, "fs_type": "btrfs"},
                {"mnt_point": "/home", "percent": 20.0, "used": 10737418240, "size": 53687091200, "fs_type": "btrfs"},
                {"mnt_point": "/var/lib/containers/storage/overlay", "percent": 20.0, "used": 10737418240, "size": 53687091200, "fs_type": "overlay"},
                {"mnt_point": "/vol1", "percent": 66.5, "used": 33129021440, "size": 51275366400, "fs_type": "btrfs"},
            ],
            "network": [
                {"interface_name": "eno1", "bytes_recv_rate_per_sec": 20480.0, "bytes_sent_rate_per_sec": 5120.0},
                {"interface_name": "veth123", "bytes_recv_rate_per_sec": 99999.0, "bytes_sent_rate_per_sec": 99999.0},
                {"interface_name": "tun0", "bytes_recv_rate_per_sec": 10240.0, "bytes_sent_rate_per_sec": 10240.0},
            ],
            "programlist": [
                {"name": "cloudflared"},
                {"name": "easytier-core"},
            ],
        }
        cfg = {
            "watch_procs": [
                {"name": "cloudflared", "label": "Tunnel"},
                {"name": "mihomo", "label": "Mihomo"},
                "easytier-core",
            ]
        }
        d = daemon.extract_host_details(cfg, payload)
        self.assertEqual(d["temps"], [{"label": "CPU", "value": 41}, {"label": "NVMe", "value": 38}])
        self.assertEqual([x["mnt"] for x in d["disks"]], ["/", "/vol1"])
        self.assertEqual(d["net"], {"rx": "20.0 KB/s", "tx": "5.0 KB/s"})
        self.assertEqual(d["watch"], [
            {"name": "cloudflared", "label": "Tunnel", "up": True},
            {"name": "mihomo", "label": "Mihomo", "up": False},
            {"name": "easytier-core", "label": "easytier-core", "up": True},
        ])

    def test_extract_router_fallback_notes(self):
        d = daemon.extract_host_details({}, {"mem_used_mb": 512, "mem_total_mb": 1024, "load_1": 0.1, "load_5": 0.2})
        self.assertEqual(d["notes"], [
            {"label": "内存详情", "value": "512 / 1024 MB"},
            {"label": "1m / 5m 负载", "value": "0.1 / 0.2"},
        ])


class ClientNameResolverTest(unittest.TestCase):
    def test_three_tier_resolution_and_cache(self):
        calls = {"rdns": 0, "mdns": 0}

        def fake_rdns(ip, server):
            calls["rdns"] += 1
            return "OPPO-Phone" if ip == "192.0.2.42" else None

        def fake_mdns(ip):
            calls["mdns"] += 1
            return "LX06" if ip == "192.0.2.153" else None

        res = daemon.ClientNameResolver(ttl=600, rdns_fn=fake_rdns, mdns_fn=fake_mdns)
        aliases = {"192.0.2.118": "Living Room TV"}

        # Tier 1: static alias wins without touching rDNS/mDNS
        self.assertEqual(res.resolve("192.0.2.118", aliases=aliases, rdns_server="192.0.2.1", now=1000), "Living Room TV")
        self.assertEqual(calls, {"rdns": 0, "mdns": 0})

        # Tier 2: rDNS hit skips mDNS
        self.assertEqual(res.resolve("192.0.2.42", aliases=aliases, rdns_server="192.0.2.1", now=1000), "OPPO-Phone")
        self.assertEqual(calls, {"rdns": 1, "mdns": 0})

        # Tier 3: rDNS miss falls back to mDNS
        self.assertEqual(res.resolve("192.0.2.153", aliases=aliases, rdns_server="192.0.2.1", now=1000), "LX06")
        self.assertEqual(calls, {"rdns": 2, "mdns": 1})

        # Cached hit within TTL makes no extra calls
        self.assertEqual(res.resolve("192.0.2.153", aliases=aliases, rdns_server="192.0.2.1", now=1100), "LX06")
        self.assertEqual(calls, {"rdns": 2, "mdns": 1})

    def test_adguard_build_populates_client_names(self):
        now = datetime.datetime(2026, 12, 1, 9, 0, 0, tzinfo=datetime.timezone.utc)
        res = daemon.ClientNameResolver(
            ttl=600,
            rdns_fn=lambda ip, srv: "MacBook" if ip == "192.0.2.21" else None,
            mdns_fn=lambda ip: None,
        )
        out = daemon.adguard_build({"log": os.path.join(FIXTURES, "querylog.json")}, now=now, resolver=res)
        self.assertEqual(out["top_clients"], [["192.0.2.21", 3]])
        self.assertEqual(out["client_names"], {"192.0.2.21": "MacBook"})


if __name__ == "__main__":
    unittest.main()
