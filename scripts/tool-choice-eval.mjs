// Tool-choice eval: does a model, given this server's tool list and instructions, reach for the right tool first?
// Tasks and accepted answers: evals/tool-choice.json. Run after npm run build.
//   npm run eval:tools                      asks the model (needs ANTHROPIC_API_KEY; EVAL_MODEL, default claude-haiku-5-5)
//   node scripts/tool-choice-eval.mjs --prompt <file>   writes tools + tasks without answers, for any model or agent
//   node scripts/tool-choice-eval.mjs --score <file>    scores a {"<task id>": "<tool name>"} file
// Exits 1 when accuracy is under EVAL_MIN (default 0.85), 2 when nothing was run (no key, no file).
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const { tasks } = JSON.parse(readFileSync(join(root, 'evals/tool-choice.json'), 'utf8'));
const MIN = Number(process.env.EVAL_MIN ?? 0.85);

/** The full tool list a production client sees: writes on, scope set, full profile. No Shopmonkey call is made. */
async function listTools() {
  Object.assign(process.env, { SHOPMONKEY_API_KEY: 'eval-placeholder', MCP_ENABLE_WRITES: 'true', SHOPMONKEY_COMPANY_ID: 'c1', SHOPMONKEY_LOCATION_ID: 'l1' });
  delete process.env.SHOPMONKEY_TOOL_PROFILE;
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client');
  const { createServer } = await import('../dist/server.js');
  const server = createServer();
  const client = new Client({ name: 'tool-choice-eval', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  const { tools } = await client.listTools();
  const instructions = client.getInstructions?.() ?? '';
  await client.close();
  return { tools, instructions };
}

function score(picks) {
  const misses = [];
  for (const t of tasks) if (!t.expect.includes(picks[t.id])) misses.push({ id: t.id, task: t.task, picked: picks[t.id] ?? null, expect: t.expect });
  const accuracy = (tasks.length - misses.length) / tasks.length;
  process.stdout.write(`${JSON.stringify({ tasks: tasks.length, right: tasks.length - misses.length, accuracy: Number(accuracy.toFixed(3)), misses }, null, 2)}\n`);
  return accuracy;
}

const [mode, file] = process.argv.slice(2);
if ((mode === '--score' || mode === '--prompt') && !file) {
  process.stderr.write(`${mode} needs a file path\n`);
  process.exit(2);
}
if (mode === '--score') {
  process.exit(score(JSON.parse(readFileSync(file, 'utf8'))) >= MIN ? 0 : 1);
}

const { tools, instructions } = await listTools();
if (mode === '--prompt') {
  writeFileSync(file, JSON.stringify({
    instructions,
    tools: tools.map(t => ({ name: t.name, description: t.description, arguments: Object.keys(t.inputSchema?.properties ?? {}) })),
    tasks: tasks.map(t => ({ id: t.id, task: t.task })),
  }, null, 2));
  process.stdout.write(`wrote ${tools.length} tools and ${tasks.length} tasks to ${file}\n`);
  process.exit(0);
}

const key = process.env.ANTHROPIC_API_KEY;
if (!key) {
  process.stdout.write('ANTHROPIC_API_KEY is not set: nothing run. Use --prompt and --score to run it with another model.\n');
  process.exit(2);
}
const model = process.env.EVAL_MODEL ?? 'claude-haiku-5-5';
const apiTools = tools.map(t => ({ name: t.name, description: t.description ?? '', input_schema: t.inputSchema }));
// The tool list and instructions are the same for every task: cache them after the first call.
apiTools[apiTools.length - 1].cache_control = { type: 'ephemeral' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function ask(task) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: AbortSignal.timeout(60_000),
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': process.env.ANTHROPIC_VERSION ?? '2023-06-01' },
      body: JSON.stringify({
        model, max_tokens: 512, system: instructions, tools: apiTools,
        tool_choice: { type: 'any', disable_parallel_tool_use: true },
        messages: [{ role: 'user', content: task }],
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) return body.content?.find(c => c.type === 'tool_use')?.name ?? null;
    if ((res.status === 429 || res.status >= 500) && attempt < 4) { await sleep(2_000 * 2 ** attempt); continue; }
    process.stderr.write(`API ${res.status} ${body?.error?.message ?? ''}: nothing scored\n`);
    process.exit(2);
  }
}
const picks = {};
for (const t of tasks) picks[t.id] = await ask(t.task);
process.exit(score(picks) >= MIN ? 0 : 1);
