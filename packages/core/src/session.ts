import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import type { ModelMode, Session } from '@liminal/shared';
import { createId, emptyUsageLedger, nowIso } from '@liminal/shared';

const pendingSaves = new Map<string, Promise<void>>();
const transientRenameErrors = new Set(['EACCES', 'EBUSY', 'EEXIST', 'EPERM']);

const replaceWithRetry = async (temporary: string, target: string): Promise<void> => {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !transientRenameErrors.has(code) || attempt >= 6) throw error;
      await delay(25 * 2 ** attempt);
    }
  }
};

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
    const serialized = JSON.stringify(session, null, 2);
    const previous = pendingSaves.get(target) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(async () => {
      const temporary = `${target}.${process.pid}.${createId()}.tmp`;
      try {
        await writeFile(temporary, serialized, { encoding: 'utf8', mode: 0o600 });
        await replaceWithRetry(temporary, target);
      } finally {
        await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
    });
    pendingSaves.set(target, operation);
    try {
      await operation;
    } finally {
      if (pendingSaves.get(target) === operation) pendingSaves.delete(target);
    }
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
