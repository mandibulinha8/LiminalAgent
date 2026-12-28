import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const servers: Array<ReturnType<typeof createServer>> = [];
afterEach(async () => Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())))));

function run(command: string, args: string[], cwd: string, stdinData?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end(stdinData ?? '');
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** Config + fake server shared by the headless CLI tests. */
async function startFakeServer(responses: string[]): Promise<{ server: ReturnType<typeof createServer>; port: number; requests: () => number }> {
  let requests = 0;
  const server = createServer((request, response) => {
    if (request.url === '/v1/models') { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"data":[]}'); return; }
    if (request.url !== '/v1/chat/completions') { response.writeHead(404); response.end(); return; }
    request.resume();
    const body = responses[Math.min(requests, responses.length - 1)] ?? '';
    requests++;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(body);
    response.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Test server did not bind to TCP');
  return { server, port: address.port, requests: () => requests };
}

const questionConfig = (port: number): string => JSON.stringify({
  model: { mode: 'local', local: { baseUrl: `http://127.0.0.1:${port}/v1`, model: 'fake' }, cloud: {} },
  routing: {}, permissions: { fileEdits: 'allow', shell: 'deny', cloud: 'deny' }, context: {}, sessions: {}, logging: { level: 'silent' },
});

describe('CLI end-to-end', () => {
  it('executes a local model tool call and completes headlessly', async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      if (request.url === '/v1/models') { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"data":[]}'); return; }
      if (request.url !== '/v1/chat/completions') { response.writeHead(404); response.end(); return; }
      request.resume(); requests++;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (requests === 1) {
        response.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","function":{"name":"write_file","arguments":"{\\"path\\":\\"created.txt\\",\\"content\\":\\"made by liminal\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n');
      } else {
        response.write('data: {"choices":[{"delta":{"content":"Created and verified created.txt."},"finish_reason":"stop"}]}\n\n');
      }
      response.end('data: [DONE]\n\n');
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test server did not bind to TCP');

    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-cli-'));
    await writeFile(path.join(workspace, 'liminal.config.json'), JSON.stringify({
      model: { mode: 'local', local: { baseUrl: `http://127.0.0.1:${address.port}/v1`, model: 'fake' }, cloud: {} },
      routing: {}, permissions: { fileEdits: 'allow', shell: 'deny', cloud: 'deny' }, context: {}, sessions: {}, logging: { level: 'silent' },
    }), 'utf8');
    const repository = path.resolve(import.meta.dirname, '../../..');
    const tsx = path.join(repository, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const cli = path.join(repository, 'apps', 'cli', 'src', 'index.ts');
    const result = await run(process.execPath, [tsx, cli, '--model', 'local', '--no-stream', 'create created.txt'], workspace);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Created and verified created.txt.');
    expect(await readFile(path.join(workspace, 'created.txt'), 'utf8')).toBe('made by liminal');
    expect(requests).toBe(2);
  });

  const questionCall = 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-q","function":{"name":"question","arguments":"{\\"questions\\":[{\\"header\\":\\"Scope\\",\\"prompt\\":\\"Full or partial?\\",\\"options\\":[{\\"label\\":\\"Full scope\\"},{\\"label\\":\\"Partial scope\\"}]}]}"}}]},"finish_reason":"tool_calls"}]}\n\n';
  const repositoryRoot = path.resolve(import.meta.dirname, '../../..');
  const tsxCli = path.join(repositoryRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const cliEntry = path.join(repositoryRoot, 'apps', 'cli', 'src', 'index.ts');

  it('answers a question tool call from simulated stdin and completes headlessly', async () => {
    const fake = await startFakeServer([questionCall, 'data: {"choices":[{"delta":{"content":"Done with the Full scope."},"finish_reason":"stop"}]}\n\n']);
    servers.push(fake.server);
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-cli-question-'));
    await writeFile(path.join(workspace, 'liminal.config.json'), questionConfig(fake.port), 'utf8');
    const result = await run(process.execPath, [tsxCli, cliEntry, '--model', 'local', '--no-stream', 'ask me'], workspace, '1\n');

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Full or partial?');
    expect(result.stdout).toContain('1) Full scope');
    expect(result.stdout).toContain('Done with the Full scope.');
    expect(fake.requests()).toBe(2);
  });

  it('completes the run when the question is dismissed by stdin EOF', async () => {
    const fake = await startFakeServer([questionCall, 'data: {"choices":[{"delta":{"content":"Continued without an answer."},"finish_reason":"stop"}]}\n\n']);
    servers.push(fake.server);
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-cli-dismiss-'));
    await writeFile(path.join(workspace, 'liminal.config.json'), questionConfig(fake.port), 'utf8');
    const result = await run(process.execPath, [tsxCli, cliEntry, '--model', 'local', '--no-stream', 'ask me'], workspace);

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Continued without an answer.');
    expect(fake.requests()).toBe(2);
  });
});
