import type { ApprovalHandler, ApprovalRequest, PermissionKind } from '@liminal/shared';

/** Remembers approved permission categories for the lifetime of this handler. */
export class RememberingApprovalHandler implements ApprovalHandler {
  private readonly approved = new Set<PermissionKind>();
  constructor(private readonly delegate: ApprovalHandler) {}

  isApproved(permission: PermissionKind): boolean { return this.approved.has(permission); }
  granted(): PermissionKind[] { return [...this.approved]; }
  grant(permission: PermissionKind): void { this.approved.add(permission); }
  clear(): void { this.approved.clear(); }

  async approve(request: ApprovalRequest): Promise<boolean> {
    if (request.remember !== false && this.isApproved(request.permission)) return true;
    const approved = await this.delegate.approve(request);
    if (approved && request.remember !== false) this.approved.add(request.permission);
    return approved;
  }
}
