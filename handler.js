import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

// ---------------------------------------------------------------------------
// Config — loaded from ~/.openclaw/data/notify.json (source of truth for all
// notification targets). Never hardcode channel IDs or session keys here.
// ---------------------------------------------------------------------------

const NOTIFY_CONFIG_PATH = path.join(os.homedir(), ".openclaw", "data", "notify.json");

function loadNotifyConfig() {
  try {
    const raw = fs.readFileSync(NOTIFY_CONFIG_PATH, "utf-8");
    return JSON.parse(raw);
  } catch (e) {
    console.error(`[boot-notify] Failed to load notify.json: ${e?.message || e}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Session key resolution — finds the most recently active non-cron session
// for an agent from sessions.json (a flat dict: { sessionKey: { updatedAt } }).
// Falls back to the configured fallbackSessionKey if resolution fails.
// ---------------------------------------------------------------------------

function resolveActiveSessionKey(agentId, fallbackKey) {
  const sessionsPath = path.join(
    os.homedir(), ".openclaw", "agents", agentId, "sessions", "sessions.json"
  );
  try {
    const raw = fs.readFileSync(sessionsPath, "utf-8");
    const data = JSON.parse(raw);

    // sessions.json is a flat dict { sessionKey: { updatedAt, ... } }
    // NOT { sessions: [...] } — filter cron/deleted sessions, sort by recency
    const entries = Object.entries(data)
      .filter(([k]) => !k.includes(":cron:") && !k.includes(".deleted"))
      .sort(([, a], [, b]) => ((b?.updatedAt) || 0) - ((a?.updatedAt) || 0));

    if (entries.length === 0) return fallbackKey;
    return entries[0][0];
  } catch {
    return fallbackKey;
  }
}

// ---------------------------------------------------------------------------
// Task queries — no stale filtering for boot-notify.
// If a task is in_progress, it was interrupted by the restart. Always surface it.
// ---------------------------------------------------------------------------

function getInProgressTasks(agentId) {
  try {
    const raw = execFileSync(
      "oc-tasks",
      ["list", "--agent", agentId, "--status", "in_progress", "--format", "json"],
      { timeout: 10000, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }
    ).trim();
    const tasks = JSON.parse(raw || "[]");
    return tasks.slice(0, 5).map(t => ({
      id: t.id,
      title: t.title || t.name || "unknown task",
      phase: t.phase || "unknown",
      description: (t.description || "").slice(0, 120),
    }));
  } catch (e) {
    console.error(`[boot-notify] getInProgressTasks failed for ${agentId}: ${e?.message}`);
    return [];
  }
}

function getPostRestartTasks(agentId) {
  try {
    const raw = execFileSync(
      "oc-tasks",
      ["list", "--agent", agentId, "--tag", "post-restart", "--status", "ready", "--format", "json"],
      { timeout: 10000, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }
    ).trim();
    const tasks = JSON.parse(raw || "[]");
    return tasks.map(t => ({ id: t.id, title: t.title || t.name || "post-restart check" }));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Session injection — sends a structured resume message into the agent's
// most recently active session so it knows exactly what was interrupted.
// ---------------------------------------------------------------------------

function buildAgentWakeupMessage(agentId, inProgress, postRestart) {
  const lines = ["SYSTEM: Gateway restarted. Here is your interrupted work:"];
  lines.push("");

  if (inProgress.length > 0) {
    lines.push("## In-Progress Tasks (interrupted by restart):");
    for (const t of inProgress) {
      lines.push(`- [${t.id.slice(0, 8)}] "${t.title}" — phase: ${t.phase}`);
      if (t.description) lines.push(`  Context: ${t.description}`);
      lines.push(`  → Run: oc-tasks show ${t.id.slice(0, 8)}`);
    }
    lines.push("");
    lines.push("Resume the highest-priority task immediately. Use `oc-tasks show <id>` to get full context.");
  }

  if (postRestart.length > 0) {
    lines.push("");
    lines.push("## Post-Restart Checks Required:");
    for (const t of postRestart) {
      lines.push(`- [${t.id.slice(0, 8)}] "${t.title}"`);
      lines.push(`  → Run: oc-tasks dispatch ${t.id.slice(0, 8)}`);
    }
    lines.push("Complete all post-restart checks and report status back to Klein.");
  }

  return lines.join("\n");
}

function sendSessionWakeup(sessionKey, message, idempotencyKey) {
  const params = JSON.stringify({ sessionKey, message, idempotencyKey });
  execFileSync(
    "openclaw",
    ["gateway", "call", "chat.send", "--params", params, "--json"],
    { timeout: 15000, encoding: "utf-8" }
  );
}

// ---------------------------------------------------------------------------
// Human notification — Discord/Slack summary for Klein.
// ---------------------------------------------------------------------------

function buildHumanMessage(agent, inProgress, postRestart) {
  const lines = [];

  if (inProgress.length > 0) {
    const taskList = inProgress.map(t => `"${t.title}" (${t.phase})`).join(", ");
    lines.push(`🔄 **${agent.name} back online.** Interrupted: ${taskList}.`);
    lines.push(`Use \`oc-tasks list --agent ${agent.id} --status in_progress\` to see details.`);
  } else {
    lines.push(`🔄 **${agent.name} back online.** No interrupted tasks — ready.`);
  }

  if (postRestart.length > 0) {
    const titles = postRestart.map(t => `"${t.title}"`).join(", ");
    lines.push(`\n⚡ **Post-restart action required:** ${titles}`);
  }

  return lines.join("\n");
}

function sendHumanNotification(humanChannel, text) {
  const { type, target } = humanChannel;
  execFileSync(
    "openclaw",
    ["message", "send", "--channel", type, "--target", target, "--message", text],
    { timeout: 15000, encoding: "utf-8" }
  );
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

export default async function handler(event) {
  if (event.type !== "gateway" || event.action !== "startup") return;

  const config = loadNotifyConfig();
  if (!config) {
    console.error("[boot-notify] Cannot run — notify.json failed to load.");
    return;
  }

  const agents = config.bootNotify?.agents ?? [];

  // Small delay — let channels fully initialize before sending
  await new Promise(r => setTimeout(r, 4000));

  for (const agent of agents) {
    try {
      const inProgress = getInProgressTasks(agent.id);
      const postRestart = getPostRestartTasks(agent.id);
      const hasWork = inProgress.length > 0 || postRestart.length > 0;

      // 1) Human notification (Discord/Slack — always sent)
      const humanMsg = buildHumanMessage(agent, inProgress, postRestart);
      try {
        sendHumanNotification(agent.humanChannel, humanMsg);
      } catch (e) {
        console.error(`[boot-notify] Human notify failed for ${agent.id}: ${e?.message || e}`);
      }

      // 2) Agent session injection — only when there is resumable work.
      //    Uses dynamic session resolution (most recent non-cron session).
      if (hasWork) {
        const sessionKey = resolveActiveSessionKey(agent.id, agent.fallbackSessionKey);
        const agentMsg = buildAgentWakeupMessage(agent.id, inProgress, postRestart);

        try {
          sendSessionWakeup(
            sessionKey,
            agentMsg,
            `boot-notify-${agent.id}-${Date.now()}`
          );
          console.log(`[boot-notify] Woke up ${agent.id} via ${sessionKey.slice(0, 50)}`);
        } catch (e) {
          console.error(`[boot-notify] Session wakeup failed for ${agent.id} (key: ${sessionKey}): ${e?.message || e}`);
        }
      }
    } catch (e) {
      console.error(`[boot-notify] Failed for agent ${agent.id}: ${e?.message || e}`);
    }
  }
}
