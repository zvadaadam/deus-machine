// Page interaction, wait, scroll, and batch automation tools.

import { z } from "zod";
import { type DeusTool, tool } from "@shared/host-tool";
import type { AgentBrowser } from "../agent-browser-client";
import {
  formatSnapshotResponse,
  SNAPSHOT_SIZE_THRESHOLD,
  summarizeBatchAction,
  textResult,
  withBrowserTool,
} from "./format";
import { rejectLeadingDash, validateBatchActions } from "./validation";

export function createInteractionTools(
  getBrowser: () => AgentBrowser
): DeusTool<[signal?: AbortSignal]>[] {
  return [
    tool(
      "BrowserClick",
      `Click on a web page element in your private browser by reference ID or coordinates.

Preferred: Use BrowserSnapshot first to get element refs, then click by ref.
Fallback: Provide x/y pixel coordinates for elements without refs (canvas, custom widgets).

Returns a page snapshot after clicking and the clicked element's bounding box (x, y, width, height) for screen recording.`,
      {
        ref: z
          .string()
          .optional()
          .describe(
            "Element reference from the accessibility snapshot (e.g., '@e1'). Required unless x/y are provided."
          ),
        x: z
          .number()
          .optional()
          .describe("X coordinate in pixels for coordinate-based click. Use with y."),
        y: z
          .number()
          .optional()
          .describe("Y coordinate in pixels for coordinate-based click. Use with x."),
        doubleClick: z.boolean().optional().describe("Whether to perform a double click"),
      },
      withBrowserTool(async (args, signal) => {
        const hasRef = args.ref !== undefined;
        const hasCoords = args.x !== undefined && args.y !== undefined;
        if (hasRef && hasCoords) {
          return textResult("Click requires either 'ref' or 'x'/'y' coordinates, not both.");
        }
        if (!hasRef && !hasCoords) {
          return textResult(
            "Click requires either 'ref' (e.g., '@e1') or both 'x' and 'y' coordinates."
          );
        }

        let response;
        if (args.ref) {
          const bad = rejectLeadingDash(args.ref, "ref");
          if (bad) return textResult(`Click failed: ${bad}`);
          const clickArgs = args.doubleClick
            ? ["dblclick", "--", args.ref]
            : ["click", "--", args.ref];
          response = await getBrowser().execWithSnapshot(clickArgs, {
            interactedRef: args.ref,
            signal,
          });
        } else {
          const cmds: string[][] = [
            ["mouse", "move", String(args.x), String(args.y)],
            ["mouse", "down", "left"],
            ["mouse", "up", "left"],
          ];
          if (args.doubleClick) cmds.push(["mouse", "down", "left"], ["mouse", "up", "left"]);
          const atomic = await getBrowser().runAtomic(async (ops) => {
            const batch = await ops.batch(cmds, { bail: true, signal });
            if (!batch.success) return { error: `Click failed: ${batch.error}` };
            const failed = batch.items.find((item) => item && !item.success);
            if (failed) return { error: `Click failed: ${failed.error ?? "unknown error"}` };
            const snap = await ops.getSnapshot(undefined, { signal });
            if (snap.error) return { error: `Click succeeded but snapshot failed: ${snap.error}` };
            return { snap };
          }, signal);
          if (atomic.error !== undefined) return textResult(atomic.error);
          response = {
            ...atomic.snap,
            elementBox: { x: args.x!, y: args.y!, width: 1, height: 1 },
          };
        }

        if (response.error) return textResult(`Click failed: ${response.error}`);

        const target = args.ref ?? `(${args.x}, ${args.y})`;
        return textResult(
          formatSnapshotResponse(
            "click",
            response.snapshot,
            response.url,
            response.title,
            [
              `Click type: ${args.doubleClick ? "double-click" : "single-click"}`,
              `Target: ${target}`,
            ],
            SNAPSHOT_SIZE_THRESHOLD,
            response.elementBox
          )
        );
      })
    ),

    tool(
      "BrowserType",
      `Type text into an input element in your private browser. Use BrowserSnapshot first to find the target input's ref.

The element is focused and text is entered. Use submit: true to press Enter after typing.
Returns a page snapshot and the input element's bounding box.`,
      {
        ref: z.string().describe("Element reference from the accessibility snapshot (e.g., '@e3')"),
        text: z.string().describe("Text to type into the element"),
        submit: z.boolean().optional().describe("Press Enter after typing to submit the form"),
        slowly: z
          .boolean()
          .optional()
          .describe("Type character by character (useful for autocomplete or key handlers)"),
      },
      withBrowserTool(async (args, signal) => {
        const bad = rejectLeadingDash(args.ref, "ref");
        if (bad) return textResult(`Type failed: ${bad}`);
        const cmd = args.slowly ? "type" : "fill";
        let finalResponse;

        if (args.submit) {
          // Run box lookup + bailed [type, press Enter, snapshot, url, title] inside one
          // queue slot: `--bail` guarantees Enter is NEVER pressed if typing fails, and
          // `--` ensures literal text starting with `-` (e.g. `--clear`) isn't parsed as a flag.
          const atomic = await getBrowser().runAtomic(async (ops) => {
            const elementBox = await ops.getElementBox(args.ref, signal);
            const batch = await ops.batch(
              [
                [cmd, args.ref, "--", args.text],
                ["press", "Enter"],
                ["snapshot"],
                ["get", "url"],
                ["get", "title"],
              ],
              { bail: true, signal }
            );
            if (!batch.success) return { error: `Type failed: ${batch.error}` };
            const [typeItem, submitItem, snapItem, urlItem, titleItem] = batch.items;
            if (!typeItem?.success) {
              return { error: `Type failed: ${typeItem?.error ?? "unknown error"}` };
            }
            if (!submitItem?.success) {
              return { error: `Submit failed: ${submitItem?.error ?? "unknown error"}` };
            }
            if (!snapItem?.success) {
              return {
                error: `Submit succeeded but snapshot failed: ${snapItem?.error ?? "unknown error"}`,
              };
            }
            return {
              response: {
                snapshot:
                  (snapItem.result?.snapshot as string | undefined) ||
                  (snapItem.result?.text as string | undefined),
                url: urlItem?.success ? (urlItem.result?.url as string | undefined) : undefined,
                title: titleItem?.success
                  ? (titleItem.result?.title as string | undefined)
                  : undefined,
                elementBox,
              },
            };
          }, signal);
          if (atomic.error !== undefined) return textResult(atomic.error);
          finalResponse = atomic.response;
        } else {
          const response = await getBrowser().execWithSnapshot([cmd, args.ref, "--", args.text], {
            interactedRef: args.ref,
            signal,
          });
          if (response.error) return textResult(`Type failed: ${response.error}`);
          finalResponse = response;
        }

        const details = [
          `Characters typed: ${args.text.length}`,
          `Mode: ${args.slowly ? "slow (character-by-character)" : "fast (batch fill)"}`,
        ];
        if (args.submit) details.push("Form submitted: yes");

        return textResult(
          formatSnapshotResponse(
            "type",
            finalResponse.snapshot,
            finalResponse.url,
            finalResponse.title,
            details,
            SNAPSHOT_SIZE_THRESHOLD,
            finalResponse.elementBox
          )
        );
      })
    ),

    tool(
      "BrowserPressKey",
      `Press a key on the keyboard, dispatched to the currently focused element in your private browser.
Use for keyboard shortcuts, form submission (Enter), navigation (Tab), dismissing dialogs (Escape).`,
      {
        key: z
          .string()
          .describe("Key name: 'ArrowLeft', 'Enter', 'Tab', 'Escape', 'Backspace', 'a', '1'"),
        ctrl: z.boolean().optional().describe("Hold Ctrl/Control key"),
        shift: z.boolean().optional().describe("Hold Shift key"),
        alt: z.boolean().optional().describe("Hold Alt/Option key"),
        meta: z.boolean().optional().describe("Hold Meta/Cmd key"),
      },
      withBrowserTool(async (args, signal) => {
        const bad = rejectLeadingDash(args.key, "key");
        if (bad) return textResult(`PressKey failed: ${bad}`);
        const parts: string[] = [];
        if (args.ctrl) parts.push("Control");
        if (args.shift) parts.push("Shift");
        if (args.alt) parts.push("Alt");
        if (args.meta) parts.push("Meta");
        parts.push(args.key);
        const keyCombo = parts.join("+");

        const result = await getBrowser().run(["press", "--json", "--", keyCombo], { signal });
        if (!result.success) return textResult(`PressKey failed: ${result.error}`);

        return textResult(`Pressed key: ${keyCombo}`);
      })
    ),

    tool(
      "BrowserHover",
      `Hover over an element in your private browser to reveal tooltips, dropdown menus, or hover states.
Returns a page snapshot after hovering and the element's bounding box.`,
      {
        element: z.string().describe("Human-readable element description"),
        ref: z.string().describe("Element reference from the snapshot (e.g., '@e3')"),
      },
      withBrowserTool(async (args, signal) => {
        const bad = rejectLeadingDash(args.ref, "ref");
        if (bad) return textResult(`Hover failed: ${bad}`);
        const response = await getBrowser().execWithSnapshot(["hover", "--", args.ref], {
          interactedRef: args.ref,
          signal,
        });
        if (response.error) return textResult(`Hover failed: ${response.error}`);

        return textResult(
          formatSnapshotResponse(
            "hover",
            response.snapshot,
            response.url,
            response.title,
            [`Element: ${args.element}`],
            SNAPSHOT_SIZE_THRESHOLD,
            response.elementBox
          )
        );
      })
    ),

    tool(
      "BrowserSelectOption",
      `Select an option in a dropdown (<select> element) in your private browser. Returns a page snapshot after selection.`,
      {
        element: z.string().describe("Human-readable description of the dropdown"),
        ref: z.string().describe("Element reference for the <select> element"),
        values: z.array(z.string()).describe("Values to select (option values or visible text)"),
      },
      withBrowserTool(async (args, signal) => {
        const badRef = rejectLeadingDash(args.ref, "ref");
        if (badRef) return textResult(`SelectOption failed: ${badRef}`);
        for (const val of args.values) {
          const badVal = rejectLeadingDash(val, "value");
          if (badVal) return textResult(`SelectOption failed: ${badVal}`);
        }
        const response = await getBrowser().execWithSnapshot(["select", args.ref, ...args.values], {
          interactedRef: args.ref,
          signal,
        });
        if (response.error) return textResult(`SelectOption failed: ${response.error}`);

        return textResult(
          formatSnapshotResponse(
            "select_option",
            response.snapshot,
            response.url,
            response.title,
            [`Dropdown: ${args.element}`, `Selected: ${args.values.join(", ")}`],
            SNAPSHOT_SIZE_THRESHOLD,
            response.elementBox
          )
        );
      })
    ),

    tool(
      "BrowserScroll",
      `Scroll the page in your private browser in a direction or scroll a specific element into view.

Two modes:
- Direction scroll: Scroll up/down/left/right by pixels (default 600px)
- Element scroll: Provide a ref to scroll that element into view

Returns a fresh snapshot after scrolling.`,
      {
        direction: z
          .enum(["up", "down", "left", "right"])
          .optional()
          .describe("Scroll direction (default: 'down'). Ignored when ref is provided."),
        amount: z
          .number()
          .optional()
          .describe("Pixels to scroll (default 600). Ignored when ref is provided."),
        ref: z
          .string()
          .optional()
          .describe("Element ref to scroll into view. If provided, direction/amount are ignored."),
      },
      withBrowserTool(async (args, signal) => {
        if (args.ref) {
          const bad = rejectLeadingDash(args.ref, "ref");
          if (bad) return textResult(`Scroll failed: ${bad}`);
        }
        const scrollArgs = args.ref
          ? ["scrollintoview", "--", args.ref]
          : ["scroll", args.direction ?? "down", String(args.amount ?? 600)];

        const response = await getBrowser().execWithSnapshot(scrollArgs, {
          interactedRef: args.ref,
          signal,
        });
        if (response.error) return textResult(`Scroll failed: ${response.error}`);

        const detail = args.ref
          ? `Scrolled element into view: ${args.ref}`
          : `Scrolled ${args.direction ?? "down"} by ${args.amount ?? 600}px`;

        return textResult(
          formatSnapshotResponse("scroll", response.snapshot, response.url, response.title, [
            detail,
          ])
        );
      })
    ),

    tool(
      "BrowserWaitFor",
      `Wait for a condition on the page in your private browser before continuing. Use after actions that trigger async changes (navigation, form submission, AJAX).

Provide exactly ONE of:
- text: Wait for text to appear (substring match)
- textGone: Wait for text to disappear
- time: Wait a fixed number of seconds
- networkIdle: Wait for all network requests to settle (no activity for 500ms)
- elementVisible: Wait for element to become visible (ref or CSS selector)
- elementGone: Wait for element to disappear (ref or CSS selector)

Returns a page snapshot after the condition is met.`,
      {
        text: z.string().optional().describe("Wait until this text appears on the page"),
        textGone: z.string().optional().describe("Wait until this text disappears from the page"),
        time: z.number().min(0).optional().describe("Wait for a fixed number of seconds"),
        networkIdle: z
          .boolean()
          .optional()
          .describe("Wait for network activity to settle (no requests for 500ms)"),
        elementVisible: z
          .string()
          .optional()
          .describe("Wait for element to become visible (ref like '@e5' or CSS selector)"),
        elementGone: z
          .string()
          .optional()
          .describe(
            "Wait for element to disappear (ref like '@e3' or CSS selector like '.spinner')"
          ),
        timeout: z
          .number()
          .min(0)
          .optional()
          .describe("Maximum wait time in seconds (default: 30)"),
      },
      withBrowserTool(async (args, signal) => {
        const selected = [
          args.text !== undefined && "text",
          args.textGone !== undefined && "textGone",
          args.time !== undefined && "time",
          args.networkIdle === true && "networkIdle",
          args.elementVisible !== undefined && "elementVisible",
          args.elementGone !== undefined && "elementGone",
        ].filter(Boolean) as string[];

        if (selected.length !== 1) {
          return textResult(
            "Provide exactly one of: text, textGone, time, networkIdle, elementVisible, or elementGone."
          );
        }
        const mode = selected[0]!;
        if (args.elementVisible !== undefined) {
          const bad = rejectLeadingDash(args.elementVisible, "elementVisible");
          if (bad) return textResult(`Wait failed: ${bad}`);
        }
        if (args.elementGone !== undefined) {
          const bad = rejectLeadingDash(args.elementGone, "elementGone");
          if (bad) return textResult(`Wait failed: ${bad}`);
        }

        const waitArgs: string[] = ["wait"];
        if (args.text !== undefined) {
          waitArgs.push("--text", args.text);
        } else if (args.textGone !== undefined) {
          waitArgs.push(
            "--fn",
            `!((document.body?.innerText ?? "").includes(${JSON.stringify(args.textGone)}))`
          );
        } else if (args.time !== undefined) {
          waitArgs.push(String(Math.round(args.time * 1000)));
        } else if (args.networkIdle === true) {
          waitArgs.push("--load", "networkidle");
        } else if (args.elementVisible !== undefined) {
          waitArgs.push(args.elementVisible);
        } else if (args.elementGone !== undefined) {
          waitArgs.push(args.elementGone, "--state", "hidden");
        }

        const timeoutSec = args.timeout ?? 30;
        if (args.time === undefined) {
          waitArgs.push("--timeout", String(Math.round(timeoutSec * 1000)));
        }

        const requestedMs =
          args.time !== undefined ? Math.round(args.time * 1000) : Math.round(timeoutSec * 1000);
        const outerTimeoutMs = Math.max(requestedMs, 0) + 5_000;

        const response = await getBrowser().execWithSnapshot(waitArgs, {
          timeoutMs: outerTimeoutMs,
          signal,
        });
        if (response.error) return textResult(`Wait failed: ${response.error}`);

        const details: string[] = [`Wait mode: ${mode}`];
        if (args.text !== undefined) details.push(`Waited for text: "${args.text}"`);
        if (args.textGone !== undefined)
          details.push(`Waited for text to disappear: "${args.textGone}"`);
        if (args.time !== undefined) details.push(`Waited: ${args.time}s`);
        if (args.networkIdle) details.push("Waited for network idle");
        if (args.elementVisible !== undefined)
          details.push(`Waited for visible: ${args.elementVisible}`);
        if (args.elementGone !== undefined) details.push(`Waited for gone: ${args.elementGone}`);

        return textResult(
          formatSnapshotResponse(
            "wait_for",
            response.snapshot,
            response.url,
            response.title,
            details
          )
        );
      })
    ),

    tool(
      "BrowserBatchActions",
      `Execute multiple interaction commands in your private browser in a single call. 10x faster than calling tools sequentially — one round-trip instead of many.

Each action is an array of strings using allowed commands (click, dblclick, fill, type, press, hover, select, scroll, scrollintoview, wait, check, uncheck, focus, tap, drag, keydown, keyup, mouse, back, forward, reload, open, goto, navigate, pushstate):
- ["click", "@e1"] — click element
- ["dblclick", "@e1"] — double-click element
- ["fill", "@e3", "hello"] — fill input (fast, clears first)
- ["type", "@e3", "hello"] — type slowly (triggers key handlers)
- ["press", "Enter"] — press key
- ["scroll", "down", "600"] — scroll
- ["scrollintoview", "@e5"] — scroll element into view
- ["wait", "--text", "Done"] — wait for text
- ["hover", "@e2"] — hover element
- ["select", "@e4", "option1"] — select dropdown

Example — fill and submit a login form:
  actions: [["fill", "@e1", "user@example.com"], ["fill", "@e2", "password"], ["click", "@e3"]]

Returns a page snapshot after all actions complete.`,
      {
        actions: z
          .array(z.array(z.string()))
          .describe(
            "Array of allowed agent-browser commands. Each command is an array of strings."
          ),
        bail: z
          .boolean()
          .optional()
          .describe("Stop on first error (default: false). Remaining actions are skipped."),
      },
      withBrowserTool(async (args, signal) => {
        const validationError = validateBatchActions(args.actions);
        if (validationError) return textResult(`Batch rejected: ${validationError}`);

        const atomic = await getBrowser().runAtomic(async (ops) => {
          const batch = await ops.batch(args.actions, {
            bail: args.bail,
            timeoutMs: 60_000,
            signal,
          });
          if (!batch.success) return { error: `Batch failed: ${batch.error}` };

          const failures: string[] = [];
          batch.items.forEach((item, i) => {
            if (item && !item.success) {
              failures.push(
                `Action ${i + 1} (${summarizeBatchAction(args.actions[i] ?? [])}): ${item.error ?? "failed"}`
              );
            }
          });

          const snap = await ops.getSnapshot(undefined, { signal });
          if (snap.error) return { error: `Batch executed but snapshot failed: ${snap.error}` };
          return { failures, snap };
        }, signal);
        if (atomic.error !== undefined) return textResult(atomic.error);
        const { failures, snap } = atomic;

        const actionSummary = args.actions
          .slice(0, 10)
          .map((a) => summarizeBatchAction(a))
          .join(", ");
        const details = [
          `Actions executed: ${args.actions.length}`,
          `Commands: ${actionSummary}${args.actions.length > 10 ? ` ... (+${args.actions.length - 10} more)` : ""}`,
        ];
        if (failures.length > 0) {
          details.push(`Failures: ${failures.length}`, ...failures.slice(0, 5));
          if (failures.length > 5) details.push(`... (+${failures.length - 5} more)`);
        }

        return textResult(
          formatSnapshotResponse("batch", snap.snapshot, snap.url, snap.title, details)
        );
      })
    ),
  ];
}
