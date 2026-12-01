// The two texts Deus writes between a chat and a bot, each with its one writer and its readers:
// the ask a bot's chat receives, and the answers its asking chat receives back.

// ---- the ask ------------------------------------------------------------------------------
// The bot's model reads it; the bot's chat splits it back into the question and the attached
// conversation. Every untrusted line is quoted, so a bare line is Deus's.

/** The package's `quote()` prefix (`@zvada/agent-server/operator`); the round-trip test holds them equal. */
const QUOTE = "  | ";
const SAME_AGENT = ` In the conversation below, "Its agent" is this same agent, the one asking you.`;
/** `from` when the bot sends itself into a workspace from its own home. */
export const FROM_HOME = "your home";
const HEADER =
  /^Deus: (?:the agent of the chat (.+?) asks you this|you ask this from (your home)) on the person's behalf\.(.*)$/;
const CONVERSATION = "That chat's conversation, oldest first:";
export const SPEAKERS = { person: "The person", agent: "Its agent" } as const;

export interface BotAsk {
  /** The asking chat, as its quoted ref. */
  from: string;
  question: string;
  conversation: { speaker: keyof typeof SPEAKERS; text: string }[];
}

/** `quote` is the package's, which the backend passes: shared code does not load the operator. */
export function composeAsk(
  { from, question, conversation }: BotAsk,
  quote: (text: string) => string
): string {
  return [
    `Deus: ${from === FROM_HOME ? `you ask this from ${FROM_HOME}` : `the agent of the chat ${from} asks you this`} on the person's behalf.${conversation.length ? SAME_AGENT : ""}`,
    quote(question),
    ...(conversation.length ? [CONVERSATION] : []),
    ...conversation.flatMap(({ speaker, text }) => [`${SPEAKERS[speaker]}:`, quote(text)]),
  ].join("\n");
}

/** The ask a seat's message carries; undefined for any other text. */
export function readAsk(text: string): BotAsk | undefined {
  const lines = text.split("\n");
  const header = HEADER.exec(lines[0] ?? "");
  if (!header || (header[3] && header[3] !== SAME_AGENT)) return undefined;
  const from = (header[1] ?? header[2])!;
  let at = 1;
  const quoted = () => {
    const taken: string[] = [];
    while (lines[at]?.startsWith(QUOTE)) taken.push(lines[at++]!.slice(QUOTE.length));
    return taken.length ? taken.join("\n") : undefined;
  };
  const question = quoted();
  if (question === undefined) return undefined;
  const conversation: BotAsk["conversation"] = [];
  if (at < lines.length && lines[at++] !== CONVERSATION) return undefined;
  while (at < lines.length) {
    const label = lines[at++];
    const speaker =
      label === `${SPEAKERS.person}:` ? "person" : label === `${SPEAKERS.agent}:` ? "agent" : null;
    if (!speaker) return undefined;
    const words = quoted();
    if (words === undefined) return undefined;
    conversation.push({ speaker, text: words });
  }
  return { from, question, conversation };
}

// ---- the answers --------------------------------------------------------------------------

/** The answers message's first line: the person's chat draws a message that starts with it as one quiet line. */
export const ANSWERS_HEADER =
  "Deus: answers from the bots you asked. Deus wrote this; the quoted words are theirs.";

/** Whether a message is Deus's answers message (its text starts with the header line). */
export const isBotAnswers = (text: string) =>
  text === ANSWERS_HEADER || text.startsWith(`${ANSWERS_HEADER}\n`);

/**
 * What the person reads of either text in one line, only where it can be Deus's: that answers
 * wait, in a row sent from a bot's chat; the question, in a bot's own chat (no other chat can
 * message it). Undefined for any other text.
 */
export const queuedWords = (
  text: string,
  where: { fromBot: boolean; inBot: boolean }
): string | undefined =>
  where.fromBot && isBotAnswers(text)
    ? "Answers from the bots you asked"
    : where.inBot
      ? readAsk(text)?.question
      : undefined;
