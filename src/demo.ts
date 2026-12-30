import { probeDemoVault } from './onboarding.js';
import { randomBytes } from 'node:crypto';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { LlmClient } from './llm.js';
import { MemoryVault } from './vault.js';
import { startWebServer, type WebHandle } from './web.js';
import { localAdminPrincipal } from './policy.js';
import { AgentMemoryError } from './errors.js';

class DemoClient extends LlmClient {
  constructor() { super({ apiKey: '', baseUrl: 'http://127.0.0.1:1', model: 'offline-demo', embeddingModel: '' }); }

  override async wiki<T>(operation: 'navigate' | 'compile' | 'query' | 'lint', input: object, before?: () => void | Promise<void>): Promise<T> {
    await before?.();
    const data = input as { catalog: { key: string }[]; sources: { id: string; body: string }[];
      pages: { key: string; body: string }[]; maxPages: number };
    if (operation === 'navigate') return { keys: data.catalog.filter(p => p.key.startsWith('source:')).slice(0, data.maxPages).map(p => p.key) } as T;
    if (operation === 'lint') return { suggestions: [] } as T;
    if (operation === 'query') {
      const pages = data.pages.slice(0, 5);
      return { answer: '离线演示 · 已读取的来源摘录\n' + pages.map(p => p.body.split('<!-- MEMOBRANCH_WIKI_LINKS -->')[0]!.slice(0, 300)).join('\n'),
        citations: pages.map(p => p.key), uncertainty: ['仅展示原文节选，未调用语言模型。'] } as T;
    }
    return { pages: data.sources.map(source => ({
      key: 'source:' + source.id, pageType: 'source', title: '演示来源 · ' + source.id,
      summary: Array.from(source.body.replace(/[\x00-\x1f\x7f]+/g, ' ')).slice(0,120).join(''), body: Array.from(source.body).slice(0,2000).join(''), evidenceIds: [source.id],
      links: [], status: 'active', conditions: ['仅用于本机演示'], uncertainty: []
    })) } as T;
  }
}

export function startDemo(port = 0): Promise<WebHandle> {return openDemo(port,false);}
export function checkDemoClient() {return openDemo(0,true);}
async function openDemo(port:number,verify:true):ReturnType<typeof probeDemoVault>;
async function openDemo(port:number,verify:false):Promise<WebHandle>;
async function openDemo(port:number,verify:boolean):Promise<WebHandle|Awaited<ReturnType<typeof probeDemoVault>>> {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new AgentMemoryError('CONFIG_INVALID', 'Invalid demo port');
  const root = await mkdtemp(resolve(tmpdir(), 'memobranch-demo-'));
  const identity = await lstat(root);
  const cleanup = async () => {
    const current = await lstat(root);
    if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
      throw new AgentMemoryError('VALIDATION_FAILED', 'Demo directory changed. Automatic deletion refused');
    }
    await rm(root, { recursive: true, force: true });
  };
  try {
    const options = { isolatedGit: true, masterKey: randomBytes(32).toString('hex'), llm: new DemoClient(),
      principal: localAdminPrincipal({ id: 'demo', name: 'Demo' }), sharedWikiConfig: '', port };
    const vault = new MemoryVault(root, options);
    await vault.initialize('离线演示 · 退出后删除 · 请勿输入真实数据');
    const defaults = { scope: 'project' as const, sensitivity: 'internal' as const };
    const source = await vault.capture({ ...defaults, extract: false, content: 'Atlas 的每日备份保留 7 天。每周五在测试环境执行恢复演练。' });
    await vault.wikiIngest({ evidenceIds: [source.evidenceId], apply: true });
    const proposal = { ...defaults, confidence: 1, explicit: true, conditions: [], tags: [], kind: 'fact' as const };
    const approved = await vault.propose({ ...proposal, key: 'Atlas 备份', statement: 'Atlas 的每日备份保留 7 天。' }, [source.evidencePath]);
    await vault.approve(approved.id);
    await vault.propose({ ...proposal, key: verify ? 'Atlas 演练 UnapprovedDrillProbe' : 'Atlas 演练', statement: 'Atlas 每周五在测试环境执行恢复演练。' }, [source.evidencePath]);
    if(verify){
      const result=await probeDemoVault(root,(await vault.config()).tenantId);
      await cleanup();
      return result;
    }
    const server = await startWebServer(root, options);
    let stopping: Promise<void> | undefined;
    return { ...server, stop: () => stopping ??= server.stop().then(cleanup) };
  } catch (error) { await cleanup(); throw error; }
}
