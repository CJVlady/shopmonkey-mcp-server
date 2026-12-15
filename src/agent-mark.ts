// Which AI wrote a note, visible in Shopmonkey itself: the AI works under the owner's own Shopmonkey user, so the
// app's activity log shows the owner either way. Notes this server writes for a client it recognises start with
// "🤖 AI-C" (Claude) or "🤖 AI-G" (ChatGPT). They still start with "🤖 AI", the shop's marker for agent notes.
import { currentCaller } from './journal.js';

export type AgentLetter = 'C' | 'G';

/** C for a Claude client, G for ChatGPT, null for anything else (a script with the static token, an unknown client). */
export function agentLetter(client: string | null | undefined = currentCaller()?.client): AgentLetter | null {
  if (!client) return null;
  if (/claude/i.test(client)) return 'C';
  if (/chatgpt|openai|\bgpt\b/i.test(client)) return 'G';
  return null;
}

// The shop's marker at the start of a note: the robot (with or without its emoji variation selector), "AI", an
// optional letter, then a space, a bar or the end. "🤖 AIrbag" or "🤖 AI-Generated" is text, not the marker.
const MARK = /^🤖\uFE0F?\s*AI(?:-[A-Z])?(?=\s|\||$)\s*(?:\|\s*)?/u;

/**
 * The note text with the writing agent's letter: "🤖 AI | ..." becomes "🤖 AI-C | ...", any other text gets
 * "🤖 AI-C | " in front, and a letter already there is replaced by the real one (a note cannot claim another agent).
 * A call from an unknown client is left as it is. The letter comes from the OAuth client's own name: it says which
 * agent wrote the note, it does not authenticate it.
 */
export function markNote(text: string, letter: AgentLetter | null = agentLetter()): string {
  if (!letter) return text;
  return `🤖 AI-${letter} | ${text.replace(MARK, '')}`;
}
