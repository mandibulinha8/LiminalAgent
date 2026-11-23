import { describe, expect, it } from 'vitest';
import { isSensitivePath, redactSensitiveText } from './privacy.js';

describe('cloud privacy', () => {
  it('redacts common credential forms', () => {
    const value = redactSensitiveText('API_KEY=super-secret\nAuthorization: Bearer abc.def.ghi\n{"password":"hunter2"}\nsk-proj-abcdefghijklmnopqrstuvwxyz\npostgres://admin:p4ss@db/test\nAKIAIOSFODNN7EXAMPLE\neyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature');
    expect(value).not.toContain('super-secret');
    expect(value).not.toContain('abc.def.ghi');
    expect(value).not.toContain('hunter2');
    expect(value).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(value).not.toContain('admin:p4ss');
    expect(value).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(value).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(value).toContain('[REDACTED');
  });

  it('recognizes sensitive paths and bounds text', () => {
    expect(isSensitivePath('.env.local')).toBe(true);
    expect(isSensitivePath('config/credentials.json')).toBe(true);
    expect(isSensitivePath('src/config.ts')).toBe(false);
    expect(redactSensitiveText('x'.repeat(1000), 200).length).toBeLessThanOrEqual(220);
  });
});
