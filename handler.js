import { execFileSync } from "node:child_process";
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
// Session key resolution — finds the best session to inject into on reboot.
//
// Priority order:
//   1. Exact match on the configured humanChannel target (preferred channel)
//   2. Most recently updated discord/signal/telegram channel session (non-cron)
//   3. fallbackSessionKey from notify.json config
//
// sessions.json is a flat dict { sessionKey: { updatedAt, channel, ... } }
// NOT { sessions: [...] } — that shape never existed.
// ---------------------------------------------------------------------------

function resolveActiveSessionKey(agentId, fallbackKey, humanChannel) {
  const sessionsPath = path.join(
    os.homedir(), ".openclaw", "agents", agentId, "sessions", "sessions.json"
  );
  try {
    const raw = fs.readFileSync(sessionsPath, "utf-8");
    const data = JSON.parse(raw);

    const isRealSession = (k) =>
      !k.includes(":cron:") &&
      !k.includes(":subagent:") &&
      !k.includes(".deleted") &&
      k !== `agent:${agentId}:main`;  // internal placeholder, not a real channel

    const entries = Object.entries(data).filter(([k]) => isRealSession(k));

    // Priority 1: exact match on configured humanChannel target
    if (humanChannel?.target) {
      const targetId = humanChannel.target.replace("channel:", "").replace("direct:", "");
      const exact = entries.find(([k]) => k.includes(targetId));
      if (exact) return exact[0];
    }

    // Priority 2: most recently updated real messaging session (discord/signal/telegram)
    const messagingSessions = entries
      .filter(([k]) => k.includes(":discord:") || k.includes(":signal:") || k.includes(":telegram:"))
      .sort(([, a], [, b]) => ((b?.updatedAt) || 0) - ((a?.updatedAt) || 0));

    if (messagingSessions.length > 0) return messagingSessions[0][0];

    // Priority 3: fallback
    return fallbackKey;
  } catch {
    return fallbackKey;
  }
}

// ---------------------------------------------------------------------------
// Aborted session detection — sessions where the gateway restarted mid-turn.
// abortedLastRun=true in sessions.json means the agent was actively running
// when the gateway went down. Surface these even if no oc-task exists.
// ---------------------------------------------------------------------------

function getAbortedSessions(agentId, humanChannel) {
  const sessionsPath = path.join(
    os.homedir(), ".openclaw", "agents", agentId, "sessions", "sessions.json"
  );
  try {
    const raw = fs.readFileSync(sessionsPath, "utf-8");
    const data = JSON.parse(raw);

    const targetId = humanChannel?.target?.replace("channel:", "").replace("direct:", "");

    return Object.entries(data)
      .filter(([k, v]) =>
        v &&
        v.abortedLastRun === true &&
        !k.includes(":cron:") &&
        !k.includes(":subagent:")
      )
      .sort(([, a], [, b]) => ((b?.updatedAt) || 0) - ((a?.updatedAt) || 0))
      .slice(0, 2)  // at most 2 aborted sessions
      .map(([k, v]) => ({
        sessionKey: k,
        isPreferredChannel: targetId ? k.includes(targetId) : false,
        updatedAt: v.updatedAt,
      }));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Task queries — split in_progress tasks into:
//   - "hot" (updated within last 2h — likely truly interrupted)
//   - "stale" (sitting in in_progress for >2h — just needs attention, not interrupted)
// The distinction drives the language used in notifications.
// ---------------------------------------------------------------------------

const HOT_THRESHOLD_MS = 2 * 60 * 60 * 1000; // 2 hours

function getInProgressTasks(agentId) {
  try {
    const raw = execFileSync(
      "oc-tasks",
      ["list", "--agent", agentId, "--status", "in_progress", "--format", "json"],
      { timeout: 10000, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }
    ).trim();
    const tasks = JSON.parse(raw || "[]");
    const now = Date.now();

    return tasks.slice(0, 5).map(t => {
      const updatedAt = t.updatedAt ? new Date(t.updatedAt).getTime() : 0;
      const ageMs = updatedAt > 0 ? (now - updatedAt) : Infinity;
      return {
        id: t.id,
        title: t.title || t.name || "unknown task",
        phase: t.phase || "unknown",
        description: (t.description || "").slice(0, 120),
        hot: ageMs < HOT_THRESHOLD_MS,      // was active within last 2h
        ageHours: Number.isFinite(ageMs) ? Math.round(ageMs / 3600000) : null,
      };
    });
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

const shortId = (id) => String(id ?? "").slice(0, 8);

function buildAgentWakeupMessage(agentId, inProgress, postRestart, abortedSessions) {
  const lines = ["SYSTEM: Gateway restarted."];
  lines.push("");

  // Hard interrupt: session was mid-turn when gateway went down
  if (abortedSessions.length > 0) {
    lines.push("## ⚠️ Session interrupted mid-turn:");
    lines.push("The gateway went down while you were actively running. Your last turn did not complete.");
    for (const s of abortedSessions) {
      const when = s.updatedAt ? new Date(s.updatedAt).toISOString() : "unknown time";
      lines.push(`  Session aborted at: ${when}`);
    }
    lines.push("Check whether any partial work needs cleanup before resuming.");
    lines.push("");
  }

  // Hot tasks: recently active — likely truly interrupted
  const hot = inProgress.filter(t => t.hot);
  if (hot.length > 0) {
    lines.push("## Tasks interrupted by this restart (active within last 2h):");
    for (const t of hot) {
      lines.push(`- [${shortId(t.id)}] "${t.title}" — phase: ${t.phase}`);
      if (t.description) lines.push(`  Context: ${t.description}`);
      lines.push(`  → Run: oc-tasks show ${shortId(t.id)}`);
    }
    lines.push("");
    lines.push("Resume these tasks. Use `oc-tasks show <id>` to get full context.");
  }

  // Stale tasks: in_progress but not recently touched — FYI, not truly interrupted
  const stale = inProgress.filter(t => !t.hot);
  if (stale.length > 0) {
    lines.push("");
    lines.push("## Previously in-progress (not recently active — FYI only):");
    for (const t of stale) {
      lines.push(`- [${shortId(t.id)}] "${t.title}" (${t.ageHours === null ? "age unknown" : `~${t.ageHours}h ago`}) — phase: ${t.phase}`);
      lines.push(`  → Run: oc-tasks show ${shortId(t.id)}`);
    }
    lines.push("These were not actively being worked on at restart. Check if still relevant.");
  }

  if (postRestart.length > 0) {
    lines.push("");
    lines.push("## Post-Restart Checks Required:");
    for (const t of postRestart) {
      lines.push(`- [${shortId(t.id)}] "${t.title}"`);
      lines.push(`  → Run: oc-tasks dispatch ${shortId(t.id)}`);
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

function buildHumanMessage(agent, inProgress, postRestart, abortedSessions) {
  const lines = [];
  const hot = inProgress.filter(t => t.hot);
  const stale = inProgress.filter(t => !t.hot);

  // Hard crash mid-turn — highest urgency
  if (abortedSessions.length > 0) {
    lines.push(`⚠️ **${agent.name} session interrupted mid-turn** — last turn did not complete.`);
  }

  if (hot.length > 0) {
    // Truly interrupted — was actively being worked on
    const taskList = hot.map(t => `"${t.title}"`).join(", ");
    lines.push(`🔄 **${agent.name} back online.** Interrupted: ${taskList}`);
  } else if (stale.length > 0) {
    // Was in_progress but not recently active — don't say "interrupted"
    const taskList = stale.map(t => `"${t.title}" (${t.ageHours === null ? "idle, age unknown" : `~${t.ageHours}h idle`})`).join(", ");
    lines.push(`🔄 **${agent.name} back online.** Previously in-progress (not active at restart): ${taskList}`);
  } else if (abortedSessions.length === 0) {
    lines.push(`🔄 **${agent.name} back online.** Nothing interrupted — ready.`);
  }

  if (postRestart.length > 0) {
    const titles = postRestart.map(t => `"${t.title}"`).join(", ");
    lines.push(`⚡ **Post-restart check required:** ${titles}`);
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

export {
  resolveActiveSessionKey,
  getAbortedSessions,
  buildAgentWakeupMessage,
  buildHumanMessage,
};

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
      const abortedSessions = getAbortedSessions(agent.id, agent.humanChannel);
      const hasWork = inProgress.length > 0 || postRestart.length > 0 || abortedSessions.length > 0;

      // 1) Human notification (Discord/Slack — always sent)
      const humanMsg = buildHumanMessage(agent, inProgress, postRestart, abortedSessions);
      try {
        sendHumanNotification(agent.humanChannel, humanMsg);
      } catch (e) {
        console.error(`[boot-notify] Human notify failed for ${agent.id}: ${e?.message || e}`);
      }

      // 2) Agent session injection — only when there is resumable work or aborted session.
      //    Prefers the configured humanChannel target, falls back to most recent messaging session.
      if (hasWork) {
        const sessionKey = resolveActiveSessionKey(agent.id, agent.fallbackSessionKey, agent.humanChannel);
        if (!sessionKey) {
          console.error(`[boot-notify] No session to wake for ${agent.id} (no match and no fallbackSessionKey).`);
          continue;
        }
        const agentMsg = buildAgentWakeupMessage(agent.id, inProgress, postRestart, abortedSessions);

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
