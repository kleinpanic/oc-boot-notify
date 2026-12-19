// Tests for the boot-notify hook. Nothing here talks to a real gateway:
// `openclaw` and `oc-tasks` are replaced by fake executables on PATH that
// record their arguments, and HOME points at a temporary directory.
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "boot-notify-"));
const home = path.join(tmp, "home");
const bin = path.join(tmp, "bin");
const callLog = path.join(tmp, "calls.jsonl");
const savedEnv = { HOME: process.env.HOME, PATH: process.env.PATH };

const NOW = Date.now();
const HOUR = 3600 * 1000;

// Task fixtures returned by the fake oc-tasks, keyed by agent id.
const fixtures = {
  main: {
    in_progress: [
      { id: "aaaaaaaa-1111", title: "Hot task", phase: "build", description: "doing it", updatedAt: new Date(NOW - 10 * 60 * 1000).toISOString() },
      { id: "bbbbbbbb-2222", title: "Old task", phase: "plan", updatedAt: new Date(NOW - 30 * HOUR).toISOString() },
    ],
    ready: [{ id: "cccccccc-3333", title: "Check disks" }],
  },
  idle: { in_progress: [], ready: [] },
};

function writeExecutable(file, body) {
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
}

let handlerModule;

before(async () => {
  fs.mkdirSync(path.join(home, ".openclaw", "data"), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });

  fs.writeFileSync(
    path.join(home, ".openclaw", "data", "notify.json"),
    JSON.stringify({
      bootNotify: {
        agents: [
          {
            id: "main",
            name: "Main",
            fallbackSessionKey: "agent:main:fallback",
            humanChannel: { type: "discord", target: "channel:123" },
          },
          {
            id: "idle",
            name: "Idle",
            fallbackSessionKey: "agent:idle:fallback",
            humanChannel: { type: "slack", target: "channel:999" },
          },
        ],
      },
    })
  );

  const sessDir = path.join(home, ".openclaw", "agents", "main", "sessions");
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessDir, "sessions.json"),
    JSON.stringify({
      "agent:main:main": { updatedAt: NOW },
      "agent:main:cron:nightly": { updatedAt: NOW, abortedLastRun: true },
      "agent:main:telegram:direct:555": { updatedAt: NOW - HOUR },
      "agent:main:discord:channel:123": { updatedAt: NOW - 2 * HOUR, abortedLastRun: true },
    })
  );

  const logLine = `require("fs").appendFileSync(${JSON.stringify(callLog)}, JSON.stringify({ cmd: require("path").basename(process.argv[1]), args: process.argv.slice(2) }) + "\\n");`;
  writeExecutable(
    path.join(bin, "oc-tasks"),
    `${logLine}
const args = process.argv.slice(2);
const fixtures = ${JSON.stringify(fixtures)};
const agent = args[args.indexOf("--agent") + 1];
const status = args[args.indexOf("--status") + 1];
process.stdout.write(JSON.stringify((fixtures[agent] || {})[status] || []));`
  );
  writeExecutable(path.join(bin, "openclaw"), logLine);

  process.env.HOME = home;
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  // HOME must be set before import: the notify.json path is resolved at load.
  handlerModule = await import("../handler.js");
});

after(() => {
  process.env.HOME = savedEnv.HOME;
  process.env.PATH = savedEnv.PATH;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function readCalls() {
  if (!fs.existsSync(callLog)) return [];
  return fs.readFileSync(callLog, "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

async function runHandler(event) {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const done = handlerModule.default(event);
    // Let the handler reach its startup delay, then skip it.
    await new Promise((r) => setImmediate(r));
    mock.timers.tick(4000);
    await done;
  } finally {
    mock.timers.reset();
  }
}

test("ignores events other than gateway:startup", async () => {
  fs.rmSync(callLog, { force: true });
  await handlerModule.default({ type: "gateway", action: "shutdown" });
  await handlerModule.default({ type: "command", action: "startup" });
  assert.deepEqual(readCalls(), []);
});

test("resolveActiveSessionKey prefers the configured channel, then recent messaging, then fallback", () => {
  const { resolveActiveSessionKey } = handlerModule;
  assert.equal(
    resolveActiveSessionKey("main", "fb", { type: "discord", target: "channel:123" }),
    "agent:main:discord:channel:123"
  );
  assert.equal(
    resolveActiveSessionKey("main", "fb", { type: "discord", target: "channel:nomatch" }),
    "agent:main:telegram:direct:555"
  );
  assert.equal(resolveActiveSessionKey("nosuchagent", "fb", undefined), "fb");
});

test("getAbortedSessions skips cron sessions and flags the preferred channel", () => {
  const aborted = handlerModule.getAbortedSessions("main", { type: "discord", target: "channel:123" });
  assert.equal(aborted.length, 1);
  assert.equal(aborted[0].sessionKey, "agent:main:discord:channel:123");
  assert.equal(aborted[0].isPreferredChannel, true);
});

test("buildHumanMessage distinguishes hot, stale and nothing", () => {
  const { buildHumanMessage } = handlerModule;
  const agent = { name: "Main" };
  assert.match(buildHumanMessage(agent, [], [], []), /Nothing interrupted/);
  const stale = [{ id: "x", title: "T", hot: false, ageHours: null }];
  const msg = buildHumanMessage(agent, stale, [], []);
  assert.match(msg, /not active at restart/);
  assert.match(msg, /age unknown/);
  assert.doesNotMatch(msg, /Infinity/);
  assert.match(buildHumanMessage(agent, [{ title: "H", hot: true }], [], []), /Interrupted: "H"/);
});

test("buildAgentWakeupMessage tolerates tasks without an id", () => {
  const msg = handlerModule.buildAgentWakeupMessage("main", [{ title: "No id", phase: "p", hot: true }], [], []);
  assert.match(msg, /"No id"/);
});

test("startup notifies each agent and wakes only agents with work", async () => {
  fs.rmSync(callLog, { force: true });
  await runHandler({ type: "gateway", action: "startup" });

  const sends = readCalls().filter((c) => c.cmd === "openclaw");
  const human = sends.filter((c) => c.args[0] === "message");
  const wakeups = sends.filter((c) => c.args[0] === "gateway");

  assert.equal(human.length, 2);
  const mainHuman = human.find((c) => c.args.includes("discord"));
  assert.deepEqual(mainHuman.args.slice(0, 7), ["message", "send", "--channel", "discord", "--target", "channel:123", "--message"]);
  const text = mainHuman.args[7];
  assert.match(text, /session interrupted mid-turn/);
  assert.match(text, /Interrupted: "Hot task"/);
  assert.match(text, /Post-restart check required:\*\* "Check disks"/);

  const idleHuman = human.find((c) => c.args.includes("slack"));
  assert.match(idleHuman.args[7], /Idle back online\.\*\* Nothing interrupted/);

  assert.equal(wakeups.length, 1, "idle agent has no work, so no session wakeup");
  assert.deepEqual(wakeups[0].args.slice(0, 3), ["gateway", "call", "chat.send"]);
  const params = JSON.parse(wakeups[0].args[wakeups[0].args.indexOf("--params") + 1]);
  assert.equal(params.sessionKey, "agent:main:discord:channel:123");
  assert.match(params.idempotencyKey, /^boot-notify-main-\d+$/);
  assert.match(params.message, /Tasks interrupted by this restart/);
  assert.match(params.message, /oc-tasks show aaaaaaaa/);
  assert.match(params.message, /"Old task" \(~30h ago\)/);
  assert.match(params.message, /oc-tasks dispatch cccccccc/);
});
