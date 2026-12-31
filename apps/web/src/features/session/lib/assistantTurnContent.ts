import { sentText } from "@shared/agent-message";
import { hasArtifactEmbeds } from "@shared/artifacts";
import { toolCardName } from "@shared/mcp-servers";
import type { Part, TextPart, ToolPart, UnknownPart } from "@shared/protocol-types";
import { requestedStep } from "./personStep";
import { recordingVideo } from "./recordingHelpers";

const QUESTION_AND_PLAN = new Set(["AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "plan"]);

/** A card stands outside work. Media and unanswered cards also stay when the turn ends. */
function card(part: Part): "keep" | "card" | undefined {
  if (part.type === "image") return "keep";
  if (part.type === "file" || part.type === "subagent") return "card";
  if (part.type !== "tool") return;
  const name = toolCardName(part);
  if (
    name === "BrowserScreenshot" ||
    (part.state.status === "completed" && part.state.content?.some((item) => item.type === "image"))
  )
    return "keep";
  if (requestedStep(part)) return "keep";
  if (name === "BrowserShow" && part.state.status === "completed") return "keep";
  if (name === "PublishArtifact") return "card";
  if (name === "recording_stop" || name === "recording_status") {
    if (part.state.status !== "completed") return name === "recording_stop" ? "card" : undefined;
    const video = recordingVideo({
      content: part.state.content?.length ? part.state.content : part.state.output,
    });
    if (video?.status === "rendering") return "card";
    if (name === "recording_stop" || video?.outputPath) return "keep";
  }
  if (part.kind === "switch_mode" || QUESTION_AND_PLAN.has(name))
    return part.state.status === "pending" || part.state.status === "in_progress" ? "keep" : "card";
  return undefined;
}

/** The tool that asks a bot. */
export const ASKING_TOOL = "ask_bot";

/** An asking call, pending or answered: a chip on its quiet line. A failed one stays a card. */
const isAsk = (part: Part): part is ToolPart =>
  part.type === "tool" &&
  toolCardName(part) === ASKING_TOOL &&
  part.state.status !== "failed" &&
  part.state.status !== "cancelled";

export type TurnBlock =
  | Part
  | { type: "app-failure"; id: string; part: ToolPart; app: string }
  | { type: "asks"; id: string; parts: ToolPart[] }
  | { type: "activity"; id: string; parts: Part[] }
  | { type: "typing"; id: string };
type Parts = readonly (Part | UnknownPart)[];

/**
 * The rows never change order. Only a running chat with agent messages condenses native words.
 * In bubbles (`asks`), each run of consecutive `ask_bot` calls is one "Asked" row.
 */
export function assistantTurnContent(
  parts: Parts,
  {
    condensed = false,
    asks = false,
    appSteps,
  }: { condensed?: boolean; asks?: boolean; appSteps?: ReadonlyMap<string, string> } = {}
): TurnBlock[] {
  const rows: TurnBlock[] = [];
  let run: Extract<TurnBlock, { type: "asks" }> | undefined;
  let work: Part[] = [];
  function finishWork() {
    if (!work.length) return;
    const first = work.find((part) => part.type !== "text");
    if (first) rows.push({ type: "activity", id: first.id, parts: work });
    else {
      const writing = work.findLast((part) => part.type === "text" && part.state === "streaming");
      if (writing) rows.push({ type: "typing", id: writing.id });
    }
    work = [];
  }
  for (const raw of parts) {
    if ("raw" in raw) continue;
    const send = sentText(raw);
    const part = send ?? raw;
    if (asks && isAsk(part)) {
      if (run) run.parts.push(part);
      else {
        finishWork();
        run = { type: "asks", id: part.id, parts: [part] };
        rows.push(run);
      }
      continue;
    }
    if (part.type !== "text" || part.text.trim()) run = undefined;
    if (part.type === "text" && !part.text.trim()) {
      if (!condensed) finishWork();
      else if (part.state === "streaming") work.push(part);
      continue;
    }
    // The agent may ask again for the button already shown beneath a failed call.
    if (appSteps?.size && part.type === "tool") {
      const request = requestedStep(part);
      if (request?.step === "app" && [...appSteps.values()].includes(request.app)) continue;
    }
    const app = appSteps?.get(part.id);
    if (app && part.type === "tool") {
      finishWork();
      rows.push({ type: "app-failure", id: part.id, part, app });
    } else if (part.type === "text" ? send || !condensed : card(part)) {
      finishWork();
      rows.push(part);
    } else work.push(part);
  }
  finishWork();
  return rows;
}

export function joinAnswerText(parts: readonly TextPart[]): string {
  return parts.map((part) => part.text.trim()).join("\n\n");
}

/** Closing words, or the last send/passage when the turn finished on work or a card. */
export function answerParts(parts: Parts): TextPart[] {
  const closing: TextPart[] = [];
  let lastText: TextPart | undefined;
  let lastSend: TextPart | undefined;
  for (const raw of parts) {
    if ("raw" in raw) continue;
    const send = sentText(raw);
    const part = send ?? raw;
    if (part.type === "reasoning") continue;
    if (part.type !== "text") {
      closing.length = 0;
      continue;
    }
    if (!part.text.trim()) continue;
    if (send) {
      closing.length = 0;
      lastSend = send;
    }
    closing.push(part);
    lastText = part;
  }
  if (lastSend && closing[0] === lastSend && closing.length > 1) {
    const reply = closing.slice(1);
    return joinAnswerText(reply) === lastSend.text.trim() ? [lastSend] : reply;
  }
  const fallback = lastSend ?? lastText;
  return closing.length || !fallback ? closing : [fallback];
}

const SHORT_LINE = 160;

/**
 * A turn that only asked bots (at least one answered asking call, none refused or failed, no
 * other tool but Claude's tool loading, `ToolSearch`) with at most one short line folds into its
 * "Asked" line; longer words show as in any turn.
 */
export function onlyAskedBots(parts: Parts): boolean {
  let asked = false;
  const words: string[] = [];
  for (const raw of parts) {
    if ("raw" in raw || raw.type === "reasoning") continue;
    const part = sentText(raw) ?? raw;
    if (part.type === "text") {
      if (part.text.trim()) words.push(part.text.trim());
      continue;
    }
    if (part.type !== "tool") return false;
    const name = toolCardName(part);
    if (name === ASKING_TOOL) {
      if (part.state.status !== "completed") return false;
      asked = true;
    } else if (name !== "ToolSearch") return false;
  }
  const said = words.join("\n");
  return asked && !said.includes("\n") && said.length <= SHORT_LINE;
}

/**
 * How an ended turn folds in bubbles: under "Worked", under its "Asked" line (a turn that only
 * asked bots: that line opens to the asks, its words and its footer), or not at all.
 */
export function turnFold(
  parts: Parts,
  rows: readonly TurnBlock[],
  stays: ReadonlySet<string> | null
): "worked" | "asked" | undefined {
  if (!stays) return undefined;
  if (onlyAskedBots(parts)) return "asked";
  return rows.some((row) => !stays.has(row.id)) ? "worked" : undefined;
}

export function staysAtEnd(parts: Parts, appSteps?: ReadonlyMap<string, string>): Set<string> {
  // Folded under its "Asked" line, which is drawn from its asks row: nothing stays.
  if (onlyAskedBots(parts)) return new Set();
  const words = answerParts(parts);
  const stays = new Set(words.map((part) => part.id));
  let lastCard: Part | undefined;
  for (const part of parts) {
    if ("raw" in part) continue;
    const effective = sentText(part) ?? part;
    const kind = card(effective);
    if (kind) lastCard = part;
    if (kind === "keep" || appSteps?.has(part.id) || isAsk(part)) stays.add(part.id);
    if (effective.type === "text" && hasArtifactEmbeds(effective.text)) stays.add(part.id);
  }
  if (!words.length && lastCard) stays.add(lastCard.id);
  return stays;
}
