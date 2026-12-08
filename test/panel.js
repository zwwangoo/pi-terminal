// Panel state machine & concurrency tests:
// Runs src/views/panel.js in a node:vm sandbox with minimal DOM / xterm / FitAddon stubs and a
// scriptable pluginBridge.invoke, covering epoch/bootId guards, stale open handling, non-blocking enter,
// group cache pruning, and hot-reload reattach for both parked and visible tab groups.
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const PANEL_SRC = fs.readFileSync(path.resolve(__dirname, "..", "src", "views", "panel.js"), "utf8");

let ok = true;
const check = (name, cond, extra = "") => {
  if (!cond) ok = false;
  console.log((cond ? "PASS " : "FAIL ") + name + (extra ? "  " + extra : ""));
};

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = async (n = 8) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

function makeClassList() {
  const set = new Set();
  return {
    add: (...cs) => cs.forEach((c) => set.add(c)),
    remove: (...cs) => cs.forEach((c) => set.delete(c)),
    toggle: (c, force) => {
      if (force === undefined) { if (set.has(c)) { set.delete(c); return false; } set.add(c); return true; }
      if (force) set.add(c); else set.delete(c);
      return !!force;
    },
    contains: (c) => set.has(c),
  };
}

function makeEl(tag, id = "") {
  const el = {
    tagName: tag.toUpperCase(),
    id,
    className: "",
    textContent: "",
    title: "",
    hidden: false,
    disabled: false,
    clientWidth: 800,
    clientHeight: 400,
    offsetWidth: 100,
    offsetHeight: 100,
    offsetParent: {},
    style: {},
    dataset: {},
    children: [],
    parentNode: null,
    listeners: {},
    attributes: {},
    classList: makeClassList(),
    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = el;
      el.children.push(child);
      return child;
    },
    insertBefore(child, ref) {
      if (child.parentNode) child.remove();
      child.parentNode = el;
      const i = ref ? el.children.indexOf(ref) : -1;
      if (i >= 0) el.children.splice(i, 0, child);
      else el.children.push(child);
      return child;
    },
    remove() {
      if (!el.parentNode) return;
      const i = el.parentNode.children.indexOf(el);
      if (i >= 0) el.parentNode.children.splice(i, 1);
      el.parentNode = null;
    },
    addEventListener(ev, fn) { (el.listeners[ev] = el.listeners[ev] || []).push(fn); },
    setAttribute(k, v) { el.attributes[k] = String(v); },
    contains(target) { return target === el || el.children.some((c) => c.contains(target)); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    focus() {},
  };
  return el;
}

function bootPanel(handler) {
  const appEl = makeEl("div");
  const tabsEl = makeEl("div", "tabs");
  const addBtn = makeEl("button", "add");
  tabsEl.appendChild(addBtn);
  const floatAdd = makeEl("button", "float-add");
  const hostEl = makeEl("div", "terms");
  const statusEl = makeEl("div", "status");
  const ctxEl = makeEl("div", "ctx");
  ctxEl.hidden = true;
  const modeEl = makeEl("div", "mode");
  const byId = { tabs: tabsEl, add: addBtn, "float-add": floatAdd, terms: hostEl, status: statusEl, ctx: ctxEl, mode: modeEl };

  const terminals = [];
  class FakeTerminal {
    constructor(opts) {
      this.options = { ...opts };
      this.cols = 80;
      this.rows = 24;
      this.disposed = false;
      this.modes = { mouseTrackingMode: "none" };
      terminals.push(this);
    }
    loadAddon() {}
    attachCustomKeyEventHandler() {}
    open() {}
    onTitleChange() {}
    onData() {}
    write() {}
    dispose() { this.disposed = true; }
    reset() {}
    focus() {}
    selectAll() {}
    clear() {}
    hasSelection() { return false; }
    getSelection() { return ""; }
    paste() {}
  }
  class FakeFitAddon { fit() {} }

  const timers = [];
  const doc = {
    documentElement: makeEl("html"),
    visibilityState: "visible",
    activeElement: null,
    hasFocus: () => false,
    getElementById: (id) => byId[id] || null,
    querySelector: (sel) => (sel === ".app" ? appEl : null),
    createElement: (tag) => makeEl(tag),
    addEventListener: () => {},
  };
  const win = {
    document: doc,
    navigator: { language: "en-US", platform: "MacIntel" },
    innerWidth: 800,
    innerHeight: 600,
    Terminal: FakeTerminal,
    FitAddon: { FitAddon: FakeFitAddon },
    pluginBridge: { invoke: (ch, p) => Promise.resolve(handler(ch, p || {})) },
    addEventListener: () => {},
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: (fn) => { fn(); return 1; },
    setTimeout: (fn, ms) => { const t = setTimeout(fn, Math.min(ms, 20)); timers.push(t); return t; },
    clearTimeout: (t) => clearTimeout(t),
    setInterval: () => 0,
    clearInterval: () => {},
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    Uint8Array, Promise, Date, Math, Object, Array, RegExp, Error, Number, String, Boolean,
  };
  win.window = win;

  const instrumented = PANEL_SRC.replace(
    /\}\)\(\);\s*$/,
    "window.__state = function () { return { tabs: tabs.slice(), curKey: curKey, curSig: curSig, curBoot: curBoot, groups: Object.keys(groups), closeTab: closeTab, newTab: newTab }; };\n})();\n",
  );
  vm.runInNewContext(instrumented, win, { filename: "panel.js" });

  return {
    terminals,
    statusEl,
    state: () => win.__state(),
    stop: () => { for (const t of timers) clearTimeout(t); },
  };
}

// Helper: script term.watch replies in sequence (first watch boots the panel, replacing old restore()).
function watchQueue(items) {
  let i = 0;
  return () => (i < items.length ? items[i++] : deferred().promise);
}

(async () => {
  // ---- P-a: newTab in flight when watch switches to B; open returns A's key -> dropped, no extra Terminal ----
  {
    const openA = deferred();
    const wSwitch = deferred();
    const pollHold = deferred();
    const nextWatch = watchQueue([
      { changed: true, key: "s:A", sig: "s:A\n/a", bootId: "b1", tmuxWanted: false, sessions: [] },
      wSwitch.promise,
    ]);
    const p = bootPanel((ch, arg) => {
      if (ch === "term.settings" || ch === "app.getAppearance") return {};
      if (ch === "term.watch") return nextWatch();
      if (ch === "term.open") {
        if (arg.key === "s:A") return openA.promise;
        return { id: "tB", key: "s:B", sig: "s:B\n/b", bootId: "b1", gen: 0, nextSeq: 1, tmux: false, remote: "" };
      }
      if (ch === "term.poll") return pollHold.promise;
      return { ok: true };
    });
    await flush();
    const termsBeforeSwitch = p.terminals.length;
    wSwitch.resolve({ changed: true, key: "s:B", sig: "s:B\n/b", bootId: "b1", tmuxWanted: false, sessions: [] });
    await flush();
    const termsOnB = p.terminals.length;
    openA.resolve({ id: "tA", key: "s:A", sig: "s:A\n/a", bootId: "b1", gen: 0, nextSeq: 1, tmux: false, remote: "" });
    await flush();
    const st = p.state();
    check(
      "P-a: delayed open from A is dropped after switching to B",
      termsBeforeSwitch === 0 && termsOnB === 1 && p.terminals.length === 1 && st.curKey === "s:B" && st.tabs.length === 1 && st.tabs[0].id === "tB",
      JSON.stringify({ terms: p.terminals.length, curKey: st.curKey, tabIds: st.tabs.map((t) => t.id) }),
    );
    p.stop();
  }

  // ---- P-b: open returns {stale:true} -> no tab, no status error ----
  {
    const openD = deferred();
    const nextWatch = watchQueue([
      { changed: true, key: "s:A", sig: "s:A\n/a", bootId: "b1", tmuxWanted: false, sessions: [] },
    ]);
    const p = bootPanel((ch) => {
      if (ch === "term.settings" || ch === "app.getAppearance") return {};
      if (ch === "term.watch") return nextWatch();
      if (ch === "term.open") return openD.promise;
      return { ok: true };
    });
    await flush();
    openD.resolve({ stale: true, key: "s:B", sig: "s:B\n/b" });
    await flush();
    const st = p.state();
    check(
      "P-b: stale open leaves no tab and no status error",
      st.tabs.length === 0 && p.statusEl.textContent === "",
      JSON.stringify({ tabs: st.tabs.length, status: p.statusEl.textContent }),
    );
    p.stop();
  }

  // ---- P-d: watch returns same key with different sig -> kept tab is neither disposed nor re-attached ----
  {
    let attachCount = 0;
    const wSig = deferred();
    const pollHold = deferred();
    const nextWatch = watchQueue([
      { changed: true, key: "s:A", sig: "s:A\n∅", bootId: "b1", tmuxWanted: false, sessions: [{ id: "t1", key: "s:A", exited: false, tmux: false, remote: "" }] },
      wSig.promise,
    ]);
    const p = bootPanel((ch) => {
      if (ch === "term.settings" || ch === "app.getAppearance") return {};
      if (ch === "term.watch") return nextWatch();
      if (ch === "term.attach") { attachCount++; return { replay: "", gen: 1, nextSeq: 1, bootId: "b1" }; }
      if (ch === "term.poll") return pollHold.promise;
      return { ok: true };
    });
    await flush();
    const tBefore = p.state().tabs[0];
    wSig.resolve({ changed: true, key: "s:A", sig: "s:A\n/proj", bootId: "b1", tmuxWanted: false, sessions: [{ id: "t1", key: "s:A", exited: false, tmux: false, remote: "" }] });
    await flush();
    const st = p.state();
    check(
      "P-d: same key with changed sig preserves tab without disposing or re-attaching",
      attachCount === 1 && st.tabs.length === 1 && st.tabs[0] === tBefore && !tBefore.term.disposed && st.curSig === "s:A\n/proj",
      JSON.stringify({ attachCount, disposed: tBefore && tBefore.term.disposed, curSig: st.curSig }),
    );
    p.stop();
  }

  // ---- P-f: cached tab hidden by backend host/locality filter is disposed and replaced by fresh tab ----
  {
    const wToB = deferred();
    const wToA = deferred();
    let openCalls = 0;
    const pollHold = deferred();
    const nextWatch = watchQueue([
      { changed: true, key: "s:A", sig: "s:A\n/a", bootId: "b1", tmuxWanted: false, sessions: [{ id: "tWrongRemote", key: "s:A", exited: false, tmux: false, remote: "Alpha" }] },
      wToB.promise,
      wToA.promise,
    ]);
    const p = bootPanel((ch, arg) => {
      if (ch === "term.settings" || ch === "app.getAppearance") return {};
      if (ch === "term.watch") return nextWatch();
      if (ch === "term.attach") return { replay: "", gen: 1, nextSeq: 1, bootId: "b1" };
      if (ch === "term.open") { openCalls++; return { id: "tRightLocal", key: arg.key, sig: arg.sig, bootId: "b1", gen: 0, nextSeq: 1, tmux: false, remote: "" }; }
      if (ch === "term.poll") return pollHold.promise;
      return { ok: true };
    });
    await flush();
    const wrongTab = p.state().tabs[0];
    wToB.resolve({ changed: true, key: "s:B", sig: "s:B\n/b", bootId: "b1", tmuxWanted: false, sessions: [{ id: "tB", key: "s:B", exited: false, tmux: false, remote: "" }] });
    await flush();
    wToA.resolve({ changed: true, key: "s:A", sig: "s:A\n/a", bootId: "b1", tmuxWanted: false, sessions: [] });
    await flush();
    const st = p.state();
    check(
      "P-f: cached tab filtered out by backend is disposed and a fresh tab is opened",
      wrongTab.term.disposed === true && openCalls === 1 && st.tabs.length === 1 && st.tabs[0].id === "tRightLocal",
      JSON.stringify({ disposed: wrongTab.term.disposed, openCalls, tabs: st.tabs.map((t) => t.id) }),
    );
    p.stop();
  }

  // ---- P-g: closing the last tab while enter() is mid-attach triggers term.open only once ----
  {
    const attachD = deferred();
    let openCount = 0;
    const pollHold = deferred();
    const nextWatch = watchQueue([
      {
        changed: true, key: "s:A", sig: "s:A\n/a", bootId: "b1", tmuxWanted: false,
        sessions: [
          { id: "t1", key: "s:A", exited: false, tmux: false, remote: "" },
          { id: "t2", key: "s:A", exited: false, tmux: false, remote: "" },
        ],
      },
    ]);
    const p = bootPanel((ch, arg) => {
      if (ch === "term.settings" || ch === "app.getAppearance") return {};
      if (ch === "term.watch") return nextWatch();
      if (ch === "term.attach") return arg.id === "t1" ? { replay: "", gen: 1, nextSeq: 1, bootId: "b1" } : attachD.promise;
      if (ch === "term.open") { openCount++; return { id: "tNew", key: "s:A", sig: "s:A\n/a", bootId: "b1", gen: 0, nextSeq: 1, tmux: false, remote: "" }; }
      if (ch === "term.poll") return pollHold.promise;
      return { ok: true };
    });
    await flush();
    p.state().closeTab(p.state().tabs[0]);
    const openDuringEnter = openCount;
    attachD.reject(new Error("gone"));
    await flush();
    check(
      "P-g: closing last tab during enter() calls term.open exactly once",
      openDuringEnter === 0 && openCount === 1 && p.state().tabs.length === 1 && p.state().tabs[0].id === "tNew",
      JSON.stringify({ openDuringEnter, openCount, tabs: p.state().tabs.map((t) => t.id) }),
    );
    p.stop();
  }

  // ---- P-h: open failure from an earlier epoch does not overwrite the new conversation's status bar ----
  {
    const openA = deferred();
    const wSwitch = deferred();
    const pollHold = deferred();
    const nextWatch = watchQueue([
      { changed: true, key: "s:A", sig: "s:A\n/a", bootId: "b1", tmuxWanted: false, sessions: [] },
      wSwitch.promise,
    ]);
    const p = bootPanel((ch, arg) => {
      if (ch === "term.settings" || ch === "app.getAppearance") return {};
      if (ch === "term.watch") return nextWatch();
      if (ch === "term.open") {
        if (arg.key === "s:A") return openA.promise;
        return { id: "tB", key: "s:B", sig: "s:B\n/b", bootId: "b1", gen: 0, nextSeq: 1, tmux: false, remote: "" };
      }
      if (ch === "term.poll") return pollHold.promise;
      return { ok: true };
    });
    await flush();
    wSwitch.resolve({ changed: true, key: "s:B", sig: "s:B\n/b", bootId: "b1", tmuxWanted: false, sessions: [] });
    await flush();
    openA.reject(new Error("Alpha unreachable"));
    await flush();
    check(
      "P-h: stale open failure from A does not clobber B's status bar",
      p.statusEl.textContent === "" && p.state().curKey === "s:B",
      JSON.stringify({ status: p.statusEl.textContent, curKey: p.state().curKey }),
    );
    p.stop();
  }

  // ---- P-i: newTab() inside enter() does not block watchLoop from continuing to watch ----
  {
    const neverOpen = deferred();
    let watchCalls = 0;
    const w2 = deferred();
    const p = bootPanel((ch) => {
      if (ch === "term.settings" || ch === "app.getAppearance") return {};
      if (ch === "term.open") return neverOpen.promise;
      if (ch === "term.watch") {
        watchCalls++;
        if (watchCalls === 1) return { changed: true, key: "s:A", sig: "s:A\n/a", bootId: "b1", tmuxWanted: false, sessions: [] };
        return w2.promise;
      }
      return { ok: true };
    });
    await flush();
    check("P-i: hanging term.open inside enter() does not block watchLoop", watchCalls === 2, "watchCalls=" + watchCalls);
    p.stop();
  }

  // ---- P-j: parked tab from an earlier bootId is disposed and re-attached after backend reload ----
  {
    const wToB = deferred();
    const wBackA = deferred();
    let attachCount = 0;
    const pollHold = deferred();
    const nextWatch = watchQueue([
      { changed: true, key: "s:A", sig: "s:A\n/a", bootId: "b1", tmuxWanted: true, sessions: [{ id: "t1", key: "s:A", exited: false, tmux: true, remote: "" }] },
      wToB.promise,
      wBackA.promise,
    ]);
    const p = bootPanel((ch) => {
      if (ch === "term.settings" || ch === "app.getAppearance") return {};
      if (ch === "term.watch") return nextWatch();
      if (ch === "term.attach") { attachCount++; return { replay: "", gen: attachCount, nextSeq: 1, tmux: true, bootId: attachCount < 3 ? "b1" : "b2" }; }
      if (ch === "term.poll") return pollHold.promise;
      return { ok: true };
    });
    await flush();
    const tabBefore = p.state().tabs[0];
    wToB.resolve({ changed: true, key: "s:B", sig: "s:B\n/b", bootId: "b1", tmuxWanted: true, sessions: [{ id: "tB", key: "s:B", exited: false, tmux: true, remote: "" }] });
    await flush();
    wBackA.resolve({ changed: true, key: "s:A", sig: "s:A\n/a", bootId: "b2", tmuxWanted: true, sessions: [{ id: "t1", key: "s:A", exited: false, tmux: true, remote: "" }] });
    await flush();
    const st = p.state();
    check(
      "P-j: parked tab from earlier bootId is disposed and re-attached",
      tabBefore.term.disposed === true && attachCount === 3 && st.tabs.length === 1 && st.tabs[0].id === "t1" && st.tabs[0] !== tabBefore,
      JSON.stringify({ disposed: tabBefore.term.disposed, attachCount, curBoot: st.curBoot }),
    );
    p.stop();
  }

  // ---- P-k: visible (foreground) tab group re-attaches when watch returns changed:false with a new bootId ----
  {
    const wReload = deferred();
    let attachCount = 0;
    const pollHold = deferred();
    const nextWatch = watchQueue([
      { changed: true, key: "s:A", sig: "s:A\n/a", bootId: "b1", tmuxWanted: true, sessions: [{ id: "t1", key: "s:A", exited: false, tmux: true, remote: "" }] },
      wReload.promise,
    ]);
    const p = bootPanel((ch) => {
      if (ch === "term.settings" || ch === "app.getAppearance") return {};
      if (ch === "term.watch") return nextWatch();
      if (ch === "term.attach") { attachCount++; return { replay: "", gen: attachCount, nextSeq: 1, tmux: true, bootId: attachCount === 1 ? "b1" : "b2" }; }
      if (ch === "term.poll") return pollHold.promise;
      return { ok: true };
    });
    await flush();
    const tabBefore = p.state().tabs[0];
    // Backend reloaded while user stayed on s:A -> watch answers changed:false, bootId:"b2"
    wReload.resolve({ changed: false, key: "s:A", sig: "s:A\n/a", bootId: "b2", tmuxWanted: true, sessions: [{ id: "t1", key: "s:A", exited: false, tmux: true, remote: "" }] });
    await flush();
    const st = p.state();
    check(
      "P-k: visible tab group re-attaches when watch reports a new bootId (changed:false)",
      tabBefore.term.disposed === true && attachCount === 2 && st.tabs.length === 1 && st.tabs[0] !== tabBefore && st.curBoot === "b2",
      JSON.stringify({ disposed: tabBefore.term.disposed, attachCount, curBoot: st.curBoot }),
    );
    p.stop();
  }

  // ---- P-l: newTab called right after backend reload (before watch returns) must not suppress visible-tab reattach ----
  {
    const wReload = deferred();
    let attachCount = 0;
    const pollHold = deferred();
    const nextWatch = watchQueue([
      { changed: true, key: "s:A", sig: "s:A\n/a", bootId: "b1", tmuxWanted: true, sessions: [{ id: "t1", key: "s:A", exited: false, tmux: true, remote: "" }] },
      wReload.promise,
    ]);
    const p = bootPanel((ch) => {
      if (ch === "term.settings" || ch === "app.getAppearance") return {};
      if (ch === "term.watch") return nextWatch();
      if (ch === "term.open") return { id: "t2", key: "s:A", sig: "s:A\n/a", bootId: "b2", gen: 0, nextSeq: 1, tmux: true, remote: "" };
      if (ch === "term.attach") { attachCount++; return { replay: "", gen: attachCount, nextSeq: 1, tmux: true, bootId: attachCount === 1 ? "b1" : "b2" }; }
      if (ch === "term.poll") return pollHold.promise;
      return { ok: true };
    });
    await flush();
    const oldTab = p.state().tabs[0];
    // User opens a new tab after backend reloaded to b2, before watch returns
    await p.state().newTab();
    await flush();
    const newTabObj = p.state().tabs.find((t) => t.id === "t2");
    // Now watch returns with bootId:"b2" and both t1 & t2
    wReload.resolve({
      changed: false, key: "s:A", sig: "s:A\n/a", bootId: "b2", tmuxWanted: true,
      sessions: [
        { id: "t1", key: "s:A", exited: false, tmux: true, remote: "" },
        { id: "t2", key: "s:A", exited: false, tmux: true, remote: "" },
      ],
    });
    await flush();
    const st = p.state();
    check(
      "P-l: newTab after reload does not suppress reattach of older visible tab (old reattached, new kept)",
      oldTab.term.disposed === true && !newTabObj.term.disposed && attachCount === 2 && st.tabs.length === 2 && st.curBoot === "b2",
      JSON.stringify({ oldDisposed: oldTab.term.disposed, newDisposed: newTabObj && newTabObj.term.disposed, attachCount, ids: st.tabs.map((t) => t.id) }),
    );
    p.stop();
  }

  console.log(ok ? "\nALL PASS" : "\nFAILED");
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error("ERROR", e);
  process.exit(1);
});
