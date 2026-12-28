import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { configSchema, defaultConfig, findIgnoredMcpKeys, loadConfig } from './index.js';

const localServer = { type: 'local', command: ['node', 'server.js'] } as const;
const remoteServer = { type: 'remote', url: 'https://mcp.example.com/rpc' } as const;

describe('mcp config section', () => {
  const parseWith = (mcp: unknown) => configSchema.parse({ ...defaultConfig(), mcp });

  it('accepts the explicit { servers: {...} } shape', () => {
    const parsed = parseWith({ servers: { fake: localServer } });
    expect(parsed.mcp['fake']).toMatchObject({ type: 'local', command: ['node', 'server.js'], enabled: true });
  });

  it('accepts OpenCode\'s direct { name: {...} } map', () => {
    const parsed = parseWith({ fake: localServer, remote: remoteServer });
    expect(Object.keys(parsed.mcp).sort()).toEqual(['fake', 'remote']);
    expect(parsed.mcp['remote']).toMatchObject({ type: 'remote', url: 'https://mcp.example.com/rpc', enabled: true });
  });

  it('defaults to an empty server map', () => {
    expect(defaultConfig().mcp).toEqual({});
  });

  it('rejects servers without a valid type', () => {
    expect(() => parseWith({ fake: { command: ['x'] } })).toThrow();
  });

  it('identifies non-server keys such as OpenCode codemode', () => {
    expect(findIgnoredMcpKeys({ mcp: { codemode: { enabled: true }, fake: localServer } })).toEqual(['codemode']);
    expect(findIgnoredMcpKeys({ mcp: { servers: { fake: localServer }, codemode: {} } })).toEqual(['codemode']);
    expect(findIgnoredMcpKeys({})).toEqual([]);
    expect(findIgnoredMcpKeys({ mcp: { fake: localServer } })).toEqual([]);
  });

  it('drops non-server keys while parsing and warns on load', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-mcp-config-'));
    await writeFile(path.join(workspace, 'liminal.config.json'), JSON.stringify({
      model: { local: {}, cloud: {} },
      mcp: { codemode: { enabled: true }, fake: localServer },
    }), 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const parsed = await loadConfig(workspace);
      expect(Object.keys(parsed.mcp)).toEqual(['fake']);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0]!.join(' ')).toMatch(/codemode/);
    } finally { warn.mockRestore(); }
  });

  it('tolerates a UTF-8 BOM in the config file (Windows editors)', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-mcp-config-'));
    await writeFile(path.join(workspace, 'liminal.config.json'), `\uFEFF${JSON.stringify({ model: { local: {}, cloud: {} } })}`, 'utf8');
    const parsed = await loadConfig(workspace);
    expect(parsed.model.local.backend).toBe('llamacpp');
  });
});

describe('mcp permissions', () => {
  it('defaults the mcp permission category to ask', () => {
    expect(defaultConfig().permissions.mcp).toBe('ask');
  });
});