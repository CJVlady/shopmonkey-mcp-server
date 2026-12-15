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

const MARK = /^🤖\s*AI(?:-[A-Z])?\s*(?:\|\s*)?/u;

/**
 * The note text with the agent's letter: an existing "🤖 AI | ..." becomes "🤖 AI-C | ...", any other text gets
 * "🤖 AI-C | " in front. A text that already carries a letter, or a call from an unknown client, is left as it is.
 */
export function markNote(text: string, letter: AgentLetter | null = agentLetter()): string {
  if (!letter) return text;
  if (/^🤖\s*AI-[A-Z]\b/u.test(text)) return text;
  const rest = text.replace(MARK, '');
  return `🤖 AI-${letter} | ${rest}`;
}
