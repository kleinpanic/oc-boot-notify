# oc-boot-notify

OpenClaw gateway startup hook. Fires on every `gateway:startup` event.

For each configured loop agent:
1. Fetches interrupted in-progress `oc-tasks` (no stale filtering — if it was in_progress, it was interrupted)
2. Fetches any `post-restart` tagged tasks (required post-reboot checks)
3. Sends a human-readable summary to Discord/Slack (configurable via notify.json)
4. Injects a structured resume message directly into the agent's most recent session

## Key fixes over original
- Session key resolution reads `sessions.json` as a flat dict (not `data.sessions` array — that was always undefined)
- No stale-filtering on in-progress tasks (a 3-day task shouldn't vanish from the reboot notice)
- Wakeup message includes task IDs, phases, and `oc-tasks show` commands so agent can immediately resume
- Uses `execFileSync` with args array (not `execSync` with shell string) for all subprocess calls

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
cp handler.js ~/.openclaw/hooks/boot-notify/handler.js
systemctl --user restart openclaw-gateway
```
