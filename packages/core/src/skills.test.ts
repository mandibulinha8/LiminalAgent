import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { defaultConfig } from '@liminal/config';
import type { GenerationRequest, GenerationResult, ModelProvider } from '@liminal/shared';
import { AgentEngine } from './agent.js';
import { parseSkillFrontmatter, SkillCatalog } from './skills.js';
import { createSkillTool, ToolRegistry } from './tools.js';
import { SessionStore } from './session.js';

const isolatedHome = async (): Promise<string> => mkdtemp(path.join(tmpdir(), 'liminal-skills-home-'));
const writeSkill = async (file: string, content: string): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
};

describe('skill frontmatter', () => {
  it('parses keys, nested metadata, quotes, and booleans', () => {
    const { data, body } = parseSkillFrontmatter(`---
name: "Git Release"
description: Prepare releases
disable-model-invocation: true
metadata:
  opencode/autoinvoke: false
---

## Workflow

1. Read references/release-policy.md.
`);
    expect(data['name']).toBe('Git Release');
    expect(data['description']).toBe('Prepare releases');
    expect(data['disable-model-invocation']).toBe(true);
    expect((data['metadata'] as Record<string, unknown>)['opencode/autoinvoke']).toBe(false);
    expect(body).toContain('## Workflow');
  });

  it('treats files without frontmatter as a plain body', () => {
    const { data, body } = parseSkillFrontmatter('# Plain\n\nBody text');
    expect(data).toEqual({});
    expect(body).toBe('# Plain\n\nBody text');
  });
});

describe('SkillCatalog discovery', () => {
  it('finds flat, directory, and nested group skills with path-derived ids', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-skills-'));
    const home = await isolatedHome();
    await writeSkill(path.join(workspace, '.opencode', 'skills', 'review.md'), '---\ndescription: Review code\n---\nREVIEW BODY');
    await writeSkill(path.join(workspace, '.opencode', 'skills', 'git-release', 'SKILL.md'), '---\ndescription: Prepare releases\n---\nRELEASE BODY');
    await writeSkill(path.join(workspace, '.opencode', 'skills', 'git-release', 'scripts', 'changelog.ts'), 'console.log(1);');
    await writeSkill(path.join(workspace, '.opencode', 'skills', 'teams', 'deploy', 'SKILL.md'), '---\ndescription: Deploy\n---\nDEPLOY BODY');
    await writeSkill(path.join(workspace, '.opencode', 'skills', '.hidden', 'SKILL.md'), '---\ndescription: Hidden\n---\nHIDDEN');
    await writeSkill(path.join(workspace, '.opencode', 'skills', 'node_modules', 'x', 'SKILL.md'), '---\ndescription: Vendor\n---\nVENDOR');
    const catalog = await SkillCatalog.discover(workspace, [], { homeDir: home });
    expect(catalog.list().map((skill) => skill.id)).toEqual(['deploy', 'git-release', 'review']);
    expect(catalog.get('review')?.body).toBe('REVIEW BODY');
    expect(catalog.get('git-release')?.supportingFiles).toEqual(['scripts/changelog.ts']);
  });

  it('lets project sources override global sources with the same id', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-skills-'));
    const home = await isolatedHome();
    await writeSkill(path.join(home, '.config', 'opencode', 'skills', 'review.md'), '---\ndescription: Global review\n---\nGLOBAL');
    await writeSkill(path.join(workspace, '.opencode', 'skills', 'review.md'), '---\ndescription: Project review\n---\nPROJECT');
    const catalog = await SkillCatalog.discover(workspace, [], { homeDir: home });
    expect(catalog.get('review')?.body).toBe('PROJECT');
  });

  it('does not advertise skills without a description but still loads them by id', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-skills-'));
    const home = await isolatedHome();
    await writeSkill(path.join(workspace, '.opencode', 'skills', 'secret.md'), '---\nname: Secret\n---\nBODY');
    const catalog = await SkillCatalog.discover(workspace, [], { homeDir: home });
    expect(catalog.list()).toHaveLength(0);
    expect(catalog.get('secret')?.body).toBe('BODY');
  });

  it('honors autoinvoke metadata and disable-model-invocation', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-skills-'));
    const home = await isolatedHome();
    await writeSkill(path.join(workspace, '.opencode', 'skills', 'a.md'), '---\ndescription: A\nmetadata:\n  opencode/autoinvoke: false\n---\nA');
    await writeSkill(path.join(workspace, '.opencode', 'skills', 'b.md'), '---\ndescription: B\ndisable-model-invocation: true\n---\nB');
    await writeSkill(path.join(workspace, '.opencode', 'skills', 'c.md'), '---\ndescription: C\nmetadata:\n  opencode/autoinvoke: false\ndisable-model-invocation: false\n---\nC');
    const catalog = await SkillCatalog.discover(workspace, [], { homeDir: home });
    expect(catalog.list().map((skill) => skill.id)).toEqual([]);
    expect(catalog.get('a')?.autoInvoke).toBe(false);
    expect(catalog.get('b')?.autoInvoke).toBe(false);
    expect(catalog.get('c')?.autoInvoke).toBe(false);
  });

  it('includes configured local directories with the highest precedence', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-skills-'));
    const home = await isolatedHome();
    const shared = path.join(workspace, 'shared-skills');
    await writeSkill(path.join(shared, 'team', 'SKILL.md'), '---\ndescription: Team skill\n---\nTEAM');
    await writeSkill(path.join(workspace, '.opencode', 'skills', 'team', 'SKILL.md'), '---\ndescription: Project team\n---\nPROJECT-TEAM');
    const catalog = await SkillCatalog.discover(workspace, ['./shared-skills'], { homeDir: home });
    expect(catalog.get('team')?.body).toBe('TEAM');
  });

  it('downloads HTTP catalog entries, enforces same-origin, and refreshes on version change', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-skills-'));
    const home = await isolatedHome();
    let version = 1;
    let bodyText = 'RELEASE V1';
    let fileFetches = 0;
    const fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === 'https://catalog.test/skills/index.json') {
        return new Response(JSON.stringify({ skills: [{ name: 'git-release', version: String(version), files: ['SKILL.md', 'references/policy.md', 'https://evil.test/steal.md', '../escape.md'] }] }), { status: 200 });
      }
      if (url === 'https://catalog.test/skills/git-release/SKILL.md') { fileFetches++; return new Response(`---\ndescription: Release ${version}\n---\n${bodyText}`, { status: 200 }); }
      if (url === 'https://catalog.test/skills/git-release/references/policy.md') { fileFetches++; return new Response('POLICY', { status: 200 }); }
      return new Response('not found', { status: 404 });
    }) as typeof globalThis.fetch;
    const first = await SkillCatalog.discover(workspace, ['https://catalog.test/skills/'], { homeDir: home, fetch });
    expect(first.get('git-release')?.body).toBe('RELEASE V1');
    expect(first.get('git-release')?.supportingFiles).toEqual(['references/policy.md']);
    const cached = path.join(workspace, '.liminal', 'skills-cache');
    expect(first.get('git-release')?.baseDir.startsWith(cached)).toBe(true);
    bodyText = 'RELEASE V2';
    version = 2;
    const second = await SkillCatalog.discover(workspace, ['https://catalog.test/skills/'], { homeDir: home, fetch });
    expect(second.get('git-release')?.body).toBe('RELEASE V2');
    expect(fileFetches).toBe(4);
  });
});

describe('skill tool', () => {
  it('loads a skill by id and rejects unknown ids', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-skills-'));
    const home = await isolatedHome();
    await writeSkill(path.join(workspace, '.opencode', 'skills', 'release', 'SKILL.md'), '---\nname: Git Release\ndescription: Prepare releases\n---\n## Workflow\n\n1. Bump the version.');
    await writeSkill(path.join(workspace, '.opencode', 'skills', 'release', 'references', 'policy.md'), 'POLICY');
    const catalog = await SkillCatalog.discover(workspace, [], { homeDir: home });
    const tool = createSkillTool(catalog);
    expect(tool.permission).toBe('read');
    const loaded = await tool.execute({ id: 'release' }, { workspace, timeoutMs: 1_000 });
    expect(loaded.ok).toBe(true);
    expect(loaded.output).toContain('Skill loaded: Git Release (release)');
    expect(loaded.output).toContain('1. Bump the version.');
    expect(loaded.output).toContain('references/policy.md');
    const unknown = await tool.execute({ id: 'nope' }, { workspace, timeoutMs: 1_000 });
    expect(unknown.ok).toBe(false);
    expect(unknown.errorKind).toBe('validation');
    expect(unknown.output).toContain('Unknown skill: nope');
  });

  it('caps the supporting file sample at ten entries', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-skills-'));
    const home = await isolatedHome();
    const base = path.join(workspace, '.opencode', 'skills', 'many', 'references');
    await writeSkill(path.join(workspace, '.opencode', 'skills', 'many', 'SKILL.md'), '---\ndescription: Many files\n---\nBODY');
    for (let index = 0; index < 14; index++) await writeSkill(path.join(base, `file-${index}.md`), `FILE ${index}`);
    const catalog = await SkillCatalog.discover(workspace, [], { homeDir: home });
    const loaded = await catalog.renderLoad('many', workspace);
    // Lexicographic sample of ten: file-0, file-1, file-10..file-13, file-2..file-5.
    expect(loaded).toContain('file-5.md');
    expect(loaded).not.toContain('file-6.md');
    expect(loaded).not.toContain('- SKILL.md');
  });
});

describe('agent skills integration', () => {
  it('advertises skills and honors @mentions in the objective', async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'liminal-agent-skills-'));
    const home = await isolatedHome();
    await writeSkill(path.join(workspace, '.opencode', 'skills', 'review', 'SKILL.md'), '---\ndescription: Review changes for bugs\n---\nREVIEW STEPS: check errors first.');
    const requests: GenerationRequest[] = [];
    class QueueProvider implements ModelProvider {
      readonly id = 'mock';
      readonly kind = 'local' as const;
      readonly capabilities = { streaming: true, toolCalling: true, usage: true };
      private queue: GenerationResult[] = [{ content: 'Done', toolCalls: [] }];
      async generate(request: GenerationRequest): Promise<GenerationResult> {
        requests.push(request);
        return this.queue.shift() ?? { content: 'Done', toolCalls: [] };
      }
    }
    const local = new QueueProvider();
    const catalog = await SkillCatalog.discover(workspace, [], { homeDir: home });
    const config = defaultConfig(); config.model.mode = 'local';
    const approvals = { approve: async () => true };
    const engine = new AgentEngine({
      config, local, cloud: { id: 'cloud', kind: 'cloud', capabilities: { streaming: true, toolCalling: true, usage: true }, generate: async () => ({ content: '', toolCalls: [] }) } as ModelProvider,
      tools: new ToolRegistry([], { read: 'allow', write: 'allow', shell: 'allow', git: 'allow', cloud: 'ask', mcp: 'allow', plugin: 'allow', web: 'allow' }, approvals),
      sessions: new SessionStore(path.join(workspace, '.sessions')), approvals, skills: catalog,
    });
    await engine.run('review the changes @review', { workspace });
    const system = requests[0]?.messages[0]?.content ?? '';
    expect(system).toContain('Available skills');
    expect(system).toContain('- review: Review changes for bugs');
    expect(system).toContain('REVIEW STEPS: check errors first.');
  });
});