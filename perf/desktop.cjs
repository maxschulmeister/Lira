const { app, BrowserWindow, net, protocol } = require("electron");
const { join, basename } = require("node:path");
const { pathToFileURL } = require("node:url");
const { setTimeout: wait } = require("node:timers/promises");
const [, , dir, size] = process.argv;
const total = Number(size);
const explore = process.argv.includes("--explore");
const stress = process.argv.includes("--stress");
const many = process.argv.includes("--many-boards");
const memory = process.argv.includes("--memory");
const pause = many ? 250 : stress ? 20 : 300;
const steps = stress ? 50 : 6;
const scheme = "localboard-bench";
app.commandLine.appendSwitch("js-flags", "--max-semi-space-size=8 --optimize-for-size");
app.setPath("userData", dir);
protocol.registerSchemesAsPrivileged([{ scheme, privileges: {
  standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true,
} }]);

const columns = ["Todo", "Doing", "Review", "Done"].map((name, i) => ({
  name, statuses: [{ id: String(i), name, category: ["new", "indeterminate", "indeterminate", "done"][i] }],
}));
const boards = Array.from({ length: many ? 12 : 2 }, (_, i) => ({ id: i + 1, name: "Board " + (i + 1), columns }));
const prefixFor = board => many ? "TEAM" + board + "-" : board === 1 ? "ONE-" : "TWO-";
const user = i => ({ id: String(i), name: "Member " + i });
const updated = "2026-01-01T00:00:00Z";
function seed() {
  return JSON.stringify(Array.from({ length: total }, (_, i) => {
    const board = 1 + i % boards.length, n = Math.floor(i / boards.length);
    const key = prefixFor(board) + (n + 1);
    return {
      key, boards: [board], summary: "Review release notes for " + key,
      status: String(n % 4), rank: String(n).padStart(10, "0"), type: "Task",
      labels: ["area-" + n % 150, "team-" + n % 23], priority: ["High","Medium","Low"][n % 3],
      assignee: user(n % 200), creator: user(n * 7 % 200), comments: 0,
      created: updated, updated, resolved: n % 4 === 3 ? updated : null,
    };
  }));
}

async function run() {
  const issues = seed();
  const responses = {
    boot: { client: { site: "https://bench.invalid", user: user(1), writable: false }, boards, views: [], userState: {} },
    client: { site: "https://bench.invalid", user: user(1), writable: false },
    boards, views: [], "user-state": {}, profiles: { profiles: [] },
    options: { priorities: [], users: [], labels: [], versions: {} },
    properties: { kind: "unchanged", revision: 1, sync: { errors: [], syncing: [] },
      progress: { total, completed: total, pending: 0, errors: 0 } },
    inbox: { items: [], unseen: 0, unread: [], writable: false }, updates: { status: "idle", currentVersion: "test" },
  };
  const errors = new Set();
  const samples = [];
  const record = (action, ms, before) => {
    const after = metrics();
    samples.push({ action, ms, cpuMs: after.cpu - before.cpu, rendererMiB: after.mib });
  };
  protocol.handle(scheme, request => {
    const path = new URL(request.url).pathname;
    if (!path.startsWith("/api/")) {
      const name = request.mode === "navigate" || !basename(path).includes(".") ? "index.html" : basename(path);
      return net.fetch(pathToFileURL(join(dir, name)).href);
    }
    const route = path.slice(5);
    if (route === "events") return new Response(new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from("event: hello\ndata: 0\n\n")); },
    }), { headers: { "Content-Type": "text/event-stream" } });
    if (route === "search-text") {
      const key = new URL(request.url).searchParams.get("key");
      if (key !== null) return Response.json({ [key]: ["Notes for " + key, ""] });
      return Response.json(Object.fromEntries(JSON.parse(issues).map(({ key }) => [key, ["Notes for " + key, ""]])));
    }
    if (route === "search") return Response.json([]);
    if (route === "issues") return new Response(issues, { headers: { "Content-Type": "application/json", "X-Mirror-Revision": "1" } });
    if (route.startsWith("issues/")) {
      const [, key, part] = route.split("/");
      return Response.json(part ? [] : { key, fields: { updated, comment: { total: 0, comments: [] },
        description: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Notes for " + key }] }] } } });
    }
    if (Object.hasOwn(responses, route)) return Response.json(responses[route]);
    errors.add(route);
    return new Response(null, { status: 404 });
  });
  const win = new BrowserWindow({ width: 1280, height: 800, webPreferences: { sandbox: true, contextIsolation: true } });
  const c = win.webContents;
  c.on("will-navigate", event => event.preventDefault());
  c.setWindowOpenHandler(() => ({ action: "deny" }));
  c.on("console-message", event => { if (event.level === "error") errors.add(event.message.slice(0, 500)); });
  const evaluate = code => c.executeJavaScript(code);
  const press = keyCode => {
    for (const type of ["keyDown", "keyUp"]) c.sendInputEvent({ type, keyCode });
  };
  const metrics = () => {
    const renderer = app.getAppMetrics().find(m => m.pid === c.getOSProcessId());
    return { cpu: renderer.cpu.cumulativeCPUUsage * 1000, mib: renderer.memory.workingSetSize / 1024 };
  };
  await win.loadURL(scheme + "://app/board/1/all");
  if (memory) console.error(`[memory] Waiting for initial boot (${total.toLocaleString()} issues)...`);
  await evaluate(`window.until = predicate => new Promise((resolve, reject) => {
    const started = performance.now();
    function frame() {
      if (predicate()) return requestAnimationFrame(() => resolve(performance.now()));
      if (performance.now() - started > 20000) return reject(Error(predicate.toString() + document.body.innerText.slice(0,150)));
      requestAnimationFrame(frame);
    }
    frame();
  }); until(() => document.querySelector('[data-key]') && queryClient.getQueryData(['application']).issues.size === ${total})`);
  if (explore) {
    console.log("Seeded " + total + " local tickets. Close the window to discard the workspace.");
    return new Promise(resolve => win.once("closed", resolve));
  }
  const memoryProfile = memory ? {} : undefined;
  let cdpAttached = false;
  const snapMemory = async (stage, gc = false) => {
    if (!memory) return;
    if (!cdpAttached) {
      c.debugger.attach("1.3");
      await c.debugger.sendCommand("Performance.enable");
      cdpAttached = true;
    }
    if (gc) {
      await c.debugger.sendCommand("HeapProfiler.collectGarbage");
      await wait(300);
    }
    const { metrics: cdpMetrics } = await c.debugger.sendCommand("Performance.getMetrics");
    const m = Object.fromEntries(cdpMetrics.map(x => [x.name, x.value]));
    const procs = app.getAppMetrics().map(p => ({
      type: p.type,
      wsMiB: +(p.memory.workingSetSize / 1024).toFixed(1),
    }));
    const ren = metrics();
    const entry = {
      rendererMiB: +ren.mib.toFixed(1),
      allProcsMiB: +procs.reduce((sum, p) => sum + p.wsMiB, 0).toFixed(1),
      heapUsedMiB: +(m.JSHeapUsedSize / 1048576).toFixed(1),
      heapTotalMiB: +(m.JSHeapTotalSize / 1048576).toFixed(1),
      nodes: m.Nodes,
      listeners: m.JSEventListeners,
      layoutObjects: m.LayoutObjects,
      procs,
    };
    memoryProfile[stage] = entry;
    console.error(`[memory] ${stage.padEnd(18)} renderer=${entry.rendererMiB} MiB | allProcs=${entry.allProcsMiB} MiB | jsHeap=${entry.heapUsedMiB}/${entry.heapTotalMiB} MiB | nodes=${entry.nodes} | listeners=${entry.listeners}`);
  };
  await wait(1000);
  const initial = metrics();
  await snapMemory("initial");
  await snapMemory("initialAfterGC", true);
  const switches = many ? boards.length * 2 : stress ? 100 : 10;
  async function switchBoard(board) {
    const prefix = prefixFor(board);
    const before = metrics();
    const ms = await evaluate(`(async () => {
      const start = performance.now();
      document.querySelector('a[href="/board/${board}/all"]').click();
      return await until(() => location.pathname === '/board/${board}/all' &&
        [...document.querySelectorAll('[data-key^="${prefix}"]')].some(e=>e.offsetParent)) - start;
    })()`);
    return { ms, before };
  }
  for (let i = 0; i < switches; i++) {
    const targetBoard = (i + 1) % boards.length + 1;
    const { ms, before } = await switchBoard(targetBoard);
    record("board", ms, before);
    if (memory) {
      const cur = metrics().mib.toFixed(1);
      console.error(`[memory] switch ${String(i + 1).padStart(2)}/${switches} -> Board ${String(targetBoard).padStart(2)} (${ms.toFixed(1)} ms, renderer=${cur} MiB)`);
    }
    await wait(pause);
  }
  await snapMemory("afterSwitches");
  await snapMemory("afterSwitchesGC", true);
  let settled;
  if (many) {
    if (memory) console.error(`[memory] Settling 5s...`);
    await wait(5000);
    await snapMemory("settled");
    settled = { rendererMiB: metrics().mib, nodes: await evaluate("document.querySelectorAll('*').length") };
    // Exercise a return after eviction outside the measured laps.
    const column = `document.querySelector('[data-scroll-restoration-id="board-1"] .board-column-scroller')`;
    const offset = await evaluate(`(() => {
      const el = ${column};
      el.scrollTop = 500;
      return el.scrollTop;
    })()`);
    if (total >= 12000 && !offset) throw Error("Expected a scrollable board column");
    await wait(pause);
    for (const id of [2, 3, 4, 1]) {
      await switchBoard(id);
      await wait(pause);
    }
    const mounted = await evaluate(`[...document.querySelectorAll("[data-scroll-restoration-id]")].filter(el => /^board-[0-9]+$/.test(el.dataset.scrollRestorationId)).length`);
    if (mounted !== 3) throw Error(`Retained ${mounted} board layouts`);
    const restored = await evaluate(`${column}.scrollTop`);
    if (Math.abs(restored - offset) > 1) throw Error(`Board scroll moved from ${offset} to ${restored}`);
    press("j");
    await evaluate(`until(() => document.querySelectorAll('[data-selected=true]').length === 1 &&
      document.activeElement.dataset.key?.startsWith("TEAM1-") &&
      document.querySelectorAll("[data-focus-visible=true]").length <= 1)`);
  } else {
    press("j");
    await evaluate("until(() => document.querySelector('[data-key=ONE-1][data-selected=true]'))");
    press("Enter");
    await evaluate("until(() => document.querySelector('.issue-detail-title') && !document.querySelector('[data-activity-loading]'))");
    for (let i = 0; i < (stress ? 900 : 12); i++) {
      await wait(pause);
      const before = metrics();
      await evaluate('window.previousTitle=document.querySelector("#summary").value; window.started=performance.now()');
      const step = i % (steps * 2);
      const forward = step < steps;
      const position = forward ? step + 1 : steps * 2 - 1 - step;
      press(forward ? "j" : "k");
      const ms = await evaluate(`until(() => document.querySelector('#summary')?.value !== previousTitle &&
        document.querySelector('#summary')?.value.endsWith('ONE-' + (1 + 4 * ${position})) &&
        !document.querySelector('[data-activity-loading]')).then(end => end-started)`);
      record(forward ? "forward" : "back", ms, before);
    }
    press("Escape");
    await evaluate("until(() => !document.querySelector('.issue-detail'))");
    press("j");
    await evaluate(`until(() => document.querySelector('[data-key=ONE-5][data-selected=true]') &&
      document.querySelectorAll('[data-selected=true]').length === 1 &&
      document.activeElement.dataset.key === "ONE-5" && document.querySelectorAll("[data-focus-visible=true]").length <= 1)`);
  }
  if (errors.size) throw Error([...errors].join("\n"));
  let idle;
  if (stress) {
    await wait(5000);
    const start = performance.now(), before = metrics();
    await wait(15000);
    const after = metrics();
    idle = { cpuPercent: 100 * (after.cpu - before.cpu) / (performance.now() - start), rendererMiB: after.mib };
  }
  const summary = {};
  for (const action of many ? ["board"] : ["board", "forward", "back"]) {
    const rows = samples.filter(row => row.action === action);
    const times = rows.map(row => row.ms).sort((a, b) => a - b);
    summary[action] = {
      medianMs: (times[rows.length / 2 - 1] + times[rows.length / 2]) / 2,
      maxMs: times.at(-1),
      meanCpuMs: rows.reduce((sum, row) => sum + row.cpuMs, 0) / rows.length,
    };
  }
  console.log(JSON.stringify({ total, electron: process.versions.electron, initialMiB: initial.mib,
    peakSampledMiB: Math.max(...samples.map(row => row.rendererMiB)), summary, idle, settled, ...(memoryProfile ? { memoryProfile } : {}), samples }, null, 2));
}
app.whenReady().then(run).then(() => app.quit(), error => { console.error(error); app.exit(1); });
