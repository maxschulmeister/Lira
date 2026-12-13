const { app, BrowserWindow, net, protocol } = require("electron");
const { existsSync, readFileSync } = require("node:fs");
const { extname, join, resolve } = require("node:path");

const [, , webDir, userDataDir, apiBase, route, totalArg, spawnEpochArg] = process.argv;
const total = Number(totalArg);
const spawnEpoch = Number(spawnEpochArg);
const elapsed = () => +(Date.now() - spawnEpoch).toFixed(1);

const scheme = "localboard-startup";
app.commandLine.appendSwitch("js-flags", "--max-semi-space-size=8");
app.commandLine.appendSwitch("use-mock-keychain");
app.setPath("userData", userDataDir);
protocol.registerSchemesAsPrivileged([
  {
    scheme,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      codeCache: true,
    },
  },
]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};
const HASHED = /(?:^|[-.])(?:[a-z0-9]{8,})\.[a-z0-9]+$/i;

async function run() {
  const electronReadyMs = elapsed();
  const root = resolve(webDir);

  protocol.handle(scheme, (request) => {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path.startsWith("/api/")) {
      return net.fetch(`${apiBase}${path}${url.search}`, {
        method: request.method,
        headers: request.headers,
        cache: "no-store",
      }).catch(() => new Response(null, { status: 503 }));
    }
    const ext = extname(path).toLowerCase();
    const isAsset = ext !== "" && ext in MIME && !path.endsWith(".html");
    const candidate = isAsset ? resolve(root, path.slice(1)) : join(root, "index.html");
    if (!existsSync(candidate)) return new Response(null, { status: 404 });
    const body = readFileSync(candidate);
    const cacheControl = isAsset && HASHED.test(candidate) ? "public, max-age=31536000, immutable" : "no-store";
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": isAsset ? MIME[ext] : MIME[".html"], "Cache-Control": cacheControl },
    });
  });

  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: true,
    backgroundColor: "#09090a",
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });

  const windowShowMs = elapsed();
  win.focus();

  const c = win.webContents;
  const errors = [];
  c.on("console-message", (event) => {
    if (event.level === "error") errors.push(event.message.slice(0, 300));
  });

  const domReady = new Promise((resolve) => c.once("dom-ready", resolve));
  void win.loadURL(`${scheme}://app${route}`).catch(() => {});
  await domReady;
  const firstInfo = await c.executeJavaScript(`new Promise((resolve, reject) => {
    const started = performance.now();
    function check() {
      const card = document.querySelector('[data-key]');
      const loading = document.getElementById('loading');
      if (card && card.offsetParent && !loading) {
        const rect = card.getBoundingClientRect();
        const appData = window.queryClient?.getQueryData(['application']);
        const nav = performance.getEntriesByType('navigation')[0];
        const res = performance.getEntriesByType('resource');
        const bootEntry = res.find(r => r.name.includes('/api/boot'));
        const issuesEntry = res.find(r => r.name.includes('/api/issues'));
        const jsEntry = res.find(r => r.name.endsWith('.js'));
        const cssEntry = res.find(r => r.name.endsWith('.css'));
        const t0 = performance.timeOrigin - ${spawnEpoch};
        requestAnimationFrame(() => resolve({
          key: card.dataset.key,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + Math.min(36, rect.height / 3)),
          initialCount: appData?.issues?.size ?? 0,
          bootResMs: bootEntry ? Math.round(bootEntry.duration) : 0,
          issuesResMs: issuesEntry ? Math.round(issuesEntry.responseStart - issuesEntry.startTime) : 0,
          timeline: {
            navOrigin: Math.round(t0),
            respEnd: nav ? Math.round(t0 + nav.responseEnd) : 0,
            cssEnd: cssEntry ? Math.round(t0 + cssEntry.responseEnd) : 0,
            jsEnd: jsEntry ? Math.round(t0 + jsEntry.responseEnd) : 0,
            domInteractive: nav ? Math.round(t0 + nav.domInteractive) : 0,
            bootEnd: bootEntry ? Math.round(t0 + bootEntry.responseEnd) : 0,
            issuesStart: issuesEntry ? Math.round(t0 + issuesEntry.startTime) : 0,
            issuesHead: issuesEntry ? Math.round(t0 + issuesEntry.responseStart) : 0,
            nowAtPaint: Math.round(t0 + performance.now()),
          },
        }));
        return;
      }
      if (performance.now() - started > 20000) return reject(new Error('Timed out waiting for first ticket'));
      requestAnimationFrame(check);
    }
    check();
  })`);
  const firstTicketMs = elapsed();

  // Prove the app is truly clickable & usable right now: click the first rendered ticket card and verify it opens/selects.
  const clickStart = Date.now();
  c.sendInputEvent({ type: "mouseMove", x: firstInfo.x, y: firstInfo.y });
  c.sendInputEvent({ type: "mouseDown", x: firstInfo.x, y: firstInfo.y, button: "left", clickCount: 1 });
  c.sendInputEvent({ type: "mouseUp", x: firstInfo.x, y: firstInfo.y, button: "left", clickCount: 1 });
  await c.executeJavaScript(`new Promise((resolve, reject) => {
    const started = performance.now();
    function check() {
      if (document.querySelector('[data-selected="true"]') || document.querySelector('.issue-detail')) {
        requestAnimationFrame(() => resolve(true));
        return;
      }
      if (performance.now() - started > 3000) {
        const firstCard = document.querySelector('[data-key]');
        const chain = [];
        for (let el = firstCard; el && el !== document.documentElement; el = el.parentElement) {
          const cs = getComputedStyle(el);
          chain.push(el.tagName + (el.id ? '#' + el.id : '') + (el.hasAttribute('inert') ? '[inert]' : '') + '(pe=' + cs.pointerEvents + ',h=' + Math.round(el.getBoundingClientRect().height) + ')');
        }
        const appData = window.queryClient?.getQueryData(['application']);
        return reject(new Error('Click timeout (firstTicket=${firstTicketMs}ms, issues=' + appData?.issues?.size + ', panel=' + appData?.panel + ', sel=' + appData?.selected + ') chain=' + chain.join(' > ')));
      }
      requestAnimationFrame(check);
    }
    check();
  })`);
  const interactiveMs = elapsed();
  const clickDeltaMs = +(Date.now() - clickStart).toFixed(1);

  // Also measure when background hydration finishes all 50,000 issues.
  await c.executeJavaScript(`new Promise((resolve, reject) => {
    const started = performance.now();
    function check() {
      const appData = window.queryClient?.getQueryData(['application']);
      if (appData && appData.issues.size >= ${total}) return resolve(true);
      if (performance.now() - started > 30000) return reject(new Error('Timed out waiting for full hydration: ' + (appData?.issues?.size ?? 0)));
      setTimeout(check, 25);
    }
    check();
  })`);
  const hydratedMs = elapsed();

  if (errors.length) throw new Error(`Renderer console errors:\n${errors.join("\n")}`);

  console.log(
    JSON.stringify({
      electronReadyMs,
      windowShowMs,
      firstTicketMs,
      interactiveMs,
      clickDeltaMs,
      initialCount: firstInfo.initialCount,
      bootResMs: firstInfo.bootResMs,
      issuesResMs: firstInfo.issuesResMs,
      timeline: firstInfo.timeline,
      hydratedMs,
    }),
  );
}

app.whenReady().then(run).then(
  () => app.quit(),
  (err) => {
    console.error(err);
    app.exit(1);
  },
);
