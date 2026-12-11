// Bot threads: the " [bot: <slug>]" title t3ctl new sends, the bot-sends ledger, and t3listen's per-turn auto-settle.
// Live tests run the real t3ctl and t3listen against the stand-in T3 server (tests/fake-t3.js) and check what T3 receives.
const fs = require("fs"), os = require("os"), path = require("path"), cp = require("child_process");
const SENDS = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "t3-bot-sends-")), "bot-sends.json");
process.env.T3TOTS_BOT_SENDS = SENDS; // before the tools load: t3ctl, t3listen and every child they start use this ledger
const test = require("node:test");
const assert = require("node:assert/strict");
const c = require(path.join(__dirname, "..", "tools", "t3ctl"));
const l = require(path.join(__dirname, "..", "tools", "t3listen"));
const { startFake, sleep } = require("./fake-t3");
const TOOLS = path.join(__dirname, "..", "tools");
const ledger = () => { try { return JSON.parse(fs.readFileSync(SENDS, "utf8")); } catch { return {}; } };

// ---------- t3ctl: slug and title ----------
test("slug: --bot wins and is normalized to lowercase a-z, 0-9 and -", () => {
  assert.equal(c.resolveBotSlug("Goku", "/x/t3-tots"), "goku");
  assert.equal(c.resolveBotSlug("My Bot_2!", "/x/t3-tots"), "my-bot-2");
  assert.equal(c.resolveBotSlug("--a--b--", "/x/t3-tots"), "a-b");
  assert.throws(() => c.resolveBotSlug("!!!", "/x/t3-tots"), /USAGE: --bot/);
});
test("slug: without --bot, a bot-name file next to t3ctl, else the folder name; t3-cockpit gets none", () => {
  const none = () => { throw Object.assign(new Error("no file"), { code: "ENOENT" }); };
  assert.equal(c.resolveBotSlug(undefined, "/home/u/t3-goku", () => " Goku\n"), "goku", "bot-name file");
  assert.equal(c.resolveBotSlug(undefined, "/home/u/t3-tots", () => "vegeta"), "vegeta", "bot-name beats the folder name");
  assert.equal(c.resolveBotSlug(undefined, "/home/u/t3-goku", () => "  \n"), "goku", "an empty bot-name file falls back to the folder");
  assert.equal(c.resolveBotSlug(undefined, "/home/u/t3-tots", none), "t3-tots");
  assert.equal(c.resolveBotSlug(undefined, "/home/u/t3-goku", none), "goku");
  assert.equal(c.resolveBotSlug(undefined, "/home/u/T3-Piccolo", none), "piccolo");
  assert.equal(c.resolveBotSlug(undefined, "/home/u/t3-cockpit", none), null, "Cockpit is excluded");
  assert.equal(c.resolveBotSlug(undefined, "/repo/tools", none), null, "a folder that is no bot's gets no suffix");
});
test("title: the suffix is added once, a leftover Grok: prefix is dropped, and T3 is told not to generate a title", () => {
  assert.deepEqual(c.threadTitle("Fix nginx config", "p", "goku"), { title: "Fix nginx config [bot: goku]", generateTitle: false });
  assert.deepEqual(c.threadTitle("Grok: Deploy v1.5", "p", "t3-tots"), { title: "Deploy v1.5 [bot: t3-tots]", generateTitle: false });
  assert.deepEqual(c.threadTitle("grok:  Deploy v1.5", "p", "t3-tots"), { title: "Deploy v1.5 [bot: t3-tots]", generateTitle: false });
  assert.equal(c.threadTitle("Deploy v1.5 [bot: t3-tots]", "p", "t3-tots").title, "Deploy v1.5 [bot: t3-tots]", "no second suffix");
  assert.equal(c.threadTitle("Deploy [BOT:  other-bot]", "p", "goku").title, "Deploy [BOT:  other-bot]", "any slug already there counts");
});
test("title: without --title it comes from the prompt's first non-empty line, about 60 characters, with the suffix", () => {
  assert.equal(c.threadTitle("", "\n\n  # Fix the nginx config  \nmore", "goku").title, "Fix the nginx config [bot: goku]");
  assert.equal(c.threadTitle("", "Grok: check the backups\n", "goku").title, "check the backups [bot: goku]");
  const long = "Rotate every key in the vault and then update each service that reads them, one by one";
  const t = c.threadTitle("", long, "goku").title;
  assert.match(t, / \[bot: goku\]$/); const base = t.replace(/ \[bot: goku\]$/, "");
  assert.ok(base.length <= 60 && long.startsWith(base) && !base.endsWith(" "), base);
  assert.equal(c.deriveTitle("- item one"), "item one");
});
test("title: no slug or slug cockpit keeps the old behaviour (prompt start, T3 may generate a title)", () => {
  assert.deepEqual(c.threadTitle("", "Grok: hello there", null), { title: "Grok: hello there", generateTitle: true });
  assert.deepEqual(c.threadTitle("Grok: x", "p", "cockpit"), { title: "Grok: x", generateTitle: false });
});
test("ledger: a recorded send is kept by short hash; entries older than 30 days are dropped", () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "t3-ledger-")), "sub", "bot-sends.json"), now = Date.parse("2026-12-11T00:00:00Z");
  c.recordBotSend("old", f, now - 31 * 864e5); c.recordBotSend("new", f, now);
  const m = JSON.parse(fs.readFileSync(f, "utf8"));
  assert.deepEqual(Object.keys(m), [c.sendKey("new")]); assert.equal(c.sendKey("new"), l.sendKey("new"), "t3ctl and t3listen key the same way");
});

// ---------- t3ctl live: what T3 receives ----------
function t3ctlIn(f, folder) { // a tools folder named `folder` holding t3ctl and the fake's token
  const dir = path.join(f.dir, folder); fs.mkdirSync(dir, { recursive: true });
  for (const n of ["t3ctl", "thread-match.js"]) fs.copyFileSync(path.join(TOOLS, n), path.join(dir, n));
  fs.copyFileSync(path.join(f.dir, "token"), path.join(dir, "token"));
  return (args) => new Promise((resolve) => {
    const ch = cp.spawn(process.execPath, [path.join(dir, "t3ctl"), ...args], { env: { ...process.env, T3_HOME: f.t3Home }, stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; ch.stdout.on("data", (d) => (out += d)); ch.stderr.on("data", (d) => (out += d)); ch.on("exit", (status) => resolve({ status, out }));
  });
}
const launches = (f) => f.commands.filter((x) => x.tag === "orchestration.launchThread").map((x) => x.payload);
test("live new: --bot and the folder name put the suffix in the title T3 gets, and the opening message is in the ledger", async () => {
  const f = await startFake();
  try {
    const goku = t3ctlIn(f, "t3-goku"), cockpit = t3ctlIn(f, "t3-cockpit");
    let r = await goku(["new", "--project", "p1", "--model", "claude-x", "--prompt", "Grok: fix nginx config\nthen reload"]);
    assert.equal(r.status, 0, r.out);
    r = await goku(["new", "--project", "p1", "--model", "claude-x", "--title", "Deploy v1.5", "--bot", "T3-Tots", "--prompt", "go"]);
    assert.equal(r.status, 0, r.out);
    r = await cockpit(["new", "--project", "p1", "--model", "claude-x", "--prompt", "look at the cluster"]);
    assert.equal(r.status, 0, r.out);
    const [a, b, k] = launches(f);
    assert.deepEqual([a.title, a.generateTitle], ["fix nginx config [bot: goku]", false]);
    assert.deepEqual([b.title, b.generateTitle], ["Deploy v1.5 [bot: t3-tots]", false]);
    assert.deepEqual([k.title, k.generateTitle], ["look at the cluster", true], "Cockpit: no suffix, as before");
    for (const x of [a, b, k]) assert.ok(ledger()[l.sendKey(x.initialMessage.messageId)], "every opening message t3ctl sent is in the ledger");
  } finally { await f.close(); }
});
test("live send: a follow-up t3ctl sends is in the ledger", async () => {
  const f = await startFake();
  try {
    f.setThread({ id: "thread:project:p1:s1", title: "Fix it [bot: goku]", status: "idle", activeRunId: null }, { runs: [], turnItems: [] });
    const r = await t3ctlIn(f, "t3-goku")(["send", "--thread", "thread:project:p1:s1", "--prompt", "and the tests", "--no-verify"]);
    assert.equal(r.status, 0, r.out);
    const sent = f.commands.find((x) => x.payload && x.payload.type === "message.dispatch").payload;
    assert.ok(ledger()[l.sendKey(sent.messageId)]);
  } finally { await f.close(); }
});

// ---------- t3listen: the decision ----------
const T = (x = {}) => ({ id: "th", title: "Fix nginx [bot: goku]", status: "idle", activeRunId: null, projectId: "p1", ...x });
const opening = { id: "m0", role: "user", createdBy: "user", creationSource: "web", createdAt: "2026-12-11T10:00:00Z" };
const P = (x = {}) => ({ thread: {}, runs: [{ id: "r1", ordinal: 1, status: "completed", startedAt: "2026-12-11T10:00:01Z" }], runtimeRequests: [], messages: [opening], ...x });
const EXCLUDE = ["ops_team_platform", "cluster-gitops"];
const decide = (o = {}) => l.autoSettleDecision({ t: T(o.t), p: o.p === undefined ? P() : o.p, runId: "runId" in o ? o.runId : "r1", project: o.project || { title: "homelab" }, exclude: EXCLUDE, takenOver: o.takenOver, botSends: o.botSends || {} });
const run = (status, extra = {}) => P({ runs: [{ id: "r1", ordinal: 1, status, startedAt: "2026-12-11T10:00:01Z" }], ...extra });

test("decide: a bot thread whose turn completed with nothing left open is settled", () => {
  assert.deepEqual(decide(), { slug: "goku", settle: true, reason: "turn completed", takeover: false });
  assert.equal(decide({ runId: null }).settle, true, "no run id: the newest ended run counts");
  assert.equal(l.autoSettleDecision({ t: T({ title: "Plain thread" }), p: P(), runId: "r1", project: {}, botSends: {} }), null, "not a bot thread: nothing to decide");
  assert.equal(decide({ t: { title: "x [bot: goku] more" } }), null, "the suffix must end the title");
});
test("decide: only a completed run; failed, error, cancelled, interrupted and usage-limit stops stay unsettled", () => {
  for (const st of ["failed", "error", "cancelled", "interrupted"]) { const d = decide({ p: run(st) }); assert.equal(d.settle, false, st); assert.match(d.reason, new RegExp(st)); }
  assert.equal(decide({ p: run("failed"), t: { status: "failed", lastErrorClass: "usage_limit" } }).settle, false, "usage limit");
  assert.equal(decide({ runId: "gone" }).settle, false, "the run that ended isn't in the thread data");
});
test("decide: open requests, waiting, a running or queued turn, archived and already settled are all skipped", () => {
  const cases = [
    [{ p: P({ runtimeRequests: [{ id: "q", status: "pending", kind: "user_input" }] }) }, /question or approval/],
    [{ t: { pendingRuntimeRequest: { id: "q" } } }, /question or approval/],
    [{ t: { status: "waiting" } }, /waiting/],
    [{ t: { activeRunId: "r2" } }, /another turn/],
    [{ t: { status: "queued" } }, /queued/],
    [{ p: P({ runs: [...P().runs, { id: "r2", status: "queued" }] }) }, /queued/],
    [{ t: { archivedAt: "2026-12-11T11:00:00Z" } }, /archived/],
    [{ p: P({ thread: { archivedAt: "2026-12-11T11:00:00Z" } }) }, /archived/],
    [{ t: { settledAt: "2026-12-11T11:00:00Z", settledOverride: null } }, /already settled/],
    [{ t: { settledOverride: "settled" } }, /already settled/],
  ];
  for (const [o, why] of cases) { const d = decide(o); assert.equal(d.settle, false, JSON.stringify(o)); assert.match(d.reason, why); }
  assert.equal(decide({ t: { settledAt: "2026-12-11T11:00:00Z", settledOverride: "unsettled" } }).settle, true, "unsettled by the user since: settle again");
  assert.equal(decide({ p: P({ runtimeRequests: [{ id: "q", status: "resolved" }] }) }).settle, true, "a closed request doesn't block");
});
test("decide: Cockpit is never settled, by slug or by an excluded project's title, slug or folder", () => {
  assert.match(decide({ t: { title: "x [bot: Cockpit]" } }).reason, /Cockpit thread/);
  for (const project of [{ title: "ops_team_platform" }, { title: "Ops Team Platform" }, { title: "Platform", slug: "cluster-gitops" }, { title: "GitOps", workspaceRoot: "/Users/u/src/Cluster-GitOps/" }, { workspaceRoot: "C:\\src\\ops_team_platform" }])
    assert.match(decide({ project }).reason, /is excluded/, JSON.stringify(project));
  assert.equal(decide({ project: { title: "cluster-gitops-notes" } }).settle, true, "only those projects, not every name that contains them");
  assert.equal(l.autoSettleDecision({ t: T(), p: P(), runId: "r1", project: { title: "ops_team_platform" }, botSends: {} }).settle, true, "no exclude list: no project is excluded");
});
test("decide: a user message after the opening prompt that no bot sent is a takeover; MCP and ledger sends are not", () => {
  const later = (x) => ({ id: "m1", role: "user", createdAt: "2026-12-11T10:05:00Z", ...x });
  const withMsg = (m) => P({ messages: [later(m), opening] }); // out of order on purpose: sorted by time
  let d = decide({ p: withMsg({ createdBy: "user", creationSource: "web" }) });
  assert.deepEqual([d.settle, d.takeover], [false, true]); assert.match(d.reason, /replied/);
  assert.equal(decide({ p: withMsg({ createdBy: "user", creationSource: "mobile" }) }).takeover, true, "from the phone too");
  assert.equal(decide({ p: withMsg({ createdBy: "user", creationSource: "web" }), botSends: { [l.sendKey("m1")]: "2026-12-11T10:05:00Z" } }).settle, true, "t3ctl send: in the ledger");
  assert.equal(decide({ p: withMsg({ createdBy: "agent", creationSource: "mcp" }) }).settle, true, "an MCP send from a bot");
  assert.equal(decide({ p: withMsg({ createdBy: "agent", creationSource: "server" }) }).settle, true, "T3's own notes");
  assert.equal(decide({ p: P({ messages: [opening, { id: "a", role: "assistant", createdBy: "agent" }] }) }).settle, true, "the opening prompt is never a reply");
  d = decide({ takenOver: "2026-12-10T09:00:00Z" });
  assert.deepEqual([d.settle, d.takeover], [false, false]); assert.match(d.reason, /took this thread over/);
});

// ---------- t3listen live ----------
const PROJ = (runStatus, messages = [opening]) => ({ runs: [{ id: "b1", ordinal: 1, status: runStatus, startedAt: "2026-12-11T10:00:01Z", completedAt: new Date().toISOString() }], runtimeRequests: [], turnItems: [], messages });
const busyBot = (title = "Fix nginx [bot: goku]", projectId = "p1") => ({ id: "thread:project:p1:b", title, status: "running", activeRunId: "b1", latestRunId: "b1", projectId });
const idleBot = (title = "Fix nginx [bot: goku]", projectId = "p1", x = {}) => ({ ...busyBot(title, projectId), status: "idle", activeRunId: null, ...x });
const settles = (f) => f.commands.filter((x) => x.payload && x.payload.type === "thread.settle");
const archives = (f) => f.commands.filter((x) => x.payload && /archive/.test(String(x.payload.type)));
async function turn(f, status, { title, projectId, messages, runId = "b1" } = {}) {
  const b = { ...busyBot(title, projectId), activeRunId: runId, latestRunId: runId };
  f.update(b, { ...PROJ("running"), runs: [{ id: runId, status: "running", startedAt: new Date().toISOString() }] }); await sleep(200);
  const p = PROJ(status, messages); p.runs[0].id = runId;
  f.update({ ...idleBot(title, projectId), latestRunId: runId, ...(status === "completed" ? {} : { status: "failed" }) }, p);
}

test("live: a completed bot turn gets thread.settle (and never an archive); listen.log says so", async () => {
  const f = await startFake(); f.start();
  try {
    await f.waitFor(() => /watching/.test(f.out), 8000, "start");
    await turn(f, "completed");
    await f.waitFor(() => settles(f).length === 1, 8000, "thread.settle");
    assert.equal(settles(f)[0].payload.threadId, "thread:project:p1:b");
    await f.waitFor(() => /auto-settled "Fix nginx \[bot: goku\]" \(bot: goku\) run .*: turn completed/.test(f.out), 4000, "log line");
    assert.equal(archives(f).length, 0);
  } finally { await f.close(); }
});
test("live: failed turns, plain threads and Cockpit threads are not settled; each bot skip is logged with its reason", async () => {
  const f = await startFake(); f.start();
  try {
    await f.waitFor(() => /watching/.test(f.out), 8000, "start");
    await turn(f, "failed");
    await f.waitFor(() => /auto-settle skipped "Fix nginx \[bot: goku\]".*: the turn ended failed/.test(f.out), 8000, "failed skip");
    await turn(f, "completed", { title: "Look [bot: cockpit]", runId: "b2" });
    await f.waitFor(() => /auto-settle skipped "Look \[bot: cockpit\]".*Cockpit thread/.test(f.out), 8000, "cockpit skip");
    fs.writeFileSync(path.join(f.dir, "autosettle.json"), JSON.stringify({ excludeProjects: ["ops_team_platform"] }));
    Object.assign(f.projects.find((x) => x.id === "p2"), { title: "Ops Team Platform", workspaceRoot: "/src/platform" }); // renamed in T3
    f.push([{ kind: "project.updated", project: f.projects.find((x) => x.id === "p2") }]);
    await turn(f, "completed", { projectId: "p2", runId: "b3" });
    await f.waitFor(() => /auto-settle skipped .*project Ops Team Platform is excluded/.test(f.out), 8000, "excluded project skip");
    await turn(f, "completed", { title: "Plain thread", runId: "b4" });
    await f.waitFor(() => f.posts.some((e) => e.runId === "b4"), 8000, "plain thread's finish");
    await sleep(300);
    assert.equal(settles(f).length, 0); assert.equal(archives(f).length, 0);
    assert.ok(!/auto-settle.*Plain thread/.test(f.out), "a thread without the suffix isn't the feature's business");
  } finally { await f.close(); }
});
test("live: once the user replies, the thread is never auto-settled again, also after a restart", async () => {
  const f = await startFake(); f.start();
  try {
    await f.waitFor(() => /watching/.test(f.out), 8000, "start");
    const mine = { id: "u1", role: "user", createdBy: "user", creationSource: "web", createdAt: "2026-12-11T10:09:00Z" };
    await turn(f, "completed", { messages: [opening, mine] });
    await f.waitFor(() => /auto-settle skipped .*the user replied/.test(f.out), 8000, "takeover");
    await f.waitFor(() => (f.state() || {}).botTakeover && f.state().botTakeover["thread:project:p1:b"], 4000, "takeover saved");
    await f.stop(); f.start(); await f.waitFor(() => f.count(/watching/) >= 2, 8000, "restart");
    await turn(f, "completed", { runId: "b5" }); // no user reply in this read: the saved takeover still holds
    await f.waitFor(() => /auto-settle skipped .*run .*: the user took this thread over/.test(f.out), 8000, "still taken over");
    assert.equal(settles(f).length, 0);
  } finally { await f.close(); }
});
test("live: a follow-up t3ctl sent (in the ledger) is no takeover", async () => {
  const f = await startFake(); f.start();
  try {
    await f.waitFor(() => /watching/.test(f.out), 8000, "start");
    c.recordBotSend("bot-follow-up", SENDS);
    await turn(f, "completed", { messages: [opening, { id: "bot-follow-up", role: "user", createdBy: "user", creationSource: "web", createdAt: "2026-12-11T10:09:00Z" }] });
    await f.waitFor(() => settles(f).length === 1, 8000, "thread.settle");
  } finally { await f.close(); }
});
