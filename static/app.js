(function () {
  "use strict";
  var KEY = "homelab-theme";
  var N = 60;
  var root = document.documentElement;
  var mq = window.matchMedia("(prefers-color-scheme: dark)");
  var segBtns = [].slice.call(document.querySelectorAll(".theme-seg button"));
  var cards = [];
  var state = { ready: false, hostsStale: false, netStale: false, agStale: false, serviceDown: false };

  function systemTheme() { return mq.matches ? "dark" : "light"; }
  function savedMode() { try { return localStorage.getItem(KEY) || "system"; } catch (e) { return "system"; } }
  function applyMode(mode) {
    root.dataset.theme = mode === "system" ? systemTheme() : mode;
    segBtns.forEach(function (b) { b.classList.toggle("active", b.dataset.mode === mode); });
    redrawAll();
  }
  segBtns.forEach(function (b) {
    b.addEventListener("click", function () {
      var m = b.dataset.mode;
      try {
        if (m === "system") localStorage.removeItem(KEY);
        else localStorage.setItem(KEY, m);
      } catch (e) {}
      applyMode(m);
    });
  });
  mq.addEventListener("change", function () { if (savedMode() === "system") applyMode("system"); });

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function fmt(n) { return Math.round(n).toLocaleString("en-US"); }
  function clockText() { return new Date().toLocaleTimeString("zh-CN", { hour12: false }); }
  function stamp(iso) {
    var d = new Date(String(iso || "").replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
    if (isNaN(d.getTime())) return clockText();
    return d.toLocaleTimeString("zh-CN", { hour12: false });
  }

  function smoothPath(points) {
    var p = points;
    var d = "M" + p[0][0] + "," + p[0][1];
    for (var i = 0; i < p.length - 1; i++) {
      var p0 = p[Math.max(0, i - 1)], p1 = p[i], p2 = p[i + 1], p3 = p[Math.min(p.length - 1, i + 2)];
      var c1x = p1[0] + (p2[0] - p0[0]) / 6, c1y = p1[1] + (p2[1] - p0[1]) / 6;
      var c2x = p2[0] - (p3[0] - p1[0]) / 6, c2y = p2[1] - (p3[1] - p1[1]) / 6;
      d += "C" + c1x + "," + c1y + " " + c2x + "," + c2y + " " + p2[0] + "," + p2[1];
    }
    return d;
  }

  function draw(card) {
    var arr = card.series;
    if (!arr.length) return;
    var lo = Math.min.apply(null, arr), hi = Math.max.apply(null, arr);
    var span = Math.max(hi - lo, 6);
    var pts = arr.map(function (v, i) { return [(i / (N - 1)) * 100, 36 - ((v - lo) / span) * 30]; });
    var line = smoothPath(pts);
    var svg = card.el.querySelector("svg");
    svg.querySelector(".area").setAttribute("d", line + "L100,40 L0,40 Z");
    svg.querySelector(".line").setAttribute("d", line);
  }

  function redrawAll() { cards.forEach(draw); }

  function updateStatus() {
    var text = document.getElementById("status-text");
    var dot = document.getElementById("dot");
    if (!state.ready) {
      text.textContent = "读取中";
      dot.classList.remove("warn");
      return;
    }
    var bad = state.hostsStale || state.netStale || state.agStale || state.serviceDown;
    text.textContent = bad ? "部分异常" : "全部正常";
    dot.classList.toggle("warn", bad);
  }

  function mountCard(h, idx) {
    var el = document.createElement("div");
    el.className = "card";
    el.innerHTML =
      '<svg class="spark" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">' +
      '<defs><linearGradient id="g' + idx + '" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="var(--accent)" stop-opacity="0.22"/>' +
      '<stop offset="100%" stop-color="var(--accent)" stop-opacity="0"/>' +
      '</linearGradient></defs>' +
      '<path class="area" fill="url(#g' + idx + ')" d=""></path>' +
      '<path class="line" fill="none" stroke="var(--accent)" stroke-opacity="0.5" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linecap="round"></path>' +
      '</svg>' +
      '<div class="content">' +
      '<h3>' + esc(h.name) + '</h3>' +
      '<div class="sub"><span class="sub-text">' + esc(h.sub) + '</span><span class="stale" hidden> · 数据过期</span></div>' +
      '<div class="metrics"></div>' +
      '</div>';
    return { el: el, series: [], sig: "" };
  }

  function mountSkeletonCard() {
    var el = document.createElement("div");
    el.className = "card is-skeleton";
    el.setAttribute("aria-hidden", "true");
    var cells = "";
    for (var i = 0; i < 4; i++) {
      cells += '<div class="metric"><span class="skel skel-v"></span><span class="skel skel-l"></span></div>';
    }
    el.innerHTML = '<div class="content"><span class="skel skel-title"></span>' +
      '<span class="skel skel-sub"></span><div class="metrics">' + cells + '</div></div>';
    return { el: el, series: [], sig: "skel" };
  }

  function showSkeletons() {
    var count = parseInt(document.body.getAttribute("data-hosts"), 10) || 3;
    var box = document.getElementById("hosts");
    box.innerHTML = "";
    cards = [];
    for (var i = 0; i < count; i++) {
      var c = mountSkeletonCard();
      box.appendChild(c.el);
      cards.push(c);
    }
    var rows = "";
    for (var j = 0; j < 4; j++) {
      rows += '<div class="service"><span class="skel skel-name"></span>' +
        '<span class="skel skel-meta"></span></div>';
    }
    document.getElementById("services").innerHTML = rows;
    updateStatus();
  }

  function renderMetrics(card, metrics) {
    var box = card.el.querySelector(".metrics");
    var sig = metrics.map(function (m) { return m.label; }).join("|");
    if (sig !== card.sig) {
      box.innerHTML = metrics.map(function (m) {
        return '<div class="metric"><div class="v"></div><div class="l">' + esc(m.label) + '</div></div>';
      }).join("");
      card.sig = sig;
    }
    [].forEach.call(box.children, function (cell, i) {
      var v = cell.querySelector(".v");
      v.textContent = metrics[i] ? metrics[i].value : "—";
      v.title = v.textContent;
    });
  }

  function renderHosts(d) {
    var list = d.hosts || [];
    var box = document.getElementById("hosts");
    if (cards.length !== list.length || (cards[0] && cards[0].sig === "skel")) {
      box.innerHTML = "";
      cards = list.map(function (h, i) {
        var c = mountCard(h, i);
        box.appendChild(c.el);
        return c;
      });
    }
    var anyStale = false;
    list.forEach(function (h, i) {
      var card = cards[i];
      card.el.querySelector(".sub-text").textContent = h.sub || "";
      card.el.querySelector(".stale").hidden = !h.stale;
      if (h.stale) anyStale = true;
      renderMetrics(card, h.metrics || []);
      if (typeof h.spark === "number") {
        if (!card.series.length) {
          for (var k = 0; k < N; k++) card.series.push(h.spark);
        } else {
          card.series.push(h.spark);
          if (card.series.length > N) card.series.shift();
        }
        draw(card);
      }
    });
    state.hostsStale = anyStale;
    state.ready = true;
    updateStatus();
  }

  function agPath(series, max) {
    var pts = series.map(function (v, i) { return [(i / (series.length - 1)) * 100, 38 - (v / max) * 34]; });
    return smoothPath(pts);
  }

  function listHtml(rows) {
    return (rows || []).map(function (r) {
      return '<li><span class="n">' + esc(r[0]) + '</span><span class="c">' + fmt(r[1]) + '</span></li>';
    }).join("");
  }

  function renderNet(d) {
    var upd = document.getElementById("net-updated");
    state.netStale = !!d.stale;
    if (!d.ready) {
      // No sample yet: dashes, not zeros, and no timestamp claiming otherwise.
      document.getElementById("net-online").textContent = "—";
      document.getElementById("net-total").textContent = "—";
      document.getElementById("net-best").textContent = "—";
      document.getElementById("net-online-text").textContent = "—";
      document.getElementById("net-peers").innerHTML = "";
      updateStatus();
      return;
    }
    var best = d.best_public_ms;
    var hasBest = typeof best === "number" && best >= 0;
    document.getElementById("net-online").textContent = d.peers_online;
    document.getElementById("net-total").textContent = d.peers_total;
    document.getElementById("net-best").textContent = hasBest ? best.toFixed(1) + " ms" : "—";
    document.getElementById("net-online-text").textContent = (d.peers_online || 0) + "/" + (d.peers_total || 0) + " 在线";
    var ip = String(d.ipv4 || "").split("/")[0];
    document.getElementById("net-sub").textContent = "虚拟专网 " + (d.network || "—") + (ip ? " · 本机 " + ip : "");
    upd.textContent = stamp(d.updated);
    upd.classList.toggle("stale", !!d.stale);
    upd.title = d.stale ? "数据过期 " + (d.age_s || 0) + " 秒" : "";
    document.getElementById("net-peers").innerHTML = (d.peers || []).map(function (p) {
      var who = '<span class="who"><span class="name">' + esc(p.name) + '</span>' + (p.relay ? '<span class="tag">Relay</span>' : '') + '</span>';
      return '<li' + (p.relay ? ' class="relay"' : '') + '>' + who + '<span class="meta">' + esc(p.label) + '</span></li>';
    }).join("");
    updateStatus();
  }

  function renderAg(d) {
    var upd = document.getElementById("ag-updated");
    var sw = document.getElementById("ag-switch");
    state.agStale = !!d.stale;
    // protection_enabled is null when the YAML is unreadable: unknown is not "off",
    // so the switch is not shown at all until the state is actually known.
    var known = d.enabled === true || d.enabled === false;
    sw.hidden = !known;
    sw.setAttribute("aria-checked", d.enabled ? "true" : "false");
    sw.classList.toggle("off", d.enabled === false);
    if (!d.ready) {
      document.getElementById("ag-q").textContent = "—";
      document.getElementById("ag-blocked").textContent = "—";
      document.getElementById("ag-rate").textContent = "—";
      document.getElementById("ag-avg").textContent = "—";
      document.getElementById("ag-domains").innerHTML = "";
      document.getElementById("ag-clients").innerHTML = "";
      updateStatus();
      return;
    }
    document.getElementById("ag-q").textContent = fmt(d.queries || 0);
    document.getElementById("ag-blocked").textContent = fmt(d.blocked || 0);
    document.getElementById("ag-rate").textContent = (d.rate || 0).toFixed(1) + "%";
    document.getElementById("ag-avg").textContent = Math.round(d.avg_ms || 0) + " ms";
    document.getElementById("ag-version").textContent = d.version || "—";
    document.getElementById("ag-uptime").textContent = d.uptime || "—";
    var trend = d.trend || [];
    var max = 1;
    trend.forEach(function (p) { if (p.q > max) max = p.q; });
    if (trend.length > 1) {
      var line = agPath(trend.map(function (p) { return p.q; }), max);
      document.getElementById("ag-line").setAttribute("d", line);
      document.getElementById("ag-area").setAttribute("d", line + "L100,40 L0,40 Z");
      document.getElementById("ag-blocked-line").setAttribute("d", agPath(trend.map(function (p) { return p.b; }), max));
    }
    document.getElementById("ag-domains").innerHTML = listHtml(d.top_domains);
    document.getElementById("ag-clients").innerHTML = listHtml(d.top_clients);
    upd.textContent = stamp(d.updated);
    upd.classList.toggle("stale", !!d.stale);
    upd.title = d.stale ? "数据过期 " + (d.age_s || 0) + " 秒" : "";
    updateStatus();
  }

  function renderServices(d) {
    var list = d.services || [];
    if (!list.length) return;  // nothing sampled yet: leave the skeletons in place
    document.getElementById("services").innerHTML = list.map(function (s) {
      var label = '<span class="name">' + esc(s.name) + '</span><span class="desc">' + esc(s.desc) + '</span>';
      var inner = s.href ? '<a href="' + esc(s.href) + '">' + label + '</a>' : label;
      return '<div class="service"><span>' + inner + '</span><span class="meta' +
        (s.up ? '' : ' stale') + '">' + esc(s.meta) + '</span></div>';
    }).join("");
    state.serviceDown = list.some(function (s) { return !s.up; });
    updateStatus();
  }

  // A failed fetch keeps the last render on screen; the next success recovers.
  function poll(url, render) {
    return fetch(url, { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).then(render).catch(function () {});
  }

  var toastTimer = null;
  function showToast(msg) {
    var t = document.getElementById("toast");
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove("show"); }, 2600);
  }

  function spin(btn, url, render) {
    btn.classList.add("spinning");
    poll(url, render).then(function () { btn.classList.remove("spinning"); });
  }

  document.getElementById("net-refresh").addEventListener("click", function () {
    spin(this, "/api/easytier", renderNet);
  });
  document.getElementById("ag-refresh").addEventListener("click", function () {
    spin(this, "/api/adguard", renderAg);
  });
  document.getElementById("ag-switch").addEventListener("click", function () {
    showToast("只读展示：控制开关需要先给页面加访问保护");
  });

  applyMode(savedMode());
  document.getElementById("clock").textContent = clockText();
  showSkeletons();

  poll("/api/hosts", renderHosts);
  poll("/api/easytier", renderNet);
  poll("/api/adguard", renderAg);
  poll("/api/services", renderServices);

  setInterval(function () { poll("/api/hosts", renderHosts); }, 2000);
  setInterval(function () { document.getElementById("clock").textContent = clockText(); }, 2000);
  setInterval(function () { poll("/api/easytier", renderNet); }, 10000);
  setInterval(function () { poll("/api/adguard", renderAg); }, 10000);
  setInterval(function () { poll("/api/services", renderServices); }, 10000);
})();
