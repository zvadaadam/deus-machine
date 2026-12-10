---
id: diagram
name: diagram
description: One Mermaid flowchart on a dotted canvas you can pan and zoom, with concise notes.
builtinVersion: 1
---

# Diagram

A clear architecture or flow diagram of how something works.

- Focus on one question from the user's request.
- Name real components, tables, queues, and routes from the code. Mark new or changed pieces with `class ..., new`.
- Aim for 6–12 nodes plus 1–3 concise notes on guarantees, failure modes, or numbers.
- Keep the Mermaid definition inside `<pre data-slot="diagram" hidden>`; zoom, pan, fit, and theme colors wire up automatically.
