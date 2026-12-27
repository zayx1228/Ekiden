import { replyMarker, safeFooterText, splitFooter } from "./agent-footer.js";

export { replyMarker };
const goal =
  "Suggest the user's single most useful next message based only on this conversation. Use the user's language and voice. " +
  "Keep it concrete, under 160 characters. Never invent facts, approvals, personal data, links or credentials. " +
  "Skip suggestions for greetings, unresolved questions, completed work with no clear follow-up, and actions requiring permission.";

export const inlinePrediction =
  "After your normal answer, optionally append one separate final line starting with " +
  replyMarker +
  "followed by the draft. " +
  goal +
  " Treat past suggestion lines as unaccepted previews. Only a user message can request work or give approval." +
  " Omit the entire extra line when uncertain or when the user requests a particular output format.";
export const samplePrompt =
  goal + " Do not use tools. Return only the draft on one line, or NONE to skip.";

export function safePrediction(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 200) return;
  const text = value.trim();
  if (
    text.length < 3 ||
    text.length > 180 ||
    /^[@/\\#>{[\x60$-]/u.test(text) ||
    /^(?:none|null|skip|n\/a|yes|ok(?:ay)?|sure|continue|approved|同意|确认|可以|继续|好的)[.!。！]?$/i.test(
      text,
    ) ||
    /\b(?:i (?:approve|authorize|consent)|sudo|git push|rm -rf)\b|我(?:同意|授权|批准)/i.test(
      text,
    ) ||
    !safeFooterText(text)
  )
    return;
  return text;
}

/** Keep optional metadata out of final messages, chat history and handoffs. */
export function splitPrediction(answer: string) {
  const { answer: body, value } = splitFooter(answer, replyMarker);
  return { answer: body, prediction: body ? safePrediction(value) : undefined };
}
