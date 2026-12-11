---
id: performance
name: performance
description: A before/after performance report with summary tiles, per-phase bars, an interactive zoomable flame graph, and a metrics table.
builtinVersion: 1
---

# Performance Report

Shows how a change affects latency, throughput, or memory compared against its baseline.

- Measure base and change identically (same machine, data, and run count) and state the benchmark setup in the subtitle.
- Put 3–4 headline KPI tiles at the top fold with `tabular-nums`, delta text, and a `.badge.good` or `.badge.bad` indicator.
- Drive the per-phase bars and full p50/p95 table from the `phases` array (`name`, `base`, `head`, `base95`, `head95` in ms).
- Populate the interactive flame graph via `<script type="application/json" data-slot="flame">`: nested `{ name, ms, cat, hot?, children? }` where `ms` includes children, `cat` is `app`, `react`, `io`, or `gc`, and `hot: true` rings frames that shifted most. Keep aggregated traces under a few hundred frames.
- Add 1–3 concise notes explaining why the numbers moved.
