# Pi Telegram notify

Installed globally at `~/.pi/agent/extensions/telegram-notify/index.ts`, using
Pi's directory-based extension layout like `prompt-stash` and `pi-vim-flash`.
Run `/reload` in Pi to load the updated extension in your current session.

## Usage

Notifications are **disabled by default**, even when a destination is configured.
Enable them explicitly for the current session:

| Command | Action |
| --- | --- |
| `/notify on` or `/notify enable` | Enable Telegram and webhook notifications |
| `/notify off` or `/notify disable` | Disable notifications |
| `/notify` or `/notify status` | Show whether notifications are enabled |

The toggle is in memory only. Reloading Pi, restarting, or starting, resuming,
or forking a session loads a fresh extension with notifications disabled.

## Configuration

Set environment variables before starting Pi:

| Variable | Purpose |
| --- | --- |
| `PI_NOTIFY_TELEGRAM_TOKEN` | Telegram bot token |
| `PI_NOTIFY_TELEGRAM_CHAT_ID` | Destination chat ID; required together with the token |
| `PI_NOTIFY_WEBHOOK_URL` | Optional URL that receives an HTTP POST with a JSON payload |
| `PI_NOTIFY_PROJECT_IDENTIFIER` | Optional display name used instead of the session name |

Telegram and webhooks work independently; configure either or both.
Missing destinations are skipped. `/notify on` does not configure or validate
a destination. Environment configuration is read when the extension loads.

## Notification triggers

When enabled, the extension sends:

- **Ready for input:** after `agent_settled`, provided the run was not aborted,
  Pi is idle, no messages are pending, and no tracked background subagent runs
  remain active. Child subagent sessions do not send ready notifications.
- **Waiting for an answer:** when `ask_user` starts, including freeform prompts
  and batches of questions. Question text, context, and options are included
  when available. Each active tool call is notified only once.

Notifications include the session name and ID, working directory, and active
branch length. Webhooks additionally include structured session metadata, an
ISO timestamp, and, for `ask_user`, the notification type and tool-call ID.
Delivery failures are logged without preventing delivery to the other destination.

**Privacy:** Enabling notifications sends session metadata and potentially
sensitive question/context text to the configured Telegram chat or webhook.
Keep bot tokens private and configure only destinations you trust.

## Tests

With Pi installed at the standard global location used in this environment:

```sh
node --test ~/.pi/agent/extensions/telegram-notify/test/*.test.mjs
```

The tests load the actual extension through Pi's loader and mock HTTP requests;
they make no real network calls or changes to your settings.
