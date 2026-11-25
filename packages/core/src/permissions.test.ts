import { describe, expect, it } from 'vitest';
import type { ApprovalRequest } from '@liminal/shared';
import { RememberingApprovalHandler } from './permissions.js';

const request = (permission: ApprovalRequest['permission'], tool: string): ApprovalRequest => ({ permission, tool, input: {}, reason: 'test' });

describe('RememberingApprovalHandler', () => {
  it('asks once per approved permission category for one launch', async () => {
    const seen: string[] = [];
    const approvals = new RememberingApprovalHandler({ approve: async (value) => { seen.push(value.tool); return true; } });
    await expect(approvals.approve(request('write', 'write_file'))).resolves.toBe(true);
    await expect(approvals.approve(request('write', 'edit_file'))).resolves.toBe(true);
    await expect(approvals.approve(request('shell', 'run_command'))).resolves.toBe(true);
    expect(seen).toEqual(['write_file', 'run_command']);
    expect(approvals.granted()).toEqual(['write', 'shell']);
  });

  it('does not remember denials and can be cleared', async () => {
    let calls = 0;
    const approvals = new RememberingApprovalHandler({ approve: async () => { calls++; return calls > 1; } });
    await expect(approvals.approve(request('cloud', 'cloud_handoff'))).resolves.toBe(false);
    await expect(approvals.approve(request('cloud', 'cloud_handoff'))).resolves.toBe(true);
    expect(calls).toBe(2);
    approvals.clear();
    expect(approvals.isApproved('cloud')).toBe(false);
  });

  it('asks every time for explicitly one-off decisions', async () => {
    let calls = 0;
    const approvals = new RememberingApprovalHandler({ approve: async () => { calls++; return true; } });
    await approvals.approve({ ...request('cloud', 'codex_quota_fallback'), remember: false });
    await approvals.approve({ ...request('cloud', 'codex_quota_fallback'), remember: false });
    expect(calls).toBe(2);
    expect(approvals.isApproved('cloud')).toBe(false);
  });

  it('accepts an explicit permission granted by a higher-level confirmation', async () => {
    let calls = 0;
    const approvals = new RememberingApprovalHandler({ approve: async () => { calls++; return true; } });
    approvals.grant('cloud');
    await expect(approvals.approve(request('cloud', 'cloud_handoff'))).resolves.toBe(true);
    expect(calls).toBe(0);
    expect(approvals.granted()).toContain('cloud');
  });
});
