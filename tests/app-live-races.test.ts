import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";

class FakeElement {
  id = "";
  className = "";
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  textContent = "";
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  isConnected = false;
  _innerHTML = "";
  private queryCache = new Map<string, FakeElement>();

  constructor(id = "") {
    this.id = id;
  }

  set innerHTML(value: string) {
    this._innerHTML = value;
    for (const child of this.children) child.markDisconnected();
    this.children = [];
    this.queryCache.clear();
  }

  get innerHTML(): string {
    return this._innerHTML;
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parentElement) child.parentElement.removeChild(child);
    this.children.push(child);
    child.parentElement = this;
    child.markConnected();
    return child;
  }

  removeChild(child: FakeElement): void {
    this.children = this.children.filter((x) => x !== child);
    child.parentElement = null;
    child.markDisconnected();
  }

  remove(): void {
    this.parentElement?.removeChild(this);
  }

  addEventListener(): void {}

  closest(): FakeElement | null {
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    const cls = selector.startsWith(".") ? selector.slice(1) : null;
    if (cls) {
      const found = this.findByClass(cls);
      if (found) return found;
    }
    if (!this.queryCache.has(selector)) {
      const el = new FakeElement();
      if (cls) el.className = cls;
      this.queryCache.set(selector, el);
    }
    return this.queryCache.get(selector)!;
  }

  querySelectorAll(): FakeElement[] {
    return [];
  }

  private findByClass(cls: string): FakeElement | null {
    for (const child of this.children) {
      const classes = new Set(String(child.className || "").split(/\s+/).filter(Boolean));
      if (classes.has(cls)) return child;
      const deep = child.findByClass(cls);
      if (deep) return deep;
    }
    return null;
  }

  private markConnected(): void {
    this.isConnected = true;
    for (const child of this.children) child.markConnected();
  }

  private markDisconnected(): void {
    this.isConnected = false;
    for (const child of this.children) child.markDisconnected();
  }
}

function makeJsonResponse(data: unknown) {
  return {
    ok: true,
    status: 200,
    async json() {
      return data;
    },
  };
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function createHarness() {
  const source = readFileSync("web\\public\\app.js", "utf8");
  const trimmed = source.split("/* ---------------- boot ---------------- */")[0]!;
  const ids = new Map<string, FakeElement>();
  const getEl = (id: string) => {
    if (!ids.has(id)) ids.set(id, new FakeElement(id));
    return ids.get(id)!;
  };
  const stream = getEl("stream");
  (stream as unknown as { scrollTop: number; scrollHeight: number; clientHeight: number; _stickBound: boolean }).scrollTop = 0;
  (stream as unknown as { scrollTop: number; scrollHeight: number; clientHeight: number; _stickBound: boolean }).scrollHeight = 1000;
  (stream as unknown as { scrollTop: number; scrollHeight: number; clientHeight: number; _stickBound: boolean }).clientHeight = 500;
  (stream as unknown as { scrollTop: number; scrollHeight: number; clientHeight: number; _stickBound: boolean })._stickBound = false;
  getEl("streamInner");
  getEl("topicFilter");

  let fetchImpl: (path: string) => Promise<unknown> = async () => makeJsonResponse({});
  const sandbox: Record<string, unknown> = {
    console,
    URL,
    URLSearchParams,
    Date,
    Math,
    JSON,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    location: { href: "http://localhost:8788/?token=test", protocol: "http:", host: "localhost:8788", pathname: "/" },
    history: { replaceState: () => {} },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: {
      getElementById: (id: string) => getEl(id),
      createElement: () => new FakeElement(),
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    window: {},
    t: (key: string, vars?: Record<string, string | number>) => {
      if (!vars) return key;
      return key.replace(/\{(\w+)\}/g, (_m, k) => String(vars[k] ?? ""));
    },
    fetch: (path: string) => fetchImpl(path) as Promise<unknown>,
    confirm: () => true,
    WebSocket: class {
      readyState = 3;
      onopen?: () => void;
      onclose?: () => void;
      onmessage?: () => void;
      constructor() {}
      close() {}
      send() {}
    },
  };
  sandbox.window = sandbox;
  (sandbox.window as { addEventListener?: () => void }).addEventListener = () => {};
  const exportCode = `
globalThis.__appExports = {
  state, onTaskEvent, onTurnStart, onTurnEnd, loadMessages, renderHistory, selectTopic,
  onTaskToolStart, onTaskToolEnd, onTaskStreamDelta, onTaskPhase, renderTaskLive, taskLiveToggleToolCard,
  onTopicsChanged, restoreLiveAfterHistoryRender, setNewTurnState: (fn) => { newTurnState = fn; },
  setRenderMessage: (fn) => { renderMessage = fn; },
  setLoadTasks: (fn) => { loadTasks = fn; },
  setLoadKbSuggestions: (fn) => { loadKbSuggestions = fn; },
  setLoadTopics: (fn) => { loadTopics = fn; },
  setLoadTodos: (fn) => { loadTodos = fn; },
  setLoadPendingItems: (fn) => { loadPendingItems = fn; },
  setLoadSupervisor: (fn) => { loadSupervisor = fn; },
  setRenderTopics: (fn) => { renderTopics = fn; },
  setUpdateChatHead: (fn) => { updateChatHead = fn; },
  setScrollStream: (fn) => { scrollStream = fn; },
  setToast: (fn) => { toast = fn; },
  setLoadQuotas: (fn) => { loadQuotas = fn; },
  setCurrentPane: (fn) => { currentPane = fn; },
  setLoadMemory: (fn) => { loadMemory = fn; },
  setUpdateComposerState: (fn) => { updateComposerState = fn; },
  getEl: (id) => document.getElementById(id),
};
`;
  vm.runInNewContext(trimmed + "\n" + exportCode, sandbox, { filename: "app.js" });
  const app = (sandbox as { __appExports: any }).__appExports;
  const noop = () => {};
  app.setRenderMessage(() => "<div class='msg'></div>");
  app.setLoadTasks(noop);
  app.setLoadKbSuggestions(noop);
  app.setLoadTopics(noop);
  app.setLoadTodos(noop);
  app.setLoadPendingItems(noop);
  app.setLoadSupervisor(noop);
  app.setRenderTopics(noop);
  app.setUpdateChatHead(noop);
  app.setScrollStream(noop);
  app.setToast(noop);
  app.setLoadQuotas(noop);
  app.setCurrentPane(() => "none");
  app.setLoadMemory(noop);
  app.setUpdateComposerState(noop);
  app.setNewTurnState((sessionId: string, turnId: string, topicId: string) => ({
    sessionId,
    turnId,
    topicId,
    userText: "",
    root: new FakeElement(),
    assistantEl: new FakeElement(),
    routeSlot: new FakeElement(),
    injectSlot: new FakeElement(),
    reasonSlot: new FakeElement(),
    blocksEl: new FakeElement(),
    statusSlot: new FakeElement(),
    toolEls: new Map(),
    currentTextEl: null,
    currentGroup: null,
    headThinking: null,
    content: "",
    reasoning: "",
    done: false,
  }));
  return {
    app,
    setFetch(fn: (path: string) => Promise<unknown>) {
      fetchImpl = fn;
    },
    getEl,
  };
}

describe("app.js live/history races", () => {
  test("turn end during in-flight fetch keeps liveFinal and stale response cannot overwrite final cache", async () => {
    const h = createHarness();
    const { state, onTurnStart, onTurnEnd, loadMessages } = h.app;
    state.currentSessionId = "s1";
    state.viewTopic.s1 = "t1";
    state.topics.s1 = [{ id: "t1", title: "Main", isTaskTopic: false }];
    const stale = makeDeferred<unknown>();
    let call = 0;
    h.setFetch(async () => {
      call += 1;
      if (call === 1) return stale.promise as unknown as Promise<unknown>;
      return makeJsonResponse({
        messages: [{ id: 50, role: "assistant", content: "final", createdAt: "2027-01-01T00:00:02.000Z" }],
        hasMore: false,
        live: null,
      });
    });
    onTurnStart({ sessionId: "s1", turnId: "tr1", topicId: "t1", origin: "user", text: "hi" });
    const oldFetch = loadMessages("t1");
    onTurnEnd({
      sessionId: "s1",
      turnId: "tr1",
      topicId: "t1",
      messageId: 50,
      createdAt: "2027-01-01T00:00:02.000Z",
      status: { mem: 0, conflictCheck: 0, statusLine: "", model: "" },
      timing: null,
      meta: {},
    });
    stale.resolve(makeJsonResponse({
      messages: [{ id: 1, role: "assistant", content: "old", createdAt: "2027-01-01T00:00:00.000Z" }],
      hasMore: false,
      live: null,
    }));
    await oldFetch;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(call).toBe(2);
    expect(state.msgCache.t1.messages.some((m: { id: number }) => m.id === 50)).toBe(true);
    expect(state.liveFinal.s1).toBeUndefined();
  });

  test("opening task topic while done arrives reloads final history even with active main turn", async () => {
    const h = createHarness();
    const { state, loadMessages, onTaskEvent } = h.app;
    state.currentSessionId = "s1";
    state.viewTopic.s1 = "task-1";
    state.topics.s1 = [
      { id: "main", title: "Main", isTaskTopic: false },
      { id: "task-1", title: "Task", isTaskTopic: true },
    ];
    state.tasks.s1 = [{ id: 1, topicId: "task-1", status: "running" }];
    state.turns.main = { sessionId: "s1", topicId: "main", done: false, root: new FakeElement() };
    const first = makeDeferred<unknown>();
    let call = 0;
    h.setFetch(async () => {
      call += 1;
      if (call === 1) return first.promise as unknown as Promise<unknown>;
      return makeJsonResponse({
        messages: [{ id: 9, role: "assistant", content: "final report", createdAt: "2027-01-01T00:00:03.000Z" }],
        hasMore: false,
        live: null,
      });
    });
    const opening = loadMessages("task-1");
    onTaskEvent({ sessionId: "s1", taskId: 1, topicId: "task-1", state: "done" });
    first.resolve(makeJsonResponse({
      messages: [],
      hasMore: false,
      live: {
        taskId: 1, runId: "1:1", attemptId: 1, seq: 3,
        phase: { kind: "thinking", startedAt: Date.now() - 5000 },
        segments: [{ type: "text", text: "stale" }],
      },
    }));
    await opening;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(call).toBe(2);
    expect(state.msgCache["task-1"].messages[0].content).toBe("final report");
    expect(state.taskLive["task-1"]).toBeUndefined();
  });

  test("events queued during fetch apply once and gap event triggers refetch", async () => {
    const h = createHarness();
    const { state, loadMessages, onTaskStreamDelta } = h.app;
    state.currentSessionId = "s1";
    state.viewTopic.s1 = "task-1";
    state.topics.s1 = [{ id: "task-1", title: "Task", isTaskTopic: true }];
    let calls = 0;
    const first = makeDeferred<unknown>();
    h.setFetch(async () => {
      calls += 1;
      if (calls === 1) return first.promise as unknown as Promise<unknown>;
      return makeJsonResponse({ messages: [], hasMore: false, live: { taskId: 1, runId: "1:1", attemptId: 1, seq: 1, phase: { kind: "thinking", startedAt: Date.now() }, segments: [{ type: "text", text: "a" }] } });
    });
    const opening = loadMessages("task-1");
    onTaskStreamDelta({ topicId: "task-1", taskId: 1, runId: "1:1", seq: 2, text: "b" });
    first.resolve(makeJsonResponse({ messages: [], hasMore: false, live: { taskId: 1, runId: "1:1", attemptId: 1, seq: 1, phase: { kind: "thinking", startedAt: Date.now() }, segments: [{ type: "text", text: "a" }] } }));
    await opening;
    const seg = state.taskLive["task-1"].segments.find((s: { type: string }) => s.type === "text");
    expect(seg.text).toBe("ab");
    delete state.taskLive["task-1"];
    onTaskStreamDelta({ topicId: "task-1", taskId: 1, runId: "2:1", seq: 4, text: "x" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toBeGreaterThan(1);
  });

  test("finished tool from current run is not hidden by old history counts or snapshot trimming", async () => {
    const h = createHarness();
    const { state, onTaskToolStart, onTaskToolEnd } = h.app;
    state.currentSessionId = "s1";
    state.viewTopic.s1 = "task-1";
    state.topics.s1 = [{ id: "task-1", title: "Task", isTaskTopic: true }];
    state.msgCache["task-1"] = {
      hasMore: false,
      messages: [{ role: "user", origin: "system", toolEvents: new Array(200).fill({ tool: "shell", ok: true }) }],
    };
    onTaskToolStart({ sessionId: "s1", topicId: "task-1", taskId: 1, runId: "2:1", seq: 1, callId: "c-new", tool: "shell", startedAt: Date.now(), argsSummary: "cmd" });
    onTaskToolEnd({ sessionId: "s1", topicId: "task-1", taskId: 1, runId: "2:1", seq: 2, callId: "c-new", tool: "shell", ok: true, outputPreview: "done", durationMs: 1 });
    expect(state.taskLive["task-1"].dom.toolNodeByCallId["c-new"]).toBeDefined();
  });

  test("task live updates are incremental and preserve expanded card + node identity", async () => {
    const h = createHarness();
    const { state, onTaskToolStart, onTaskStreamDelta, taskLiveToggleToolCard } = h.app;
    state.currentSessionId = "s1";
    state.viewTopic.s1 = "task-1";
    state.topics.s1 = [{ id: "task-1", title: "Task", isTaskTopic: true }];
    onTaskToolStart({ sessionId: "s1", topicId: "task-1", taskId: 1, runId: "1:1", seq: 1, callId: "c1", tool: "shell", startedAt: Date.now(), argsSummary: "cmd" });
    const card1 = state.taskLive["task-1"].dom.toolNodeByCallId.c1;
    taskLiveToggleToolCard({ parentElement: card1 });
    expect(String(card1.className)).toContain("open");
    onTaskStreamDelta({ sessionId: "s1", topicId: "task-1", taskId: 1, runId: "1:1", seq: 2, text: "delta" });
    const card2 = state.taskLive["task-1"].dom.toolNodeByCallId.c1;
    expect(card2).toBe(card1);
    expect(String(card2.className)).toContain("open");
  });

  test("thinking indicator follows phase even when text exists", async () => {
    const h = createHarness();
    const { state, onTaskStreamDelta, onTaskPhase } = h.app;
    state.currentSessionId = "s1";
    state.viewTopic.s1 = "task-1";
    state.topics.s1 = [{ id: "task-1", title: "Task", isTaskTopic: true }];
    onTaskStreamDelta({ sessionId: "s1", topicId: "task-1", taskId: 1, runId: "1:1", seq: 1, text: "output" });
    onTaskPhase({ sessionId: "s1", topicId: "task-1", taskId: 1, runId: "1:1", seq: 2, phase: "thinking", startedAt: Date.now() - 3000 });
    const phaseEl = state.taskLive["task-1"].dom.phaseEl;
    expect(phaseEl.style.display).not.toBe("none");
    expect(String(state.taskLive["task-1"].dom.phaseTextEl.textContent)).toContain("task.liveThinking");
  });
});

describe("opening a topic switches the chat pane immediately", () => {
  function openSetup() {
    const h = createHarness();
    const { state } = h.app;
    state.currentSessionId = "s1";
    state.viewTopic.s1 = "main";
    state.topics.s1 = [
      { id: "main", title: "Main", isTaskTopic: false },
      { id: "task-1", title: "Task", isTaskTopic: true },
    ];
    h.app.setRenderMessage((m: { content: string }) => "<div class='msg'>" + m.content + "</div>");
    h.getEl("streamInner").innerHTML = "OLD MAIN CHAT";
    return h;
  }
  const page = (content: string) => makeJsonResponse({
    messages: [{ id: 1, role: "user", content, createdAt: "2027-01-01T00:00:00.000Z" }],
    hasMore: false,
    live: null,
  });

  test("old chat is replaced before the history response arrives", async () => {
    const h = openSetup();
    const pending = makeDeferred<unknown>();
    h.setFetch(async () => pending.promise);
    const opening = h.app.selectTopic("task-1", { forceHistory: true });
    expect(h.getEl("streamInner").innerHTML).not.toContain("OLD MAIN CHAT");
    expect(h.getEl("streamInner").innerHTML).toContain("empty.loadingTopic");
    pending.resolve(page("task prompt"));
    await opening;
    expect(h.getEl("streamInner").innerHTML).toContain("task prompt");
  });

  test("cached history shows at once while the refresh is pending", async () => {
    const h = openSetup();
    h.app.state.msgCache["task-1"] = {
      messages: [{ id: 1, role: "user", content: "cached prompt", createdAt: "2027-01-01T00:00:00.000Z" }],
      hasMore: false,
    };
    const pending = makeDeferred<unknown>();
    h.setFetch(async () => pending.promise);
    const opening = h.app.selectTopic("task-1", { forceHistory: true });
    expect(h.getEl("streamInner").innerHTML).toContain("cached prompt");
    pending.resolve(page("fresh prompt"));
    await opening;
    expect(h.getEl("streamInner").innerHTML).toContain("fresh prompt");
  });

  test("a failed load shows an error with retry, not the old chat", async () => {
    const h = openSetup();
    h.setFetch(async () => { throw new Error("offline"); });
    await h.app.selectTopic("task-1", { forceHistory: true });
    const html = h.getEl("streamInner").innerHTML;
    expect(html).not.toContain("OLD MAIN CHAT");
    expect(html).toContain("empty.loadFailed");
    expect(html).toContain("loadMessages('task-1')");
  });

  test("a slow response for a topic already left does not overwrite the current one", async () => {
    const h = openSetup();
    const slow = makeDeferred<unknown>();
    h.setFetch(async (path: string) => path.includes("task-1") ? slow.promise : page("main prompt"));
    const first = h.app.selectTopic("task-1", { forceHistory: true });
    await h.app.selectTopic("main", { forceHistory: true });
    slow.resolve(page("task prompt"));
    await first;
    expect(h.getEl("streamInner").innerHTML).toContain("main prompt");
    expect(h.getEl("streamInner").innerHTML).not.toContain("task prompt");
  });
});
