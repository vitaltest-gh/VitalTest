import http from "node:http";
import { pathToFileURL } from "node:url";

const WEIGHT_CONFIG = {
  light: { width: 64, height: 64, busyLoopMs: 0, label: "light (~12 KB BMP, 0 ms busy loop)" },
  medium: { width: 300, height: 300, busyLoopMs: 120, label: "medium (~264 KB BMP, 120 ms busy loop)" },
  heavy: { width: 600, height: 584, busyLoopMs: 300, label: "heavy (~1.0 MB BMP, 300 ms busy loop)" },
};

// Deterministic incompressible ~3 MB download probe asset so TCP slow start has
// more runway before throughput is calculated (short transfers still read low).
const PROBE_ASSET_BYTES = 3 * 1024 * 1024;
const PROBE_ASSET_SEED = 404;

// Fixed iteration count for ?cpu=work (no wall-clock deadline), sized to ~100-150 ms
// unthrottled on this Linux VM so CDP CPU throttling scales its duration.
const CPU_WORK_ITERATIONS = 5_500_000;

// Fixed-work 5-task variant (?cpu=work5, no wall-clock deadline):
// 5 separate macrotasks, each sized to ~41 ms unthrottled on this Linux VM
// (so ~0 ms TBT unthrottled vs ~5 x (165 - 50) ms TBT at 4x CPU throttling).
const CPU_WORK5_TASKS = 5;
const CPU_WORK5_ITERATIONS_PER_TASK = 2_600_000;

// Step 1.4b sensitivity regressions (?regress=payload|task|click on top of ?weight=heavy&cpu=work5):
// - payload: +114 BMP rows on heavy (600 * 3 * 114 = +205,200 bytes = +200.4 KB incompressible)
//   directly on IMG#hero-img (the verified LCP element, size=76,800 vs H1 size=18,662).
// - task:    +1 extra fixed-work task (6 instead of 5, same 2,600,000 iterations each).
// - click:   fixed ~24.5 ms unthrottled loop in add-to-cart click handler (no deadline).
const REGRESS_PAYLOAD_EXTRA_ROWS = 114;
const REGRESS_CLICK_ITERATIONS = 1_550_000;

// Step 1.5b graded regressions (existing payload/task/click above stay unchanged):
// - payload-100k: +57 BMP rows (600 * 3 * 57 = +102,600 B = +100.2 KiB) on IMG#hero-img.
// - payload-50k:  +29 BMP rows (600 * 3 * 29 = +52,200 B  = +51.0 KiB) on IMG#hero-img.
// - task-half:    +1 extra fixed-work task at half size (1,300,000 iters; ~25.0 ms unthrottled on this VM).
// - click-10:     fixed ~10.1 ms unthrottled loop in add-to-cart (650,000 iters, calibrated in Chromium on VM).
// - click-5:      fixed ~5.3 ms unthrottled loop in add-to-cart (320,000 iters, calibrated in Chromium on VM).
const REGRESS_PAYLOAD_100K_EXTRA_ROWS = 57;
const REGRESS_PAYLOAD_50K_EXTRA_ROWS = 29;
const REGRESS_TASK_HALF_ITERATIONS = CPU_WORK5_ITERATIONS_PER_TASK / 2;
const REGRESS_CLICK_10_ITERATIONS = 650_000;
const REGRESS_CLICK_5_ITERATIONS = 320_000;

function getPayloadExtraRows(regressMode) {
  if (regressMode === "payload") return REGRESS_PAYLOAD_EXTRA_ROWS;
  if (regressMode === "payload-100k") return REGRESS_PAYLOAD_100K_EXTRA_ROWS;
  if (regressMode === "payload-50k") return REGRESS_PAYLOAD_50K_EXTRA_ROWS;
  return 0;
}

function getClickIterations(regressMode) {
  if (regressMode === "click") return REGRESS_CLICK_ITERATIONS;
  if (regressMode === "click-10") return REGRESS_CLICK_10_ITERATIONS;
  if (regressMode === "click-5") return REGRESS_CLICK_5_ITERATIONS;
  return 0;
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates an uncompressed 24-bit BMP filled with deterministic seeded PRNG bytes.
 * Because the bytes are pseudo-random and served without Content-Encoding,
 * transfer size faithfully reflects the configured weight.
 */
function buildDeterministicBmp(width, height, seed) {
  const rowSize = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowSize * height;
  const fileSize = 54 + pixelBytes;
  const buf = Buffer.allocUnsafe(fileSize);

  // BITMAPFILEHEADER (14 bytes)
  buf.write("BM", 0, "ascii");
  buf.writeUInt32LE(fileSize, 2);
  buf.writeUInt32LE(0, 6);
  buf.writeUInt32LE(54, 10);

  // BITMAPINFOHEADER (40 bytes)
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26); // planes
  buf.writeUInt16LE(24, 28); // bpp
  buf.writeUInt32LE(0, 30); // BI_RGB (uncompressed)
  buf.writeUInt32LE(pixelBytes, 34);
  buf.writeInt32LE(2835, 38);
  buf.writeInt32LE(2835, 42);
  buf.writeUInt32LE(0, 46);
  buf.writeUInt32LE(0, 50);

  const rand = mulberry32(seed);
  for (let i = 54; i < fileSize; i += 1) {
    buf[i] = Math.floor(rand() * 256);
  }
  return buf;
}

const bmpCache = new Map();
let probeAssetCache = null;

function getProbeAsset() {
  if (!probeAssetCache) {
    const buf = Buffer.allocUnsafe(PROBE_ASSET_BYTES);
    const rand = mulberry32(PROBE_ASSET_SEED);
    for (let i = 0; i < PROBE_ASSET_BYTES; i += 1) {
      buf[i] = Math.floor(rand() * 256);
    }
    probeAssetCache = buf;
  }
  return probeAssetCache;
}

function getHeroBmp(weight, regressMode = null) {
  const extraRows = weight === "heavy" ? getPayloadExtraRows(regressMode) : 0;
  const isPayloadRegress = extraRows > 0;
  const cacheKey = isPayloadRegress ? `${weight}:regress-${regressMode}` : weight;
  if (!bmpCache.has(cacheKey)) {
    const cfg = WEIGHT_CONFIG[weight];
    const seed =
      weight === "light"
        ? 101
        : weight === "medium"
          ? 202
          : regressMode === "payload"
            ? 505
            : regressMode === "payload-100k"
              ? 606
              : regressMode === "payload-50k"
                ? 707
                : 303;
    const height = cfg.height + extraRows;
    bmpCache.set(cacheKey, buildDeterministicBmp(cfg.width, height, seed));
  }
  return bmpCache.get(cacheKey);
}

function parseWeight(raw, fallback) {
  if (raw === "light" || raw === "medium" || raw === "heavy") {
    return raw;
  }
  return fallback;
}

function parseCpuMode(raw) {
  if (raw === "work" || raw === "work5") {
    return raw;
  }
  return null;
}

function parseRegressMode(raw) {
  if (
    raw === "payload" ||
    raw === "payload-100k" ||
    raw === "payload-50k" ||
    raw === "task" ||
    raw === "task-half" ||
    raw === "click" ||
    raw === "click-10" ||
    raw === "click-5"
  ) {
    return raw;
  }
  return null;
}

function renderHtml(weight, delayMs, cpuMode, regressMode = null) {
  const cfg = WEIGHT_CONFIG[weight];
  const extraTaskIters =
    cpuMode === "work5" && regressMode === "task"
      ? CPU_WORK5_ITERATIONS_PER_TASK
      : cpuMode === "work5" && regressMode === "task-half"
        ? REGRESS_TASK_HALF_ITERATIONS
        : 0;
  const totalWork5Tasks =
    cpuMode === "work5" ? CPU_WORK5_TASKS + (extraTaskIters > 0 ? 1 : 0) : 0;
  const baseLabel =
    cpuMode === "work"
      ? `${cfg.label} | cpu=work (${CPU_WORK_ITERATIONS} fixed iterations)`
      : cpuMode === "work5"
        ? `${cfg.label} | cpu=work5 (${totalWork5Tasks} tasks, base=${CPU_WORK5_ITERATIONS_PER_TASK}${extraTaskIters > 0 ? `, extra=${extraTaskIters}` : ""})`
        : cfg.label;
  const profileLabel = regressMode ? `${baseLabel} | regress=${regressMode}` : baseLabel;
  const heroSrc =
    getPayloadExtraRows(regressMode) > 0
      ? `/assets/hero.bmp?weight=${weight}&regress=${regressMode}`
      : `/assets/hero.bmp?weight=${weight}`;
  const clickWorkIterations = getClickIterations(regressMode);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>VitalTest Fixture (${weight}${cpuMode ? `, cpu=${cpuMode}` : ""}${regressMode ? `, regress=${regressMode}` : ""})</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 16px; color: #111; }
    .hero { display: block; width: 320px; height: 240px; object-fit: cover; border: 1px solid #ccc; margin: 12px 0; }
    .row { display: flex; gap: 8px; margin-bottom: 12px; align-items: center; }
    .card { border: 1px solid #ddd; padding: 8px 12px; margin-bottom: 8px; display: flex; justify-content: space-between; align-items: center; }
  </style>
</head>
<body>
  <h1>VitalTest Storefront Fixture</h1>
  <p>Profile: ${profileLabel} | Cart items: <strong id="cart-count">0</strong></p>

  <img
    id="hero-img"
    class="hero"
    src="${heroSrc}"
    alt="Fixture hero banner"
    width="320"
    height="240"
  />

  <div class="row">
    <input id="search" type="text" placeholder="Search products..." />
    <button id="search-btn" type="button">Search</button>
  </div>

  <div id="results" aria-live="polite"></div>

  <script>
    (function () {
      const busyLoopMs = ${cpuMode ? 0 : cfg.busyLoopMs};
      const cpuWorkIterations = ${cpuMode === "work" ? CPU_WORK_ITERATIONS : 0};
      const cpuWork5Tasks = ${totalWork5Tasks};
      const cpuWork5ItersPerTask = ${cpuMode === "work5" ? CPU_WORK5_ITERATIONS_PER_TASK : 0};
      const cpuWork5ExtraTaskIters = ${extraTaskIters};
      const clickWorkIterations = ${clickWorkIterations};
      const defaultDelayMs = ${delayMs};

      // Run deliberate main-thread work after FCP so TBT captures it cleanly.
      // Note: ?weight=medium/heavy uses a wall-clock deadline loop (kept as-is).
      function runBusyLoop() {
        if (busyLoopMs <= 0) return;
        const end = performance.now() + busyLoopMs;
        let acc = 0;
        while (performance.now() < end) {
          acc = (acc + Math.sqrt(acc + 1)) % 100000;
        }
        window.__vitaltestBusyAcc = acc;
      }

      // Fixed amount of deterministic CPU work (no Date.now()/performance.now() deadline)
      // so CPU throttling measurably lengthens this task. Records wall-clock duration
      // around the loop on window.__vitaltestWorkDurationMs (without affecting the work).
      function runFixedCpuWork() {
        if (cpuWorkIterations <= 0) return;
        const start = performance.now();
        let acc = 0;
        for (let i = 0; i < cpuWorkIterations; i += 1) {
          acc = (acc + Math.sqrt(acc + i + 1)) % 100000;
        }
        window.__vitaltestWorkDurationMs = performance.now() - start;
        window.__vitaltestWorkAcc = acc;
      }

      // Five separate fixed-work macrotasks (no wall-clock deadline), chained via
      // setTimeout(0) so Chromium records 5 distinct tasks when each exceeds 50 ms.
      function runFixedCpuWork5() {
        if (cpuWork5Tasks <= 0 || cpuWork5ItersPerTask <= 0) return;
        const durations = [];
        let acc = 0;
        let completed = 0;
        const runChunk = () => {
          const iters =
            cpuWork5ExtraTaskIters > 0 && completed === cpuWork5Tasks - 1
              ? cpuWork5ExtraTaskIters
              : cpuWork5ItersPerTask;
          const start = performance.now();
          for (let i = 0; i < iters; i += 1) {
            acc = (acc + Math.sqrt(acc + i + completed + 1)) % 100000;
          }
          durations.push(performance.now() - start);
          completed += 1;
          if (completed < cpuWork5Tasks) {
            setTimeout(runChunk, 0);
          } else {
            window.__vitaltestWork5DurationsMs = durations;
            window.__vitaltestWorkAcc = acc;
          }
        };
        runChunk();
      }

      if (cpuWork5Tasks > 0 || cpuWorkIterations > 0 || busyLoopMs > 0) {
        let scheduled = false;
        const task =
          cpuWork5Tasks > 0
            ? runFixedCpuWork5
            : cpuWorkIterations > 0
              ? runFixedCpuWork
              : runBusyLoop;
        const schedule = () => {
          if (scheduled) return;
          scheduled = true;
          // Wait one animation frame after FCP so the long task starts strictly after FCP.
          requestAnimationFrame(() => setTimeout(task, 0));
        };
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.name === "first-contentful-paint") {
              observer.disconnect();
              schedule();
            }
          }
        });
        observer.observe({ type: "paint", buffered: true });
      }

      let cartCount = 0;
      const cartEl = document.getElementById("cart-count");
      const resultsEl = document.getElementById("results");
      const searchInput = document.getElementById("search");
      const searchBtn = document.getElementById("search-btn");

      searchBtn.addEventListener("click", async () => {
        const q = encodeURIComponent(searchInput.value || "");
        const res = await fetch("/api/search?q=" + q + "&delay=" + defaultDelayMs);
        const data = await res.json();
        resultsEl.innerHTML = "";
        for (const item of data.items) {
          const card = document.createElement("div");
          card.className = "card";
          const title = document.createElement("span");
          title.textContent = item.title + " - Rs. " + item.price;
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "add-to-cart";
          btn.textContent = "Add to cart";
          btn.addEventListener("click", () => {
            if (clickWorkIterations > 0) {
              const start = performance.now();
              let acc = 0;
              for (let i = 0; i < clickWorkIterations; i += 1) {
                acc = (acc + Math.sqrt(acc + i + 1)) % 100000;
              }
              window.__vitaltestClickWorkDurationMs = performance.now() - start;
              window.__vitaltestClickWorkAcc = acc;
            }
            cartCount += 1;
            cartEl.textContent = String(cartCount);
          });
          card.appendChild(title);
          card.appendChild(btn);
          resultsEl.appendChild(card);
        }
      });
    })();
  </script>
</body>
</html>`;
}

export function createFixtureServer(options = {}) {
  const defaultDelayMs =
    options.delayMs ?? Number.parseInt(process.env.SEARCH_DELAY_MS ?? "150", 10);
  const defaultWeight = parseWeight(
    options.defaultWeight ?? process.env.FIXTURE_WEIGHT,
    "light"
  );

  return http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");

    if (reqUrl.pathname === "/") {
      const weight = parseWeight(reqUrl.searchParams.get("weight"), defaultWeight);
      const cpuMode = parseCpuMode(reqUrl.searchParams.get("cpu"));
      const regressMode = parseRegressMode(reqUrl.searchParams.get("regress"));
      const html = renderHtml(weight, defaultDelayMs, cpuMode, regressMode);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(html);
      return;
    }

    if (reqUrl.pathname === "/assets/probe.bin") {
      const buf = getProbeAsset();
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(buf.length),
        "Cache-Control": "no-store",
      });
      res.end(buf);
      return;
    }

    if (reqUrl.pathname === "/assets/hero.bmp") {
      const weight = parseWeight(reqUrl.searchParams.get("weight"), defaultWeight);
      const regressMode = parseRegressMode(reqUrl.searchParams.get("regress"));
      const buf = getHeroBmp(weight, regressMode);
      res.writeHead(200, {
        "Content-Type": "image/bmp",
        "Content-Length": String(buf.length),
        "Cache-Control": "no-store",
      });
      res.end(buf);
      return;
    }

    if (reqUrl.pathname === "/test/blob-worker") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`<!doctype html><html><body><h1>Blob Worker Test</h1><p id="status">init</p><script>
        const src = "self.postMessage('ready'); setInterval(() => {}, 60000);";
        const url = URL.createObjectURL(new Blob([src], { type: "application/javascript" }));
        const w = new Worker(url);
        w.onmessage = () => { document.getElementById("status").textContent = "ready"; window.__blobWorkerReady = true; };
      </script></body></html>`);
      return;
    }

    if (reqUrl.pathname === "/test/sse") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`<!doctype html><html><body><h1>SSE Test</h1><p id="status">init</p><script>
        const es = new EventSource("/api/sse");
        es.onmessage = (e) => { document.getElementById("status").textContent = e.data; window.__sseConnected = true; };
      </script></body></html>`);
      return;
    }

    if (reqUrl.pathname === "/api/sse") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write("data: connected\n\n");
      const keepAlive = setInterval(() => {
        res.write(": ping\n\n");
      }, 15_000);
      req.on("close", () => clearInterval(keepAlive));
      return;
    }

    if (reqUrl.pathname === "/test/delayed-fetch") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
      res.end(`<!doctype html><html><body><h1>Delayed Fetch Test</h1><p id="status">loading</p><script>
        fetch("/api/search?q=delayed&delay=2000")
          .then((r) => r.json())
          .then(() => { document.getElementById("status").textContent = "done"; window.__delayedDone = true; });
      </script></body></html>`);
      return;
    }

    if (reqUrl.pathname === "/api/search") {
      const query = (reqUrl.searchParams.get("q") ?? "").trim() || "item";
      const parsedDelay = Number.parseInt(
        reqUrl.searchParams.get("delay") ?? String(defaultDelayMs),
        10
      );
      const delayMs = Number.isFinite(parsedDelay) && parsedDelay >= 0 ? parsedDelay : defaultDelayMs;

      setTimeout(() => {
        const payload = JSON.stringify({
          query,
          items: [
            { id: `${query}-1`, title: `Budget ${query} Pro`, price: 799 },
            { id: `${query}-2`, title: `Classic ${query} Lite`, price: 499 },
            { id: `${query}-3`, title: `Everyday ${query} Max`, price: 1199 },
          ],
        });
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(payload);
      }, delayMs);
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  });
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(process.argv[1]).href;
}

if (isMainModule()) {
  const port = Number.parseInt(process.env.PORT ?? "4173", 10);
  const host = process.env.HOST ?? "127.0.0.1";
  const server = createFixtureServer();
  server.listen(port, host, () => {
    console.log(`VitalTest fixture server listening at http://${host}:${port}`);
  });
}
