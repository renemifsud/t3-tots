// t3say: a thread's own message to one bot, through the running listener. The thread side never holds the webhook URL or key.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), cp = require("child_process");
const l = require(path.join(__dirname, "..", "tools", "t3listen"));
const { startFake } = require("./fake-t3");

const KEY = "Bearer t3say-fixture-key-0123456789abcdef", URL_ = "https://hooks.example.test/site-secret-path";
const conf = (say) => ({ url: "https://hooks.example.test/main-secret-path", headers: { Authorization: KEY }, machine: "m",
  routing: { bots: { site: { url: URL_, headers: { Authorization: KEY } } } }, say: l.compileSay(say) });
const thread = (over = {}) => async () => ({ title: "Fix it", projectId: "p1", project: "proj", running: true, ...over });
const okSend = (sent) => async (e, o) => { sent.push({ e, url: o.config.url, headers: o.config.headers }); return { ok: true, status: 200 }; };
const req = (over = {}) => ({ bot: "site", text: "hello", threadId: "T1", ...over });

test("say config: defaults, limits and mistakes are named without a URL or key", () => {
  const d = l.compileSay();
  assert.deepEqual(d, { projects: {}, requireRunning: true, maxChars: 2000, perThreadPerMinute: 3, perThreadPerHour: 20, machinePerMinute: 10 });
  assert.deepEqual(l.compileSay({ projects: { p1: "site" }, maxChars: 50 }).projects, { p1: ["site"] });
  for (const [bad, re] of [[[], /must be an object/], [{ url: URL_ }, /say has "url"/], [{ maxChars: 0 }, /maxChars must be a whole number/],
    [{ maxChars: 1e9 }, /from 1 to 20000/], [{ projects: { p1: ["../x"] } }, /list bot names/], [{ projects: [] }, /map project ids/], [{ requireRunning: "no" }, /true or false/]])
    assert.throws(() => l.compileSay(bad), (err) => re.test(err.message) && !/secret-path/.test(err.message), JSON.stringify(bad));
});

test("say: an allowed running thread sends one event; the URL and key go only to the POST", async () => {
  const sent = [], r = await l.sayHandle(req(), { config: conf({ projects: { p1: ["site"] } }), threadInfo: thread(), limiter: l.sayLimiter(), send: okSend(sent), now: () => Date.parse("2026-12-10T10:00:00Z") });
  assert.equal(r.ok, true); assert.equal(r.code, "SENT");
  const { e, url, headers } = sent[0];
  assert.equal(url, URL_); assert.equal(headers.Authorization, KEY);
  assert.deepEqual({ ...e, eventId: undefined }, { event: "thread.message", kind: "message", machine: "m", threadId: "T1", title: "Fix it", project: "proj", projectId: "p1",
    bot: "site", message: "hello", text: 'T3 message from "Fix it" (proj) on m:\nhello', sentAt: "2026-12-10T10:00:00.000Z", eventId: undefined });
  assert.match(e.eventId, /^[0-9a-f]{16}$/);
  assert.doesNotMatch(JSON.stringify(r) + JSON.stringify(e), /secret-path|fixture-key/);
});

test("say: every refusal is a code and plain words, and nothing is posted", async () => {
  const c = conf({ projects: { p1: ["site"] }, maxChars: 10 }), cases = [
    [req({ bot: "../x" }), {}, "BAD_BOT"], [req({ threadId: "" }), {}, "NO_THREAD"], [req({ text: "  " }), {}, "EMPTY"],
    [req({ text: "x".repeat(11) }), {}, "TOO_LONG"], [req({ bot: "vegeta" }), {}, "NO_SUCH_BOT"], [req({ bot: "main" }), {}, "NOT_ALLOWED"],
    [req(), { threadInfo: async () => null }, "NO_THREAD"], [req(), { threadInfo: async () => { throw new Error("down"); } }, "T3_NOT_REACHABLE"],
    [req(), { threadInfo: thread({ running: false }) }, "NOT_RUNNING"], [req(), { threadInfo: thread({ projectId: "p2", project: "other" }) }, "NOT_ALLOWED"], [[1], {}, "BAD_REQUEST"]];
  for (const [r0, over, code] of cases) {
    const sent = [], r = await l.sayHandle(r0, { config: c, threadInfo: thread(), limiter: l.sayLimiter(), send: okSend(sent), ...over });
    assert.equal(r.code, code, JSON.stringify(r0)); assert.equal(r.ok, false); assert.equal(sent.length, 0, code);
    assert.doesNotMatch(JSON.stringify(r), /secret-path|fixture-key/, code);
  }
  const r = await l.sayHandle(req(), { config: conf({ projects: { p1: ["site"] }, requireRunning: false }), threadInfo: thread({ running: false }), limiter: l.sayLimiter(), send: okSend([]) });
  assert.equal(r.code, "SENT", "requireRunning: false lets an idle thread send");
});

test("say: rate limits per thread and per computer; a refused or failed POST still counts and its body is never returned", async () => {
  let t = 0; const lim = l.sayLimiter(() => t), c = conf({ projects: { p1: ["site"] }, perThreadPerMinute: 2, perThreadPerHour: 3, machinePerMinute: 4 });
  const send = async () => ({ ok: false, status: 401, body: "denied, your key is Bearer t3say-fixture-key-0123456789abcdef" });
  const go = (threadId) => l.sayHandle(req({ threadId }), { config: c, threadInfo: thread(), limiter: lim, send });
  const a = await go("A"); assert.equal(a.code, "WEBHOOK_REJECTED"); assert.match(a.message, /HTTP 401 \(its key may be wrong/); assert.doesNotMatch(JSON.stringify(a), /fixture-key|denied/);
  await go("A"); assert.match((await go("A")).message, /2 messages a minute from one thread/);
  t += 61e3; await go("A"); assert.match((await go("A")).message, /3 messages an hour from one thread/);
  await go("B"); await go("C"); await go("D"); assert.match((await go("E")).message, /4 messages a minute from this computer/, "A once in this minute, then B, C and D");
  const down = await l.sayHandle(req({ threadId: "E" }), { config: c, threadInfo: thread(), limiter: l.sayLimiter(), send: async () => ({ ok: false, status: 0, body: "ECONNREFUSED" }) });
  assert.equal(down.code, "WEBHOOK_UNREACHABLE"); assert.match(down.message, /ECONNREFUSED\); not sent again/);
});

test("say lines: off by default, and the allowlist by project title", () => {
  assert.match(l.sayLines({}).join("\n"), /^t3say: off/);
  const s = l.sayLines({ say: { projects: { p1: ["site", "main"] } } }, [{ id: "p1", title: "proj" }]).join("\n");
  assert.match(s, /up to 2000 characters/); assert.match(s, /proj -> site, main/);
  assert.match(l.sayLines({ say: { nope: 1 } }).join("\n"), /invalid, the listener won't start/);
});

const live = process.platform === "win32" ? test.skip : test;
live("t3say, live: CLI allowlist, a real send through say.sock, refusals, and no URL or key in any output or log", async () => {
  const f = await startFake();
  try {
    fs.copyFileSync(path.join(__dirname, "..", "tools", "t3say"), path.join(f.dir, "t3say"));
    const site = await f.addHook();
    f.writeConfig({ headers: { Authorization: KEY }, bots: { site: { url: site.url, headers: { Authorization: KEY }, only: [{ events: ["failed"] }] } } });
    const say = (args, threadId, input) => new Promise((resolve) => {
      const c = cp.spawn(process.execPath, [path.join(f.dir, "t3say"), ...args], { env: { PATH: process.env.PATH, ...(threadId ? { T3CODE_THREAD_ID: threadId } : {}) } });
      let out = ""; c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (out += d)); c.stdin.end(input || "");
      c.on("exit", (code) => resolve({ code, out }));
    });
    const outs = [];
    const expect = async (args, threadId, code, re, input) => { const r = await say(args, threadId, input); outs.push(r.out); assert.equal(r.code, code, r.out); assert.match(r.out, re); return r; };

    await expect(["--bot", "site", "hi"], "T1", 1, /^LISTENER_OFF: no say\.sock/);
    let r = await f.cli(["say", "allow", "site", "--project", "proj"]); outs.push(r.stdout + r.stderr);
    assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /proj -> site/);
    r = await f.cli(["say", "allow", "vegeta", "--project", "proj"]); assert.match(r.stderr, /^NOT_FOUND: no bot called "vegeta"/);

    f.setThread({ id: "T1", title: "Fix it", status: "running", activeRunId: "r1", projectId: "p1" }, { runs: [], turnItems: [] });
    f.setThread({ id: "T2", title: "Idle", status: "idle", activeRunId: null, projectId: "p1" }, { runs: [], turnItems: [] });
    f.setThread({ id: "T3", title: "Other", status: "running", activeRunId: "r3", projectId: "p2" }, { runs: [], turnItems: [] });
    f.start(); await f.waitFor(() => /t3say: threads can message/.test(f.out), 8000, "say.sock");
    assert.equal(fs.statSync(path.join(f.dir, "say.sock")).mode & 0o777, 0o600, "only this user can connect");

    await expect(["--bot", "site", "hello site"], "T1", 0, /^OK: sent to "site" \(HTTP 200\) \[[0-9a-f]{16}\]/);
    await expect(["--bot", "site"], "T1", 0, /^OK/, "from stdin\n");
    assert.deepEqual(site.posts.map((e) => [e.event, e.kind, e.threadId, e.title, e.project, e.projectId, e.message]),
      [["thread.message", "message", "T1", "Fix it", "proj", "p1", "hello site"], ["thread.message", "message", "T1", "Fix it", "proj", "p1", "from stdin"]]);
    assert.deepEqual(site.auth, [KEY, KEY], "the key goes only on the wire");
    assert.equal(f.posts.length, 0, "the main bot gets nothing");

    await expect(["--bot", "site", "three"], "T1", 0, /^OK/);
    await expect(["--bot", "site", "four"], "T1", 1, /^RATE_LIMITED: limit reached: 3 messages a minute from one thread/);
    await expect(["--bot", "main", "hi"], "T3", 1, /^NOT_ALLOWED: threads in project "other" may not message "main"/);
    await expect(["--bot", "site", "hi"], "T2", 1, /^NOT_RUNNING/);
    await expect(["--bot", "site", "hi"], "nope", 1, /^NO_THREAD: T3 has no thread/);
    await expect(["--bot", "site", "hi"], "", 1, /^NO_THREAD: T3CODE_THREAD_ID is not set/);
    await expect(["hi"], "T1", 2, /^USAGE/);

    r = await f.cli(["status"]); assert.match(r.stdout, /t3say: up to 2000 characters/);
    r = await f.cli(["say", "deny", "site", "--project", "p1"]); assert.match(r.stdout, /^t3say: off/);
    await f.waitFor(() => /t3say allowlist reloaded/.test(f.out), 8000, "reload");
    await expect(["--bot", "site", "again"], "T3", 1, /^NOT_ALLOWED/);
    await f.cli(["say", "allow", "site", "--project", "proj"]); await f.cli(["bot", "remove", "site"]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, "listen.json"), "utf8")).say.projects.p1, undefined, "a removed bot keeps no grant");

    const seen = outs.join("\n") + f.out;
    assert.doesNotMatch(seen, /fixture-key|127\.0\.0\.1:\d+\/hook/, "no key or webhook URL in t3say's output, the CLI or the log");
    assert.doesNotMatch(f.out, /hello site|from stdin/, "the log has no message text");
    await f.stop(); assert.equal(fs.existsSync(path.join(f.dir, "say.sock")), false, "the socket goes with the listener");
  } finally { await f.close(); }
});
