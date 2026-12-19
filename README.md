# oc-boot-notify

[![CI](https://github.com/kleinpanic/oc-boot-notify/actions/workflows/ci.yml/badge.svg)](https://github.com/kleinpanic/oc-boot-notify/actions/workflows/ci.yml)

OpenClaw gateway startup hook. Fires on every `gateway:startup` event, waits 4 seconds
for channels to come up, then for each agent configured in `notify.json`:

1. Fetches its in-progress `oc-tasks` (up to 5) and splits them into **hot** (updated in the
   last 2h — really interrupted) and **stale** (idle longer — listed as FYI, not "interrupted")
2. Fetches any `ready` tasks tagged `post-restart` (required post-reboot checks)
3. Finds sessions with `abortedLastRun: true` in `sessions.json` (gateway died mid-turn; cron
   and subagent sessions ignored, at most 2)
4. Always sends a human-readable summary to the agent's `humanChannel` (Discord, Slack, …)
5. If there is any of the above, injects a structured resume message into the agent's session,
   with task IDs, phases and `oc-tasks show` / `oc-tasks dispatch` commands

## Requirements
- OpenClaw gateway with hooks, and the `openclaw` CLI on `PATH`
- `oc-tasks` CLI on `PATH`
- Node.js 20+ (the handler is an ES module with no dependencies)

## How it works
- Session to wake: the session whose key contains the `humanChannel` target ID, else the most
  recently updated discord/signal/telegram session (cron, subagent, deleted and
  `agent:<id>:main` keys skipped), else `fallbackSessionKey`
- `sessions.json` is read as a flat dict `{ sessionKey: { updatedAt, abortedLastRun, ... } }`
- All subprocess calls use `execFileSync` with an argument array (no shell strings)
- One agent failing doesn't stop the others; errors go to the gateway log as `[boot-notify] ...`

## Config
All targets live in `~/.openclaw/data/notify.json`:
```json
{
  "bootNotify": {
    "agents": [
      {
        "id": "main",
        "name": "Main",
        "fallbackSessionKey": "agent:main:discord:channel:...",
        "humanChannel": { "type": "discord", "target": "channel:..." }
      }
    ]
  }
}
```

## Deploy
```bash
mkdir -p ~/.openclaw/hooks/boot-notify
cp handler.js HOOK.md ~/.openclaw/hooks/boot-notify/
systemctl --user restart openclaw-gateway
```

## Development
```bash
npm run lint   # node --check
npm test       # node:test; fakes openclaw/oc-tasks on PATH, sends nothing
```

## License
GPL-3.0 — see [LICENSE](LICENSE).
