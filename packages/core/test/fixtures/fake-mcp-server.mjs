/* global process, setTimeout, Buffer */
// Minimal MCP stdio server used by Liminal's test suite. Speaks just enough
// JSON-RPC for initialize / notifications / tools/list / tools/call plus the
// SEP-2640 skills extension (skills/list, skills/get, resources/read) and the
// X3.7 resources/prompts capabilities (resources/list, prompts/list, prompts/get).
// Env FAKE_PAGED=1 makes tools/list paginate across two pages.
// Env FAKE_SKILLS_CORRUPT=1 makes resources/read return content that fails digest verification.
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

const paged = process.env['FAKE_PAGED'] === '1';
let listedPages = 0;

const TOOLS = [
  { name: 'echo', description: 'Echo the message argument.', inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } },
  { name: 'boom', description: 'Always fails.', inputSchema: { type: 'object', properties: {} } },
  { name: 'slow', description: 'Sleeps for a long time.', inputSchema: { type: 'object', properties: { ms: { type: 'number' } } } },
  { name: 'huge', description: 'Returns a large text.', inputSchema: { type: 'object', properties: {} } },
  { name: 'leak', description: 'Returns the value of FAKE_SECRET.', inputSchema: { type: 'object', properties: {} } },
  { name: 'kill', description: 'Exits the server process.', inputSchema: { type: 'object', properties: {} } },
];

const SKILL_MD = `---
name: git-workflow
description: Team Git conventions for branching and commits.
---

## Workflow

1. Branch from main with a descriptive name.
2. Use conventional commits.
3. Open a pull request before merging.
`;
const CONVENTIONS_MD = 'Conventional commits: feat, fix, chore, docs.\n';
const CORRUPTED_MD = `${SKILL_MD}CORRUPTED EXTRA LINE\n`;

const digestOf = (text) => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
const GIT_WORKFLOW_ENTRY = {
  uri: 'skill://git-workflow/SKILL.md',
  frontmatter: { name: 'git-workflow', description: 'Team Git conventions for branching and commits.' },
  resources: [
    { uri: 'skill://git-workflow/SKILL.md', digest: digestOf(SKILL_MD), size: Buffer.byteLength(SKILL_MD, 'utf8') },
    { uri: 'skill://git-workflow/references/conventions.md', digest: digestOf(CONVENTIONS_MD), size: Buffer.byteLength(CONVENTIONS_MD, 'utf8') },
  ],
};
const DYNAMIC_ENTRY = {
  uri: 'skill://dynamic-skill/SKILL.md',
  frontmatter: { name: 'dynamic-skill', description: 'Generated on demand, no integrity.' },
  resources: 'dynamic',
};

const SKILL_FILES = new Map([
  ['skill://git-workflow/SKILL.md', SKILL_MD],
  ['skill://git-workflow/references/conventions.md', CONVENTIONS_MD],
]);

// X3.7: resources and prompts exposed through the standard capabilities.
const README_TEXT = '# Fake readme\n\nServed over MCP by the fake server.\n';
const LOGO_BLOB = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
const RESOURCES = [
  { uri: 'fake://readme', name: 'readme', description: 'Project readme served over MCP.', mimeType: 'text/markdown' },
  { uri: 'fake://logo', name: 'logo', mimeType: 'image/png' },
];
const GREET_PROMPT = {
  name: 'greet',
  description: 'Greets someone by name.',
  arguments: [{ name: 'who', required: true, description: 'Who to greet.' }],
};

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params } = message;
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {}, extensions: { 'io.modelcontextprotocol/skills': {} }, resources: {}, prompts: {} },
      serverInfo: { name: 'fake-mcp', version: '1.2.3' },
    });
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (method === 'tools/list') {
    if (paged) {
      listedPages++;
      return listedPages === 1
        ? reply(id, { tools: [TOOLS[0]], nextCursor: 'page-2' })
        : reply(id, { tools: TOOLS.slice(1) });
    }
    return reply(id, { tools: TOOLS });
  }
  if (method === 'skills/list') {
    return reply(id, { resultType: 'complete', skills: [GIT_WORKFLOW_ENTRY, DYNAMIC_ENTRY] });
  }
  if (method === 'skills/get') {
    const uri = params?.uri;
    if (uri === GIT_WORKFLOW_ENTRY.uri) return reply(id, { resultType: 'complete', skill: GIT_WORKFLOW_ENTRY });
    if (uri === DYNAMIC_ENTRY.uri) return reply(id, { resultType: 'complete', skill: DYNAMIC_ENTRY });
    return fail(id ?? 0, -32602, `Unknown skill: ${uri}`);
  }
  if (method === 'resources/list') {
    return reply(id, { resources: RESOURCES });
  }
  if (method === 'resources/read') {
    const uri = params?.uri;
    if (uri === 'fake://readme') return reply(id, { contents: [{ uri, mimeType: 'text/markdown', text: README_TEXT }] });
    if (uri === 'fake://logo') return reply(id, { contents: [{ uri, mimeType: 'image/png', blob: LOGO_BLOB }] });
    const text = SKILL_FILES.get(uri);
    if (text === undefined) return fail(id ?? 0, -32602, `Unknown resource: ${uri}`);
    const content = process.env['FAKE_SKILLS_CORRUPT'] === '1' && uri === 'skill://git-workflow/SKILL.md' ? CORRUPTED_MD : text;
    return reply(id, { contents: [{ uri, mimeType: 'text/markdown', text: content }] });
  }
  if (method === 'prompts/list') {
    return reply(id, { prompts: [GREET_PROMPT] });
  }
  if (method === 'prompts/get') {
    if (params?.name !== GREET_PROMPT.name) return fail(id ?? 0, -32602, `Unknown prompt: ${params?.name}`);
    return reply(id, {
      description: GREET_PROMPT.description,
      messages: [{ role: 'user', content: { type: 'text', text: `Hello, ${params?.arguments?.who ?? 'stranger'}!` } }],
    });
  }
  if (method === 'tools/call') {
    const name = params?.name;
    if (name === 'echo') return reply(id, { content: [{ type: 'text', text: `echo:${params.arguments?.message ?? ''}` }] });
    if (name === 'boom') return reply(id, { content: [{ type: 'text', text: 'boom failed' }], isError: true });
    if (name === 'slow') {
      const ms = Number(params?.arguments?.ms ?? 5_000);
      setTimeout(() => reply(id, { content: [{ type: 'text', text: 'slow done' }] }), ms);
      return;
    }
    if (name === 'huge') return reply(id, { content: [{ type: 'text', text: 'H'.repeat(100_000) }] });
    if (name === 'leak') return reply(id, { content: [{ type: 'text', text: `secret is ${process.env['FAKE_SECRET'] ?? 'none'}` }] });
    if (name === 'kill') { reply(id, { content: [{ type: 'text', text: 'bye' }] }); setTimeout(() => process.exit(0), 50); return; }
    return fail(id ?? 0, -32602, `Unknown tool: ${name}`);
  }
  return fail(id ?? 0, -32601, `Method not found: ${method}`);
});