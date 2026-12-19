---
name: boot-notify
description: "On gateway startup, tell each configured agent's human channel what was interrupted, and wake the agent's session with a resume message when there is work to pick up."
metadata:
  {
    "openclaw": {
      "emoji": "🔄",
      "events": ["gateway:startup"],
      "requires": {}
    }
  }
---

# Boot Notify Hook

Fires on `gateway:startup`. After a 4-second delay, for each agent listed under
`bootNotify.agents` in `~/.openclaw/data/notify.json`, it:

- reads in-progress and `post-restart` oc-tasks, plus sessions that aborted mid-turn;
- sends a summary to the agent's `humanChannel` via `openclaw message send`;
- if anything needs attention, injects a resume message into the agent's session
  via `openclaw gateway call chat.send`.

No LLM involved — subprocess calls only. Resilient: failures on one agent don't
block others.
