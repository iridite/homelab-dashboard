(function () {
  "use strict";
  var KEY = "homelab-theme";
  var NET_KEY = "homelab-net-mode";
  var HOST_RANGE_KEY = "homelab-host-range";
  var PROBE_TIMEOUT_MS = 900;
  var REPROBE_STALE_MS = 60000;
  var N = 60;
  var root = document.documentElement;
  var mq = window.matchMedia("(prefers-color-scheme: dark)");
  var segBtns = [].slice.call(document.querySelectorAll(".theme-seg button"));
  var rangeBtns = [].slice.call(document.querySelectorAll("#host-range-seg button"));
  var hostRange = savedHostRange();
  var hostHistory = {};
  var cards = [];
  var lastHostsData = null;
  var lastServicesData = null;
  var agTrendPts = [];
  var pollTimers = [];
  var inFlight = {};
  var htmlCache = {};
  var state = { ready: false, hostsStale: false, hostsAlert: false, netStale: false, agStale: false, serviceDown: false };
  var netState = {
    profiles: [],
    byId: {},
    states: {},
    mode: savedNetMode(),
    hostHintNet: "",
    probing: false,
    probed: false,
    lastProbeAt: 0,
    sig: ""
  };

  function systemTheme() { return mq.matches ? "dark" : "light"; }
  function savedMode() { try { return localStorage.getItem(KEY) || "system"; } catch (e) { return "system"; } }
  function savedHostRange() {
    try {
      var r = localStorage.getItem(HOST_RANGE_KEY);
      return (r === "1h" || r === "24h") ? r : "live";
    } catch (e) { return "live"; }
  }
  function applyHostRange(rng, fetchNow) {
    hostRange = (rng === "1h" || rng === "24h") ? rng : "live";
    try {
      if (hostRange === "live") localStorage.removeItem(HOST_RANGE_KEY);
      else localStorage.setItem(HOST_RANGE_KEY, hostRange);
    } catch (e) {}
    rangeBtns.forEach(function (b) { b.classList.toggle("active", b.dataset.range === hostRange); });
    if (hostRange !== "live" && fetchNow) fetchHostHistory();
    else redrawAll();
  }
  function fetchHostHistory() {
    if (hostRange === "live") return;
    var reqRange = hostRange;
    poll("/api/hosts/history?range=" + encodeURIComponent(reqRange), function (d) {
      if (d && d.range === reqRange) {
        hostHistory[reqRange] = d.hosts || {};
        if (hostRange === reqRange) redrawAll();
      }
    });
  }
  rangeBtns.forEach(function (b) {
    b.addEventListener("click", function () { applyHostRange(b.dataset.range, true); });
  });
  function savedNetMode() { try { return localStorage.getItem(NET_KEY) || "auto"; } catch (e) { return "auto"; } }
  function saveNetMode(mode) {
    try {
      if (mode === "auto") localStorage.removeItem(NET_KEY);
      else localStorage.setItem(NET_KEY, mode);
    } catch (e) {}
  }
  function isHttps() { return window.location.protocol === "https:"; }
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

  // Fritsch-Carlson monotone cubic spline: smooth without overshoot on step spikes.
  function monotonePath(p) {
    var n = p.length;
    if (n < 2) return "";
    if (n === 2) return "M" + p[0][0].toFixed(2) + "," + p[0][1].toFixed(2) + "L" + p[1][0].toFixed(2) + "," + p[1][1].toFixed(2);
    var dx = [], dy = [], m = [], t = new Array(n);
    for (var i = 0; i < n - 1; i++) {
      dx[i] = p[i + 1][0] - p[i][0];
      dy[i] = p[i + 1][1] - p[i][1];
      m[i] = dx[i] !== 0 ? dy[i] / dx[i] : 0;
    }
    t[0] = m[0];
    t[n - 1] = m[n - 2];
    for (var j = 1; j < n - 1; j++) {
      if (m[j - 1] * m[j] <= 0) {
        t[j] = 0;
      } else {
        var w1 = 2 * dx[j] + dx[j - 1];
        var w2 = dx[j] + 2 * dx[j - 1];
        t[j] = (w1 + w2) / (w1 / m[j - 1] + w2 / m[j]);
      }
    }
    var d = "M" + p[0][0].toFixed(2) + "," + p[0][1].toFixed(2);
    for (var k = 0; k < n - 1; k++) {
      var step = dx[k] / 3;
      var c1x = p[k][0] + step;
      var c1y = p[k][1] + step * t[k];
      var c2x = p[k + 1][0] - step;
      var c2y = p[k + 1][1] - step * t[k + 1];
      d += "C" + c1x.toFixed(2) + "," + c1y.toFixed(2) + " " + c2x.toFixed(2) + "," + c2y.toFixed(2) + " " + p[k + 1][0].toFixed(2) + "," + p[k + 1][1].toFixed(2);
    }
    return d;
  }

  function fmtVal(v, suffix) {
    return (Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1)) + (suffix || "");
  }

  function sparkStrokeColor(val, suffix) {
    if (suffix === "%") {
      if (val >= 90) return "var(--danger)";
      if (val >= 75) return "var(--warn)";
    }
    return "var(--accent)";
  }

  function copyText(text, label) {
    if (!text) return;
    var msg = "已复制 " + (label || text);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        showToast(msg);
      }).catch(function () {
        fallbackCopy(text, msg);
      });
      return;
    }
    fallbackCopy(text, msg);
  }
  function fallbackCopy(text, msg) {
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      showToast(msg);
    } catch (e) {}
  }
  function extractCopyTarget(text) {
    var m = /\b(?:\d{1,3}\.){3}\d{1,3}\b/.exec(text || "");
    return m ? m[0] : (text || "").trim();
  }

  function setHtmlIfChanged(el, key, html) {
    if (!el || htmlCache[key] === html) return;
    htmlCache[key] = html;
    el.innerHTML = html;
  }

  function placeLiveDot(card) {
    var liveDot = card.el.querySelector(".spark-live-dot");
    if (!liveDot) return;
    if (!card.drawn || !card.drawn.length) {
      liveDot.classList.remove("visible");
      return;
    }
    var lastPt = card.drawn[card.drawn.length - 1];
    liveDot.style.left = lastPt.x.toFixed(2) + "%";
    liveDot.style.top = (54 + (lastPt.y / 40) * 46).toFixed(2) + "%";
    liveDot.classList.add("visible");
  }

  function updateCardHover(card) {
    if (card.hoverTargetX == null || !card.drawn || !card.drawn.length) return;
    var el = card.el;
    var main = el.querySelector(".card-main") || el;
    var cursor = main.querySelector(".spark-cursor");
    var dot = main.querySelector(".spark-dot");
    var tip = main.querySelector(".spark-tip");
    var rect = main.getBoundingClientRect();
    if (!rect.width) return;
    var bestIdx = 0, bestDist = Infinity;
    for (var i = 0; i < card.drawn.length; i++) {
      var dist = Math.abs(card.drawn[i].x - card.hoverTargetX);
      if (dist < bestDist) { bestDist = dist; bestIdx = i; }
    }
    var pt = card.drawn[bestIdx];
    var pxX = (pt.x / 100) * rect.width;
    cursor.style.left = pt.x.toFixed(2) + "%";
    dot.style.left = pt.x.toFixed(2) + "%";
    dot.style.top = (54 + (pt.y / 40) * 46).toFixed(2) + "%";
    tip.textContent = fmtTime(pt.ts, hostRange === "live") + " · " + (card.sparkLabel || "负载") + " " + fmtVal(pt.val, card.sparkSuffix);
    var tipW = tip.offsetWidth || 110;
    var left = Math.max(10, Math.min(rect.width - tipW - 10, pxX - tipW / 2));
    tip.style.left = left + "px";
  }

  function fmtTime(tsSec, withSec) {
    var d = new Date(tsSec * 1000);
    if (isNaN(d.getTime())) return "--:--";
    return d.toLocaleTimeString("zh-CN", {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: withSec ? "2-digit" : undefined
    });
  }

  function cardPoints(card) {
    if (hostRange === "live") return card.live;
    var map = hostHistory[hostRange];
    var pts = (map && card.id && map[card.id]) ? map[card.id] : [];
    if (pts.length) return pts;
    return card.live.length ? [card.live[card.live.length - 1]] : [];
  }

  function draw(card) {
    var raw = cardPoints(card);
    var svg = card.el.querySelector("svg");
    if (!svg) return;
    var peek = card.el.querySelector(".stat-peek");
    if (!raw.length) {
      svg.querySelector(".area").setAttribute("d", "");
      svg.querySelector(".line").setAttribute("d", "");
      card.drawn = [];
      if (peek) { peek.textContent = ""; peek.classList.remove("has-stats"); }
      placeLiveDot(card);
      return;
    }
    var vals = raw.map(function (p) { return p[1]; });
    var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
    var avg = vals.reduce(function (a, b) { return a + b; }, 0) / vals.length;
    var lastVal = vals[vals.length - 1];
    var isPct = card.sparkSuffix === "%";
    var yLo = (isPct && hi < 30) ? 0 : Math.max(0, lo - Math.max((hi - lo) * 0.15, 2));
    var ySpan = Math.max(hi - yLo, isPct ? 20 : 6);
    var yHi = yLo + ySpan;

    var xMax = 98.5;
    var pts;
    if (hostRange === "live") {
      var arr = raw.length === 1 ? [raw[0], raw[0]] : raw;
      var denom = Math.max(arr.length - 1, 1);
      pts = arr.map(function (p, i) {
        var y = 36 - ((p[1] - yLo) / (yHi - yLo)) * 30;
        return [(i / denom) * xMax, Math.max(4, Math.min(37, y))];
      });
      card.drawn = arr.map(function (p, i) {
        return { ts: p[0], val: p[1], x: pts[i][0], y: pts[i][1] };
      });
    } else {
      var winSec = hostRange === "24h" ? 86400 : 3600;
      var tEnd = Math.max(Math.floor(Date.now() / 1000), raw[raw.length - 1][0]);
      var tStart = tEnd - winSec;
      var arrH = raw.slice();
      pts = arrH.map(function (p) {
        var x = Math.max(0, Math.min(xMax, ((p[0] - tStart) / winSec) * xMax));
        var y = 36 - ((p[1] - yLo) / (yHi - yLo)) * 30;
        return [x, Math.max(4, Math.min(37, y))];
      });
      if (pts.length === 1) {
        pts = [[Math.max(0, pts[0][0] - 2), pts[0][1]], pts[0]];
        arrH = [arrH[0], arrH[0]];
      }
      card.drawn = arrH.map(function (p, i) {
        return { ts: p[0], val: p[1], x: pts[i][0], y: pts[i][1] };
      });
    }

    var strokeColor = card.stale ? "var(--warn)" : sparkStrokeColor(lastVal, card.sparkSuffix);
    var stops = svg.querySelectorAll("stop");
    if (stops.length >= 2) {
      stops[0].setAttribute("stop-color", strokeColor);
      stops[1].setAttribute("stop-color", strokeColor);
    }
    var lineEl = svg.querySelector(".line");
    lineEl.setAttribute("stroke", strokeColor);
    var liveDot = card.el.querySelector(".spark-live-dot");
    var hoverDot = card.el.querySelector(".spark-dot");
    var cursor = card.el.querySelector(".spark-cursor");
    if (liveDot) liveDot.style.background = strokeColor;
    if (hoverDot) hoverDot.style.background = strokeColor;
    if (cursor) cursor.style.background = "color-mix(in srgb, " + strokeColor + " 45%, transparent)";

    var line = monotonePath(pts);
    var areaStartX = pts[0][0].toFixed(2);
    var areaEndX = pts[pts.length - 1][0].toFixed(2);
    svg.querySelector(".area").setAttribute("d", line + "L" + areaEndX + ",40 L" + areaStartX + ",40 Z");
    lineEl.setAttribute("d", line);

    if (peek) {
      if (hostRange !== "live") {
        peek.textContent = "均 " + fmtVal(avg, card.sparkSuffix) + " · 峰 " + fmtVal(hi, card.sparkSuffix);
        peek.classList.add("has-stats");
      } else {
        peek.textContent = "";
        peek.classList.remove("has-stats");
      }
    }
    placeLiveDot(card);
    if (card.el.classList.contains("hovering")) updateCardHover(card);
  }

  function bindCardHover(card) {
    var el = card.el;
    var main = el.querySelector(".card-main") || el;
    main.addEventListener("mousemove", function (e) {
      if (!card.drawn || !card.drawn.length) return;
      var rect = main.getBoundingClientRect();
      card.hoverTargetX = ((e.clientX - rect.left) / Math.max(rect.width, 1)) * 100;
      el.classList.add("hovering");
      updateCardHover(card);
    });
    main.addEventListener("mouseleave", function () {
      card.hoverTargetX = null;
      el.classList.remove("hovering");
    });
    main.addEventListener("click", function (e) {
      if (e.target.closest("a")) return;
      var sub = e.target.closest(".sub-text.copyable");
      if (sub) {
        e.stopPropagation();
        var target = extractCopyTarget(sub.textContent);
        if (target) copyText(target);
        return;
      }
      if (!card.hasDetails) return;
      el.classList.toggle("expanded");
      el.setAttribute("aria-expanded", el.classList.contains("expanded") ? "true" : "false");
    });
    el.addEventListener("keydown", function (e) {
      if (!card.hasDetails) return;
      if (e.target !== el) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        el.classList.toggle("expanded");
        el.setAttribute("aria-expanded", el.classList.contains("expanded") ? "true" : "false");
      }
    });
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
    var bad = state.hostsStale || state.hostsAlert || state.netStale || state.agStale || state.serviceDown;
    text.textContent = bad ? "部分异常" : "全部正常";
    dot.classList.toggle("warn", bad);
  }

  function mountCard(h, idx) {
    var el = document.createElement("div");
    el.className = "card";
    el.tabIndex = 0;
    el.setAttribute("aria-expanded", "false");
    el.innerHTML =
      '<div class="card-main">' +
      '<svg class="spark" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">' +
      '<defs><linearGradient id="g' + idx + '" x1="0" y1="0" x2="0" y2="1">' +
      '<stop offset="0%" stop-color="var(--accent)" stop-opacity="0.15"/>' +
      '<stop offset="100%" stop-color="var(--accent)" stop-opacity="0"/>' +
      '</linearGradient></defs>' +
      '<path class="area" fill="url(#g' + idx + ')" d=""></path>' +
      '<path class="line" fill="none" stroke="var(--accent)" stroke-opacity="0.62" stroke-width="1.8" vector-effect="non-scaling-stroke" stroke-linecap="round"></path>' +
      '</svg>' +
      '<div class="spark-live-dot" aria-hidden="true"></div>' +
      '<div class="spark-cursor" aria-hidden="true"></div>' +
      '<div class="spark-dot" aria-hidden="true"></div>' +
      '<div class="spark-tip" aria-hidden="true"></div>' +
      '<div class="content">' +
      '<div class="card-head"><h3>' + esc(h.name) + '</h3><div class="card-head-right"><span class="host-alert" hidden></span><a class="host-go" hidden target="_blank" rel="noopener noreferrer"></a></div></div>' +
      '<div class="sub-row"><div class="sub"><span class="sub-text copyable" title="点击复制地址">' + esc(h.sub) + '</span><span class="stale" hidden> · 数据过期</span></div><div class="stat-peek" aria-hidden="true"></div></div>' +
      '<div class="metrics"></div>' +
      '</div>' +
      '</div>' +
      '<div class="card-drawer"></div>';
    var card = {
      el: el,
      id: h.id || "",
      sparkLabel: h.spark_label || "负载",
      sparkSuffix: h.spark_suffix != null ? h.spark_suffix : "%",
      live: [],
      drawn: [],
      hasDetails: false,
      drawerSig: "",
      sig: ""
    };
    bindCardHover(card);
    return card;
  }

  function renderDrawer(card, details) {
    var drawer = card.el.querySelector(".card-drawer");
    var alertEl = card.el.querySelector(".host-alert");
    var has = !!(details && (
      (details.temps && details.temps.length) ||
      (details.disks && details.disks.length) ||
      details.net ||
      (details.watch && details.watch.length) ||
      (details.notes && details.notes.length)
    ));
    card.hasDetails = has;
    card.el.classList.toggle("expandable", has);
    if (!has) {
      card.el.classList.remove("expanded", "has-alert");
      if (alertEl) alertEl.hidden = true;
      drawer.innerHTML = "";
      card.drawerSig = "";
      return false;
    }

    var watch = details.watch || [];
    var downCount = watch.filter(function (w) { return !w.up; }).length;
    card.el.classList.toggle("has-alert", downCount > 0);
    if (alertEl) {
      alertEl.hidden = downCount === 0;
      if (downCount > 0) {
        alertEl.textContent = downCount + " 项异常";
        alertEl.title = "点击卡片查看离线守护进程";
      }
    }

    var sig = JSON.stringify(details);
    if (sig === card.drawerSig) return downCount > 0;
    card.drawerSig = sig;

    var html = "";
    var rowItems = [];
    if (details.temps && details.temps.length) {
      details.temps.forEach(function (t) {
        var cls = t.value >= 75 ? ' class="warn"' : "";
        rowItems.push('<span class="drawer-kv">' + esc(t.label) + '<strong' + cls + '>' + esc(t.value) + '°C</strong></span>');
      });
    }
    if (details.net) {
      rowItems.push('<span class="drawer-kv">网速<strong>↓ ' + esc(details.net.rx) + ' · ↑ ' + esc(details.net.tx) + '</strong></span>');
    }
    if (details.notes && details.notes.length) {
      details.notes.forEach(function (n) {
        rowItems.push('<span class="drawer-kv">' + esc(n.label) + '<strong>' + esc(n.value) + '</strong></span>');
      });
    }
    if (rowItems.length) {
      html += '<div class="drawer-row">' + rowItems.join("") + '</div>';
    }

    if (details.disks && details.disks.length) {
      html += '<div class="drawer-block"><div class="drawer-title">存储分卷</div><ul class="disk-list">' +
        details.disks.map(function (d) {
          var cls = d.pct >= 90 ? "danger" : (d.pct >= 80 ? "warn" : "");
          var w = Math.max(2, Math.min(100, d.pct));
          return '<li><span class="disk-mnt">' + esc(d.mnt) + '</span>' +
            '<span class="disk-bar"><span class="' + cls + '" style="width:' + w + '%"></span></span>' +
            '<span class="disk-meta">' + d.pct.toFixed(1) + '% · ' + esc(d.used) + ' / ' + esc(d.size) + '</span></li>';
        }).join("") +
        '</ul></div>';
    }

    if (watch.length) {
      var sortedWatch = watch.slice().sort(function (a, b) { return (a.up === b.up) ? 0 : (a.up ? 1 : -1); });
      html += '<div class="drawer-block"><div class="drawer-title">核心守护进程</div><div class="watch-list">' +
        sortedWatch.map(function (w) {
          return '<span class="watch-pill' + (w.up ? '' : ' down') + '"><span class="wdot"></span>' + esc(w.label) + (w.up ? '' : ' · 离线') + '</span>';
        }).join("") +
        '</div></div>';
    }

    drawer.innerHTML = html;
    return downCount > 0;
  }

  function mountSkeletonCard() {
    var el = document.createElement("div");
    el.className = "card is-skeleton";
    el.setAttribute("aria-hidden", "true");
    var cells = "";
    for (var i = 0; i < 4; i++) {
      cells += '<div class="metric"><div class="v"><span class="skel skel-v"></span></div>' +
        '<div class="l"><span class="skel skel-l"></span></div></div>';
    }
    el.innerHTML =
      '<div class="card-main">' +
      '<div class="content">' +
      '<div class="card-head"><h3><span class="skel skel-title"></span></h3></div>' +
      '<div class="sub-row"><div class="sub"><span class="skel skel-sub"></span></div></div>' +
      '<div class="metrics">' + cells + '</div>' +
      '</div>' +
      '</div>';
    return { el: el, live: [], drawn: [], sig: "skel" };
  }

  function showSkeletons() {
    var box = document.getElementById("hosts");
    var existing = box.querySelectorAll(".card.is-skeleton");
    if (existing.length) {
      cards = [].map.call(existing, function (el) {
        return { el: el, live: [], drawn: [], sig: "skel" };
      });
      updateStatus();
      return;
    }
    var count = parseInt(document.body.getAttribute("data-hosts"), 10) || 3;
    var svcCount = parseInt(document.body.getAttribute("data-services"), 10) || 4;
    box.innerHTML = "";
    cards = [];
    for (var i = 0; i < count; i++) {
      var c = mountSkeletonCard();
      box.appendChild(c.el);
      cards.push(c);
    }
    var peerRows = "";
    for (var p = 0; p < 4; p++) {
      peerRows += '<li aria-hidden="true"><span class="who"><span class="skel skel-name"></span></span>' +
        '<span class="meta"><span class="skel skel-meta"></span></span></li>';
    }
    document.getElementById("net-peers").innerHTML = peerRows;

    var agRows = "";
    for (var a = 0; a < 5; a++) {
      agRows += '<li aria-hidden="true"><span class="skel skel-ag-name"></span>' +
        '<span class="skel skel-ag-val"></span></li>';
    }
    document.getElementById("ag-domains").innerHTML = agRows;
    document.getElementById("ag-clients").innerHTML = agRows;

    var rows = "";
    for (var j = 0; j < svcCount; j++) {
      rows += '<div class="service" aria-hidden="true"><span class="svc-main"><span class="skel skel-dot"></span>' +
        '<span class="skel skel-name"></span></span><div class="svc-right"><span class="skel skel-meta"></span></div></div>';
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
      var text = metrics[i] ? metrics[i].value : "—";
      v.textContent = text;
      v.title = text;
      var num = /^(\d+(?:\.\d+)?)%$/.exec(text);
      var pct = num ? parseFloat(num[1]) : NaN;
      v.classList.toggle("danger", !isNaN(pct) && pct >= 90);
      v.classList.toggle("warn", !isNaN(pct) && pct >= 75 && pct < 90);
    });
  }

  function renderHosts(d) {
    lastHostsData = d;
    var list = d.hosts || [];
    document.body.setAttribute("data-hosts", String(list.length || 3));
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
    var anyAlert = false;
    list.forEach(function (h, i) {
      var card = cards[i];
      card.el.querySelector(".sub-text").textContent = h.sub || "";
      card.el.querySelector(".stale").hidden = !h.stale;
      card.stale = !!h.stale;
      if (h.stale) anyStale = true;
      card.id = h.id || card.id;
      if (h.spark_label) card.sparkLabel = h.spark_label;
      if (h.spark_suffix != null) card.sparkSuffix = h.spark_suffix;
      updateHostGo(card, h);
      renderMetrics(card, h.metrics || []);
      if (renderDrawer(card, h.details || null)) anyAlert = true;
      if (Array.isArray(h.live_series) && h.live_series.length) {
        card.live = h.live_series.slice(-N);
        draw(card);
      } else if (typeof h.spark === "number") {
        var nowSec = Math.floor(Date.now() / 1000);
        if (!card.live.length) {
          card.live.push([nowSec, h.spark]);
        } else {
          card.live.push([nowSec, h.spark]);
          if (card.live.length > N) card.live.shift();
        }
        draw(card);
      }
    });
    state.hostsStale = anyStale;
    state.hostsAlert = anyAlert;
    state.ready = true;
    updateStatus();
  }

  function agPath(series, max) {
    var pts = series.map(function (v, i) { return [(i / Math.max(series.length - 1, 1)) * 100, 38 - (v / max) * 34]; });
    return monotonePath(pts);
  }

  function listHtml(rows, nameMap) {
    var list = rows || [];
    var max = 0;
    list.forEach(function (r) { if (r[1] > max) max = r[1]; });
    return list.map(function (r) {
      var raw = String(r[0] == null ? "" : r[0]);
      var pct = max > 0 ? Math.max(4, Math.round((r[1] / max) * 100)) : 0;
      if (nameMap) {
        var resolved = nameMap[raw];
        var tail = "";
        if (resolved && /^\d+\.\d+\.\d+\.(\d+)$/.test(raw)) {
          tail = '<span class="ip-tail">· .' + raw.split(".")[3] + '</span>';
        }
        var display = resolved ? (esc(resolved) + tail) : esc(raw);
        var tip = resolved ? (resolved + " · " + raw + " (点击复制 IP)") : (raw + " (点击复制)");
        return '<li><span class="ag-bar" style="width:' + pct + '%" aria-hidden="true"></span>' +
          '<span class="n copyable" data-copy="' + esc(raw) + '" title="' + esc(tip) + '">' + display + '</span>' +
          '<span class="c">' + fmt(r[1]) + '</span></li>';
      }
      return '<li><span class="ag-bar" style="width:' + pct + '%" aria-hidden="true"></span>' +
        '<span class="n" title="' + esc(raw) + '">' + esc(raw) + '</span>' +
        '<span class="c">' + fmt(r[1]) + '</span></li>';
    }).join("");
  }

  function latClass(ms) {
    if (typeof ms !== "number" || isNaN(ms)) return "lat-mid";
    if (ms < 60) return "lat-good";
    if (ms <= 180) return "lat-mid";
    return "lat-high";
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
    var subEl = document.getElementById("net-sub");
    subEl.textContent = "虚拟专网 " + (d.network || "—") + (ip ? " · 本机 " + ip : "");
    subEl.dataset.copy = ip || "";
    subEl.classList.toggle("copyable", !!ip);
    subEl.title = ip ? "点击复制本机 IP " + ip : "";
    upd.textContent = stamp(d.updated);
    upd.classList.toggle("stale", !!d.stale);
    upd.title = d.stale ? "数据过期 " + (d.age_s || 0) + " 秒" : "";

    var peers = (d.peers || []).slice().sort(function (a, b) {
      if (!!a.relay !== !!b.relay) return a.relay ? -1 : 1;
      var aOn = a.online !== false, bOn = b.online !== false;
      if (aOn !== bOn) return aOn ? 1 : -1;
      var la = typeof a.lat_ms === "number" ? a.lat_ms : 1e9;
      var lb = typeof b.lat_ms === "number" ? b.lat_ms : 1e9;
      return la - lb;
    });

    var peersHtml = peers.map(function (p) {
      var copyVal = p.ipv4 || p.name;
      var who = '<span class="who copyable" data-copy="' + esc(copyVal) + '" title="点击复制 ' + esc(copyVal) + '">' +
        '<span class="name">' + esc(p.name) + '</span>' +
        (p.relay ? '<span class="tag">Relay</span>' : '') +
        '</span>';
      var latTxt = typeof p.lat_ms === "number" ? (p.lat_ms + "ms") : (p.label || "—");
      var costTxt = p.cost && p.cost !== "-" ? '<span class="cost-tag">' + esc(p.cost) + '</span>' : "";
      var meta = typeof p.lat_ms === "number"
        ? '<span class="meta"><span class="' + latClass(p.lat_ms) + '">' + esc(latTxt) + '</span>' + costTxt + '</span>'
        : '<span class="meta">' + esc(p.label) + '</span>';
      return '<li' + (p.relay ? ' class="relay"' : '') + '>' + who + meta + '</li>';
    }).join("");
    setHtmlIfChanged(document.getElementById("net-peers"), "net-peers", peersHtml);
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
      agTrendPts = [];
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
      agTrendPts = trend.map(function (p, i) {
        return {
          t: p.t || "",
          q: p.q || 0,
          b: p.b || 0,
          x: (i / (trend.length - 1)) * 100,
          yq: 38 - ((p.q || 0) / max) * 34,
          yb: 38 - ((p.b || 0) / max) * 34
        };
      });
    } else {
      agTrendPts = [];
    }
    setHtmlIfChanged(document.getElementById("ag-domains"), "ag-domains", listHtml(d.top_domains));
    setHtmlIfChanged(document.getElementById("ag-clients"), "ag-clients", listHtml(d.top_clients, d.client_names || {}));
    upd.textContent = stamp(d.updated);
    upd.classList.toggle("stale", !!d.stale);
    upd.title = d.stale ? "数据过期 " + (d.age_s || 0) + " 秒" : "";
    updateStatus();
  }

  function detectHostHint(profiles) {
    var host = window.location.hostname || "";
    for (var i = 0; i < profiles.length; i++) {
      var pats = profiles[i].host_patterns || [];
      for (var j = 0; j < pats.length; j++) {
        try {
          if (new RegExp(pats[j], "i").test(host)) return profiles[i].id;
        } catch (e) {}
      }
    }
    return "";
  }

  function profileMeta(netId) {
    return netState.byId[netId] || null;
  }

  function epShort(ep) {
    var p = profileMeta(ep.net);
    return (p && p.short) || ep.label || ep.net;
  }

  function epPriority(netId) {
    var p = profileMeta(netId);
    return p && typeof p.priority === "number" ? p.priority : 50;
  }

  function routeBadge(ep, fallback) {
    var shortName = epShort(ep);
    var st = netState.states[ep.net];
    if (fallback) return "回退 · " + shortName;
    if (st && st.status === "ok" && typeof st.rttMs === "number" && ep.net !== "public") {
      return shortName + " · " + st.rttMs + "ms";
    }
    return shortName;
  }

  function pickFallbackEndpoint(endpoints) {
    var httpsCtx = isHttps();
    var copy = endpoints.slice().sort(function (a, b) {
      if (httpsCtx) {
        if (a.net === "public" && b.net !== "public") return -1;
        if (b.net === "public" && a.net !== "public") return 1;
        var vpnScore = { tailscale: 1, easytier: 2 };
        var sa = vpnScore[a.net] || 10 + epPriority(a.net);
        var sb = vpnScore[b.net] || 10 + epPriority(b.net);
        if (sa !== sb) return sa - sb;
      }
      if (a.net === netState.hostHintNet && b.net !== netState.hostHintNet) return -1;
      if (b.net === netState.hostHintNet && a.net !== netState.hostHintNet) return 1;
      return epPriority(a.net) - epPriority(b.net);
    });
    return copy[0];
  }

  function resolveEndpoint(endpoints) {
    if (!endpoints || !endpoints.length) return null;
    if (endpoints.length === 1) {
      var only = endpoints[0];
      var onlyMulti = netState.profiles.length > 0 && only.net !== "default";
      return { ep: only, badge: onlyMulti ? routeBadge(only, false) : "", fallback: false, showRoute: onlyMulti };
    }
    if (!netState.profiles.length) {
      return { ep: endpoints[0], badge: "", fallback: false, showRoute: false };
    }

    var mode = netState.mode || "auto";
    var i;
    if (mode !== "auto") {
      for (i = 0; i < endpoints.length; i++) {
        if (endpoints[i].net === mode) {
          return { ep: endpoints[i], badge: routeBadge(endpoints[i], false), fallback: false, showRoute: true };
        }
      }
      var okFallback = [];
      for (i = 0; i < endpoints.length; i++) {
        var fst = netState.states[endpoints[i].net];
        if (fst && fst.status === "ok") {
          okFallback.push({ ep: endpoints[i], key: epPriority(endpoints[i].net) * 1000 + (fst.rttMs || 0) });
        }
      }
      if (okFallback.length) {
        okFallback.sort(function (a, b) { return a.key - b.key; });
        return { ep: okFallback[0].ep, badge: routeBadge(okFallback[0].ep, true), fallback: true, showRoute: true };
      }
      var fb = pickFallbackEndpoint(endpoints);
      return { ep: fb, badge: routeBadge(fb, true), fallback: true, showRoute: true };
    }

    var reachable = [];
    for (i = 0; i < endpoints.length; i++) {
      var ep = endpoints[i];
      var st = netState.states[ep.net];
      if (st && st.status === "ok") {
        var hintBias = ep.net === netState.hostHintNet ? -0.1 : 0;
        reachable.push({ ep: ep, key: epPriority(ep.net) * 1000 + (st.rttMs || 0) + hintBias });
      }
    }
    if (reachable.length) {
      reachable.sort(function (a, b) { return a.key - b.key; });
      return { ep: reachable[0].ep, badge: routeBadge(reachable[0].ep, false), fallback: false, showRoute: true };
    }

    var guess = pickFallbackEndpoint(endpoints);
    var warnMixed = netState.probed && isHttps() && guess.net !== "public";
    return { ep: guess, badge: routeBadge(guess, warnMixed), fallback: warnMixed, showRoute: true };
  }

  function updateHostGo(card, h) {
    var link = card.el.querySelector(".host-go");
    if (!link) return;
    var res = resolveEndpoint(h.endpoints || []);
    if (!res) {
      link.hidden = true;
      return;
    }
    link.hidden = false;
    link.href = res.ep.href;
    link.textContent = (res.showRoute && res.badge ? "管理 · " + epShort(res.ep) : "管理") + " ↗";
    link.title = res.ep.label + " · " + res.ep.href;
  }

  function renderNetControls() {
    var seg = document.getElementById("net-mode-seg");
    var probeBtn = document.getElementById("net-probe-btn");
    var note = document.getElementById("net-route-note");
    if (!netState.profiles.length) {
      seg.hidden = true;
      probeBtn.hidden = true;
      note.hidden = true;
      return;
    }
    var sig = netState.profiles.map(function (p) { return p.id + ":" + p.short; }).join("|");
    if (sig !== netState.sig) {
      var btns = ['<button type="button" data-net="auto">自动</button>'];
      netState.profiles.forEach(function (p) {
        btns.push('<button type="button" data-net="' + esc(p.id) + '" title="' + esc(p.label) + '">' + esc(p.short) + '</button>');
      });
      seg.innerHTML = btns.join("");
      netState.sig = sig;
      [].forEach.call(seg.querySelectorAll("button"), function (btn) {
        btn.addEventListener("click", function () {
          var next = btn.dataset.net;
          netState.mode = next;
          saveNetMode(next);
          renderNetControls();
          reapplyRoutes();
          if (next === "auto" && (!netState.probed || Date.now() - netState.lastProbeAt > REPROBE_STALE_MS)) {
            runNetProbe(false);
          }
        });
      });
    }
    if (netState.mode !== "auto" && !netState.byId[netState.mode]) {
      netState.mode = "auto";
      saveNetMode("auto");
    }
    [].forEach.call(seg.querySelectorAll("button"), function (btn) {
      btn.classList.toggle("active", btn.dataset.net === netState.mode);
    });
    seg.hidden = false;
    probeBtn.hidden = false;
    updateNetNote();
  }

  function updateNetNote() {
    var note = document.getElementById("net-route-note");
    if (!netState.profiles.length) {
      note.hidden = true;
      return;
    }
    note.hidden = false;
    if (netState.mode !== "auto") {
      var p = profileMeta(netState.mode);
      note.textContent = "已锁定 · " + (p ? p.label : netState.mode);
      return;
    }
    if (netState.probing) {
      note.textContent = "正在探测本机可用网络…";
      return;
    }
    var okParts = [];
    var hasMixed = false;
    netState.profiles.forEach(function (p) {
      var st = netState.states[p.id];
      if (!st) return;
      if (st.status === "ok" && p.id !== "public") {
        okParts.push(p.label + " " + st.rttMs + "ms");
      } else if (st.status === "blocked-mixed") {
        hasMixed = true;
      }
    });
    if (hasMixed && !okParts.length) {
      note.textContent = "HTTPS 入口受限未探测内网 · 可点上方切换或卡片徽章直跳";
      return;
    }
    if (okParts.length) {
      note.textContent = "已优选 · " + okParts.join(" · ");
      return;
    }
    var pubSt = netState.states["public"];
    if (pubSt && pubSt.status === "ok") {
      note.textContent = "当前仅公网可达 · 无内网直连";
      return;
    }
    note.textContent = netState.probed ? "暂未探测到可达平面 · 使用默认路线" : "按访问入口推断路线";
  }

  function probeOne(url) {
    if (!url) return Promise.resolve({ reachable: false, rttMs: null, status: "down" });
    if (isHttps() && /^http:\/\//i.test(url)) {
      return Promise.resolve({ reachable: false, rttMs: null, status: "blocked-mixed" });
    }
    var t0 = (window.performance && performance.now) ? performance.now() : Date.now();
    var ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = null;
    if (ctrl) {
      timer = setTimeout(function () { ctrl.abort(); }, PROBE_TIMEOUT_MS);
    }
    var opts = { mode: "no-cors", cache: "no-store" };
    if (ctrl) opts.signal = ctrl.signal;
    return fetch(url, opts).then(function () {
      if (timer) clearTimeout(timer);
      var now = (window.performance && performance.now) ? performance.now() : Date.now();
      return { reachable: true, rttMs: Math.max(1, Math.round(now - t0)), status: "ok" };
    }).catch(function () {
      if (timer) clearTimeout(timer);
      return { reachable: false, rttMs: null, status: "down" };
    });
  }

  function runNetProbe(force) {
    if (!netState.profiles.length || netState.probing) return;
    if (!force && netState.probed && (Date.now() - netState.lastProbeAt < 5000)) return;
    var btn = document.getElementById("net-probe-btn");
    netState.probing = true;
    btn.classList.add("spinning");
    updateNetNote();

    Promise.all(netState.profiles.map(function (p) {
      return probeOne(p.probe_url).then(function (res) {
        return { id: p.id, res: res };
      });
    })).then(function (results) {
      results.forEach(function (r) { netState.states[r.id] = r.res; });
      netState.probing = false;
      netState.probed = true;
      netState.lastProbeAt = Date.now();
      btn.classList.remove("spinning");
      updateNetNote();
      reapplyRoutes();
    });
  }

  function reapplyRoutes() {
    if (lastHostsData) {
      (lastHostsData.hosts || []).forEach(function (h, i) {
        if (cards[i]) updateHostGo(cards[i], h);
      });
    }
    if (lastServicesData) renderServices(lastServicesData);
  }

  function syncProfiles(profiles) {
    if (!Array.isArray(profiles)) return;
    var sig = profiles.map(function (p) { return p.id + ":" + p.probe_url + ":" + p.priority; }).join("|");
    var oldSig = netState.profiles.map(function (p) { return p.id + ":" + p.probe_url + ":" + p.priority; }).join("|");
    netState.profiles = profiles;
    netState.byId = {};
    profiles.forEach(function (p) { netState.byId[p.id] = p; });
    netState.hostHintNet = detectHostHint(profiles);
    renderNetControls();
    if (profiles.length && sig !== oldSig) {
      netState.probed = false;
      if (lastHostsData) {
        (lastHostsData.hosts || []).forEach(function (h, i) {
          if (cards[i]) updateHostGo(cards[i], h);
        });
      }
      runNetProbe(true);
    }
  }

  function renderServices(d) {
    lastServicesData = d;
    syncProfiles(d.profiles || []);
    var list = d.services || [];
    if (!list.length) return;  // nothing sampled yet: leave the skeletons in place
    var svcHtml = list.map(function (s) {
      var eps = (s.endpoints && s.endpoints.length)
        ? s.endpoints
        : (s.href ? [{ net: "default", label: "直达", href: s.href }] : []);
      var res = resolveEndpoint(eps);
      var mainHref = res ? res.ep.href : (s.href || "");
      var isPaused = !s.up && !!s.optional;
      var dotCls = s.up ? "" : (isPaused ? " paused" : " down");
      var dotHtml = '<span class="svc-dot' + dotCls + '" aria-hidden="true"></span>';
      var label = dotHtml + '<span class="name">' + esc(s.name) + '</span><span class="desc">' + esc(s.desc) + '</span>';
      var inner = mainHref
        ? '<a class="svc-main" href="' + esc(mainHref) + '" target="_blank" rel="noopener noreferrer">' + label + '</a>'
        : '<span class="svc-main">' + label + '</span>';

      var alts = eps.filter(function (ep) { return !res || ep.href !== res.ep.href; });
      var pillsHtml = alts.length
        ? '<span class="svc-pills">' + alts.map(function (ep) {
          return '<a class="svc-pill" href="' + esc(ep.href) + '" target="_blank" rel="noopener noreferrer" title="' + esc(ep.label + ' · ' + ep.href) + '">' + esc(epShort(ep)) + '</a>';
        }).join("") + '</span>'
        : "";
      var routeHtml = (res && res.showRoute && res.badge)
        ? '<span class="svc-route' + (res.fallback ? ' fallback' : '') + '">' + esc(res.badge) + '</span>'
        : "";
      var metaText = isPaused ? "已停用" : s.meta;
      var metaHtml = '<span class="meta' + (s.up || isPaused ? '' : ' stale') + '">' + esc(metaText) + '</span>';
      return '<div class="service">' + inner + '<div class="svc-right">' + pillsHtml + routeHtml + metaHtml + '</div></div>';
    }).join("");
    setHtmlIfChanged(document.getElementById("services"), "services", svcHtml);
    state.serviceDown = list.some(function (s) { return !s.up && !s.optional; });
    updateStatus();
  }

  // A failed fetch keeps the last render on screen; deduplicate in-flight polls so slow
  // tunnel responses never stack or overwrite newer data out of order.
  function poll(url, render, force) {
    if (!force && inFlight[url]) return inFlight[url];
    var p = fetch(url, { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).then(render).catch(function () {}).then(function () {
      if (inFlight[url] === p) delete inFlight[url];
    });
    inFlight[url] = p;
    return p;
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
    poll(url, render, true).then(function () { btn.classList.remove("spinning"); });
  }

  function bindAgHover() {
    var chart = document.getElementById("ag-chart");
    if (!chart) return;
    var cursor = document.getElementById("ag-cursor");
    var dotQ = document.getElementById("ag-dot-q");
    var dotB = document.getElementById("ag-dot-b");
    var tip = document.getElementById("ag-tip");
    chart.addEventListener("mousemove", function (e) {
      if (!agTrendPts.length) return;
      var rect = chart.getBoundingClientRect();
      var rel = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(rect.width, 1)));
      var idx = Math.round(rel * (agTrendPts.length - 1));
      var pt = agTrendPts[idx];
      var pxX = (pt.x / 100) * rect.width;
      cursor.style.left = pxX + "px";
      dotQ.style.left = pxX + "px";
      dotQ.style.top = ((pt.yq / 40) * rect.height) + "px";
      dotB.style.left = pxX + "px";
      dotB.style.top = ((pt.yb / 40) * rect.height) + "px";
      var rate = pt.q > 0 ? ((pt.b * 100 / pt.q).toFixed(1) + "%") : "0%";
      tip.textContent = pt.t + " · 查询 " + fmt(pt.q) + " · 拦截 " + fmt(pt.b) + " (" + rate + ")";
      var tipW = tip.offsetWidth || 160;
      tip.style.left = Math.max(6, Math.min(rect.width - tipW - 6, pxX - tipW / 2)) + "px";
      chart.classList.add("hovering");
    });
    chart.addEventListener("mouseleave", function () {
      chart.classList.remove("hovering");
    });
  }

  document.getElementById("net-sub").addEventListener("click", function () {
    if (this.dataset.copy) copyText(this.dataset.copy, "本机 IP " + this.dataset.copy);
  });
  document.getElementById("net-peers").addEventListener("click", function (e) {
    var who = e.target.closest(".who.copyable");
    if (who && who.dataset.copy) copyText(who.dataset.copy);
  });
  document.getElementById("ag-clients").addEventListener("click", function (e) {
    var node = e.target.closest(".n.copyable");
    if (node && node.dataset.copy) copyText(node.dataset.copy);
  });

  function pollAllNow() {
    document.getElementById("clock").textContent = clockText();
    poll("/api/hosts", renderHosts);
    if (hostRange !== "live") fetchHostHistory();
    poll("/api/easytier", renderNet);
    poll("/api/adguard", renderAg);
    poll("/api/services", renderServices);
  }

  function stopPolling() {
    pollTimers.forEach(clearInterval);
    pollTimers = [];
  }

  function startPolling() {
    stopPolling();
    pollTimers.push(setInterval(function () { poll("/api/hosts", renderHosts); }, 2000));
    pollTimers.push(setInterval(function () { if (hostRange !== "live") fetchHostHistory(); }, 30000));
    pollTimers.push(setInterval(function () { document.getElementById("clock").textContent = clockText(); }, 1000));
    pollTimers.push(setInterval(function () { poll("/api/easytier", renderNet); }, 10000));
    pollTimers.push(setInterval(function () { poll("/api/adguard", renderAg); }, 10000));
    pollTimers.push(setInterval(function () { poll("/api/services", renderServices); }, 10000));
  }

  document.getElementById("net-refresh").addEventListener("click", function () {
    spin(this, "/api/easytier", renderNet);
  });
  document.getElementById("ag-refresh").addEventListener("click", function () {
    spin(this, "/api/adguard", renderAg);
  });
  document.getElementById("net-probe-btn").addEventListener("click", function () {
    runNetProbe(true);
  });
  window.addEventListener("online", function () {
    if (netState.mode === "auto") runNetProbe(true);
  });
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) {
      stopPolling();
      return;
    }
    pollAllNow();
    startPolling();
    if (netState.mode === "auto" && (Date.now() - netState.lastProbeAt > REPROBE_STALE_MS)) {
      runNetProbe(false);
    }
  });
  document.getElementById("ag-switch").addEventListener("click", function () {
    showToast("只读展示：控制开关需要先给页面加访问保护");
  });

  bindAgHover();
  applyMode(savedMode());
  applyHostRange(hostRange, false);
  document.getElementById("clock").textContent = clockText();
  showSkeletons();

  pollAllNow();
  if (!document.hidden) startPolling();
})();
