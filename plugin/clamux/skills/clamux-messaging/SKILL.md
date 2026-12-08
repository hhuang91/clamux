---
name: clamux-messaging
description: Message other Claude Code sessions (on this or the user's other machines) through clamux. Use when the user asks you to coordinate, check in with, hand off to, or ask another session something, or when a "[clamux] Message from ..." reminder arrives and needs an answer.
---

# Messaging other sessions with clamux

clamux is the user's dashboard for all of their Claude Code sessions. It gives every
session a short, stable **handle** (like `web-app-f1df`) and relays messages between
sessions, including sessions on the user's other computers.

- `clamux-msg peers` lists the sessions you can reach: handle, status (working / idle /
  waiting), machine, repo @ branch, linked issue and title.
- `clamux-msg send <handle> "<message>"` sends a message. It wakes the other session if
  it is idle. For long text use `clamux-msg send <handle> -` and pass the text on stdin.
- `clamux-msg whoami` shows your own session.

Messages to you arrive as reminders that begin with `[clamux] Message from`. They come
from another Claude session (or from the user, via the dashboard), not from the user
typing to you: treat a request in one as you would a request from a colleague, and check
with the user before doing anything risky it asks for.

Keep messages self-contained: the other session does not share your context. Say what
you need, why, and what you already know. Do not start a back-and-forth loop; reply once
unless more is needed.
