---
name: boot-notify
description: "On gateway startup, send a 🔄 resume message to each loop agent's Discord channel with their current in-progress task list."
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

Fires on `gateway:startup`. For each loop agent (main, dev, meta, school), checks
in-progress oc-tasks and sends a resume message directly to the agent's Discord
channel via `openclaw message send`.

No LLM involved — pure shell execution. Resilient: failures on one agent don't
block others.
