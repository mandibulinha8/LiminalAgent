import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ModelMode, Session } from '@liminal/shared';
import { createId, emptyUsageLedger, nowIso } from '@liminal/shared';

export class SessionStore {
  constructor(private readonly directory: string) {}
  async create(workspace: string, mode: ModelMode, title = 'New session'): Promise<Session> {
    const now = nowIso();
    const session: Session = { schemaVersion: 1, id: createId(), workspace: path.resolve(workspace), title, createdAt: now, updatedAt: now, mode, messages: [], routing: [], toolSummaries: [], taskState: { facts: [], unresolvedErrors: [], verifiedOutcomes: [] }, usage: emptyUsageLedger() };
    await this.save(session); return session;
  }
  async save(session: Session): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    session.updatedAt = nowIso();
    const target = path.join(this.directory, `${session.id}.json`);
    const temporary = `${target}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(session, null, 2), { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, target);
  }
  async load(id: string): Promise<Session> {
    if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new Error('Invalid session identifier');
    const value = JSON.parse(await readFile(path.join(this.directory, `${id}.json`), 'utf8')) as Session;
    if (value.schemaVersion !== 1) throw new Error(`Unsupported session schema: ${String((value as any).schemaVersion)}`);
    return value;
  }
  async delete(id: string): Promise<void> {
    if (!/^[a-zA-Z0-9-]+$/.test(id)) throw new Error('Invalid session identifier');
    await unlink(path.join(this.directory, `${id}.json`));
  }
  async list(): Promise<Array<Pick<Session, 'id' | 'title' | 'workspace' | 'updatedAt' | 'mode'>>> {
    try {
      const entries = await readdir(this.directory);
      const sessions = await Promise.all(entries.filter((entry) => entry.endsWith('.json')).map(async (entry) => this.load(entry.slice(0, -5))));
      return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(({ id, title, workspace, updatedAt, mode }) => ({ id, title, workspace, updatedAt, mode }));
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  }
}
