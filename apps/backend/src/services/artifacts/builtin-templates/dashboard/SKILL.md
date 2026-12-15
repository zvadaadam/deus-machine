---
id: dashboard
name: dashboard
description: Show release checks, a breakdown by platform and recent results.
builtinVersion: 2
---

# Dashboard

Summarizes verification matrices, live metrics, or multi-workspace rollups.

- Lead with the outcome, then three numbers with units and short comparisons.
- Keep the bar proportional to the row counts. Update the `--count` values and row labels together. Use History only when you have real earlier runs.
- When backed by large or dynamic datasets, place JSON in `data.json` and read it via `import { artifact } from "deus"`.
