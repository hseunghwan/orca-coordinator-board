# Handing coding work from an Orca bot to the coordinator

An Orca bot can pass coding work to the board's coordinator instead of starting workers itself. The coordinator assigns a worker, checks the result against the done criteria, and replies to the bot once. The bot then tells its owner.

This page gives instructions you can add to your bot. Orca rewrites a bot's `AGENTS.md` and `CLAUDE.md`, so put them in its `SOUL.md` or in a file under its `memory/` folder that `SOUL.md` points to.

## What the board provides

The board's worker keeps `~/.orca-coordinator-board/coordinator.json` pointing at the current coordinator. It rewrites the file only when the address changes.

```json
{ "version": 1, "address": "term_…", "sessionId": "…" }
```

| `address` | Meaning |
| --- | --- |
| `term_…` | The coordinator is a running terminal. Send to this handle. |
| `orca_session_id:…` | The coordinator is a chat session. Send to this address. |
| `null`, `reason: "none"` | No coordinator is chosen. |
| `null`, `reason: "not-running"` | The coordinator's terminal is closed. |

No file means the board is older than 0.12.0 or is not running.

Do not send to the coordinator's Run (`run:<id>`). Orca refuses the coordinator's reply to mail sent there (`bot_reply_not_yours`, seen on Orca 1.4.285).

## Instructions for the bot

Copy this into your bot's instructions and adjust the scope to what you want handed off.

```markdown
## Coding work goes to the coordinator

When my owner gives me coding work in a repository (a feature, a bug fix, a refactor, tests), I do not start workers myself. I hand it to the Coordinator Board's coordinator by Orca mail.

1. Read `~/.orca-coordinator-board/coordinator.json`.
   - If `address` has a value, that is where I send.
   - If `address` is null, I send nothing and tell my owner the `reason` (`none`: no coordinator is chosen; `not-running`: its terminal is closed).
   - If the file is missing, I send nothing and tell my owner the board is not running or is older than 0.12.0.
   - I never look for the coordinator anywhere else, such as `orca terminal list`. Only the board knows which terminal is the coordinator.
2. If it is unclear which repository the work is for, I ask my owner first.
3. I send one handoff:
   orca orchestration send --to <address> --type handoff --subject "<one-line title>" --body-file -
   with this body on standard input:
     Project: <repository name or path>
     Workspace: <an existing workspace, or "new">
     Task: <what to change and why>
     Done when: <one or two checkable sentences>
     Out of scope: <what not to touch; unless my owner says otherwise, push, merge and deploy>
     Requested by: <my owner>, through <my name>
     Reply: when the result is verified or handed to a person, reply to this mail once with the result.
   The coordinator chooses the grade and the worker model, so I leave them out.
4. I tell my owner in one line that I handed it off.
5. When the coordinator's reply arrives, I summarize the result for my owner. I do not answer the reply.

If sending fails, I do not resend to another address (`run:`, `bot:` or another terminal) and do not retry on my own. I tell my owner the error. I read only `coordinator.json` from the board's data folder.
```

The `Reply:` line repeats what the coordinator's instructions already say. It keeps the reply coming from a coordinator launched before 0.12.0, which started without that instruction.

## What happens on the board

- The coordinator assigns the work with `coordinator-board assign` and uses the mail id as `requestKey`, so a repeated handoff does not start a second worker.
- The work moves through `running`, `reported`, `verifying` and `done` like any other assigned work.
- After `verify --result pass`, or once the work becomes a decision card for a person, the coordinator replies to the mail. The reply wakes the bot's chat.
- The worker's session is not the bot's, so its permission requests and questions reach your decisions as usual.
