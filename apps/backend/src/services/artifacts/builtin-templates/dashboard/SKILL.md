---
id: dashboard
name: dashboard
description: A release readiness or metrics dashboard with KPI tiles, tabbed sections, and status pills.
builtinVersion: 1
---

# Dashboard

Summarizes verification matrices, live metrics, or multi-workspace rollups.

- Put the headline outcome and 3–4 KPI tiles in the top fold with `tabular-nums`.
- Keep tabbed views scannable with crisp status pills and zero visual clutter.
- When backed by large or dynamic datasets, place JSON in `data.json` and read it via `import { artifact } from "deus"`.
