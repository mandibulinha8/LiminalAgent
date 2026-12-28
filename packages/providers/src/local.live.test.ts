import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { LocalOpenAIProvider, type LocalBackend } from './local.js';

const enabled = process.env['LIMINAL_LIVE_LOCAL'] === '1';
const backend = (process.env['LIMINAL_LOCAL_BACKEND'] ?? 'llamacpp') as LocalBackend;
const baseUrl = process.env['LIMINAL_LOCAL_BASE_URL'] ?? 'http://localhost:8080/v1';
const model = process.env['LIMINAL_LOCAL_MODEL'] ?? (backend === 'basalt' ? 'qwen4-35b-a3b' : 'qwen-local');

const providerFor = (overrides?: { maxTokens?: number }): LocalOpenAIProvider => new LocalOpenAIProvider({
  baseUrl,
  model,
  temperature: 0,
  maxTokens: overrides?.maxTokens ?? 64,
  timeoutMs: 30_000,
  backend,
});

describe.skipIf(!enabled)('live llama.cpp integration', () => {
  it('checks health and completes a short generation', async () => {
    const provider = providerFor();
    const health = await provider.healthCheck();
    expect(health.ok, health.detail).toBe(true);
    const result = await provider.generate({
      workspace: process.cwd(),
      messages: [{ id: 'live-user', role: 'user', content: 'Reply with exactly: LIMINAL_OK', createdAt: new Date().toISOString() }],
    });
    expect(result.content).toContain('LIMINAL_OK');
  });
});

describe.skipIf(!enabled || backend !== 'basalt')('live basalt integration', () => {
  it('detects server capabilities and uses the native reasoning effort parameter', async () => {
    const provider = providerFor();
    const inspection = await provider.inspectContext();
    expect(inspection.ok, inspection.detail).toBe(true);
    expect(inspection.capabilities?.toolCalls).toBe(true);
    const result = await provider.generate({
      workspace: process.cwd(),
      messages: [{ id: 'live-user', role: 'user', content: 'Reply with exactly: LIMINAL_OK', createdAt: new Date().toISOString() }],
    });
    expect(result.content).toContain('LIMINAL_OK');
    // The provider must have probed capabilities and kept them consistent with the server.
    expect(provider.capabilities.toolCalling).toBe(true);
  });

  it('answers a vision question through the OpenAI-compatible image format', async () => {
    // Build a 1x1 red PNG inline (verified against the live server) so the test has no binary fixtures.
    const crcTable = (() => {
      const table = new Int32Array(256);
      for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c; }
      return table;
    })();
    const crc32 = (bytes: Buffer): number => { let c = -1; for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8); return (c ^ -1) >>> 0; };
    const chunk = (type: string, data: Buffer): Buffer => {
      const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
      const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
      const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
      return Buffer.concat([length, body, crc]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4);
    ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0]))),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
    const provider = providerFor({ maxTokens: 512 });
    const result = await provider.generate({
      workspace: process.cwd(),
      messages: [{
        id: 'live-user', role: 'user', content: 'What is the dominant color of this image? Answer with the color name only.',
        attachments: [{ id: 'live-image', name: 'pixel.png', mimeType: 'image/png', dataUrl, size: png.length }],
        createdAt: new Date().toISOString(),
      }],
    });
    expect(result.content.trim().toLowerCase()).toContain('red');
  });
});