import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { LlmClient, MemoryVault, syncSources } from '../src/index.js';

export const exec = promisify(execFile);
export const masterKey = '73'.repeat(32);
export async function projectFixture(t: TestContext) {
  await mkdir('.scratch', { recursive: true });
  const root = await realpath(await mkdtemp(resolve('.scratch/project-test-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  const source = join(root, 'source'), vaultRoot = join(root, 'vault');
  await mkdir(source);
  const git = async (...args: string[]) => (await exec('git', ['-c', 'user.name=Example', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: source, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })).stdout.trim();
  const head = () => git('rev-parse', 'HEAD');
  const commit = async (name: string, body: string) => {
    await writeFile(join(source, name), body);
    await git('add', '--', name);
    await git('commit', '-qm', 'Synthetic document update');
    return head();
  };
  const fact = (port: number) => 'Project Atlas listens on port ' + port + '.';
  await git('init', '-q', '-b', 'main');
  const initial = await commit('guide.md', fact(4100));
  const project = { root: source };
  const llm = new LlmClient({ apiKey: '', embeddingModel: '' });
  const calls: string[] = [];
  llm.wiki = async <T>(op: string, arg: object) => {
    const data = arg as { catalog: {key: string}[]; pages: {key: string; body: string}[]; sources: {id: string; body: string}[] };
    calls.push(op);
    if (op === 'navigate') return { keys: data.catalog.map(p => p.key) } as T;
    if (op === 'query') return { answer: data.pages[0]!.body.split('<!-- MEMOBRANCH_WIKI_LINKS -->')[0]!.trim(), citations: [data.pages[0]!.key], uncertainty: [] } as T;
    if (op !== 'compile') throw new Error('unexpected ' + op);
    return { pages: data.sources.map(s => ({ key: 'source:' + s.id, title: 'Atlas port', pageType: 'source', summary: 'Atlas summary',
      body: s.body.split('\n\n').at(-1)!, evidenceIds: [s.id], links: [], status: 'active', conditions: ['Atlas only'], uncertainty: [] })) } as T;
  };
  const vault = new MemoryVault(vaultRoot, { project, llm, masterKey });
  await vault.initialize('Atlas');
  const sync = () => syncSources(vault, source, { git: true, confirm: true });
  const capture = async () => {
    const entry = (await sync()).entries.find(e => e.path === 'guide.md')!;
    return vault.get(entry.evidenceId!);
  };
  const propose = async (port: number) => vault.propose({ kind: 'fact', key: 'Atlas port', statement: fact(port), scope: 'project',
    sensitivity: 'internal', confidence: 1, explicit: true, conditions: ['local'], tags: [] }, [(await capture()).path]);
  const tenant = (await vault.config()).tenantId;
  const vaultHead = async () => (await vault.git.run(['rev-parse', 'HEAD'])).trim();
  const env = { ...process.env, AMEM_PROJECT_ROOT: source, AMEM_MASTER_KEY: masterKey, AMEM_TENANT_ID: tenant, AMEM_PERMISSIONS: 'read,write,review',
    AMEM_ALLOWED_SCOPES: 'project,public', AMEM_ACTOR_ID: 'human' };
  const cli = async (...args: string[]) => JSON.parse((await exec(process.execPath, [resolve('dist/cli.js'), ...args, '--root', vaultRoot, '--json'], { env })).stdout);
  return { root, source, vault, project, llm, tenant, calls, git, sync, head, commit, fact, initial, vaultHead, propose, capture, env, cli };
}
