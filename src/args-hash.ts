import { createHash } from 'node:crypto';

/**
 * One call's identity: the tool and its arguments in a canonical order (sorted keys at every level), without the
 * switches that do not change what is written (confirm, repeat). Used to bind an owner approval to the exact action
 * and to spot a create repeated by mistake.
 */
export function argsHash(tool: string, input: Record<string, unknown>): string {
  const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map(k => [k, canonical((v as Record<string, unknown>)[k])])) : v;
  const { confirm: _confirm, repeat: _repeat, ...rest } = input;
  return createHash('sha256').update(tool).update('\0').update(JSON.stringify(canonical(rest))).digest('hex');
}
