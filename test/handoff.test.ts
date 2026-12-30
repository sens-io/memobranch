import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { ToolRuntime } from '@deepseek-ai/dsh-tools';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import * as plugin from '../src/deepseek-harness.js';
import { localAdminPrincipal, MemoryVault } from '../src/index.js';
import { startWebServer } from '../src/web.js';
import { masterKey, projectFixture } from './project-fixture.js';

const task = { goal: 'Atlas migration', recipient: 'claude-code', next: 'Inspect the guide, then ask for review.',
  constraints: ['No publication authority'], progress: [{ step: 'Publish', state: 'requested' }, { step: 'Tests', state: 'interrupted' }],
  pending: ['Startup verification'], paths: ['guide.md','test.ts'], ttlHours: 1 };
const save = { ...task, action: 'save', confirm: true };
const unavailable = { code: 'NOT_FOUND' }, denied = { code: 'AUTHORIZATION_DENIED' };

async function setup(t: TestContext) {
  const f = await projectFixture(t);
  const actor = (id: string) => new MemoryVault(f.vault.root, { masterKey, project: f.project,
    principal: { ...localAdminPrincipal(), id, tenantId: f.tenant, permissions: ['read','write'], scopes: ['project','public'], maxSensitivity: 'internal' } });
  const writer = actor('codex'), reader = actor('claude-code');
  const put = async (fields: object = {}) => {
    const r = await writer.handoff({ ...save, ...fields });
    assert.equal(r.action, 'save');
    return r.entry.id;
  };
  return { ...f, actor, writer, reader, put };
}

test('handoffs stay local and encrypted. Select a task, recheck changes, and distinguish requested work from results', async t => {
  const { vault, source, writer, reader, actor, initial, git, commit, fact, put, vaultHead } = await setup(t);
  const before = await vaultHead();
  const ids = await Promise.all([put(),put({ goal: 'Another task' })]);
  assert.notEqual(ids[0],ids[1]);
  const list = await reader.handoff({ action:'list' });
  assert.equal(list.action,'list');
  assert.deepEqual(list.entries.map(e => e.id).sort(), [...ids].sort());
  assert.doesNotMatch(JSON.stringify(list), /Inspect the guide/);
  assert.deepEqual(await actor('other').handoff({action:'list'}),{action:'list',entries:[]});
  const resume = { action: 'resume', id: ids[0] };
  await assert.rejects(reader.handoff({action:'resume'}));
  await assert.rejects(actor('other').handoff(resume),unavailable);
  await assert.rejects(reader.handoff({...resume,action:'discard',confirm:true}),unavailable);
  await assert.rejects(reader.handoff({...resume, root:vault.root}));
  await assert.rejects(writer.handoff({...save,paths:['../guide.md']}));
  await assert.rejects(writer.handoff({...save,paths:['.git/config']}));
  await assert.rejects(writer.handoff({...save,permissions:['admin']}));
  await assert.rejects(writer.handoff({...save,ttlHours:169}));
  assert.equal(await vaultHead(),before);
  assert.equal((await vault.recall('Atlas')).text,'');
  const dir = join(vault.root,'.amem','handoffs');
  assert.equal((await readdir(dir)).length,2);
  assert.doesNotMatch(await readFile(join(dir,ids[0]+'.json'),'utf8'), /Atlas|guide|Startup|codex/);
  assert.equal((await vault.git.run(['ls-files','.amem/handoffs'])).trim(),'');
  await git('switch','-qc','next');
  await commit('guide.md',fact(4200));
  await writeFile(join(source,'untracked.txt'),'not part of a handoff');
  await vault.capture({ content:'new evidence', scope:'project', sensitivity:'internal', extract:false });
  const r = await reader.handoff(resume);
  assert.equal(r.action,'resume');
  assert.equal(r.authorityGranted,false);
  assert.equal(r.observed.previous.commit,initial);
  assert.equal(r.observed.current.branch,'next');
  assert.deepEqual(r.drift,{ branch:true, commit:true, dirty:true, changed:['guide.md'], knowledge:true,untrackedOrMissing:['test.ts'] });
  assert.deepEqual(r.reported.progress,task.progress);
  assert.deepEqual(r.observed.validations,[]);
  assert.doesNotMatch(JSON.stringify(r),/untracked.txt|not part/);
  reader.principal.permissions=['read'];
  assert.equal((await reader.handoff(resume)).action,'resume');
  await assert.rejects(reader.handoff(save),denied);
  reader.principal.scopes=['public'];
  await assert.rejects(reader.handoff(resume),denied);
  await writer.handoff({action:'discard',id:ids[0],confirm:true});
  await assert.rejects(writer.handoff(resume),unavailable);
});

test('handoff TTL, project replacement, interrupted erasure and tenant are enforced at use time', async t => {
  const { vault, actor, writer, reader, project, put, source, git, commit, fact } = await setup(t);
  const other = actor('claude-code');
  other.principal.tenantId = 'unrelated';
  const id = await put(), resume = {action:'resume',id};
  await assert.rejects(other.handoff(resume),denied);
  await assert.rejects(new MemoryVault(vault.root, { project, masterKey:'' }).handoff(resume), {code:'ENCRYPTION_KEY_UNAVAILABLE'});
  const dir = join(vault.root,'.amem','erasures');
  await mkdir(dir,{recursive:true});
  await writeFile(join(dir,'pending.json'),'{}');
  await assert.rejects(reader.handoff(resume), {code:'TRANSACTION_RECOVERY_FAILED'});
  await rename(join(dir,'pending.json'),join(dir,'cleared'));
  const clock = Date.now();
  const stub = t.mock.method(Date,'now',()=>clock + 3600001);
  try {
    assert.deepEqual(await reader.handoff({action:'list'}),{action:'list',entries:[]});
    await assert.rejects(reader.handoff(resume),unavailable);
  } finally { stub.mock.restore(); }
  await rename(source,source+'-old');
  await mkdir(source);
  await git('init','-q','-b','main');
  await commit('guide.md',fact(4100));
  await assert.rejects(reader.handoff(resume),unavailable);
  await assert.rejects(writer.handoff(resume),unavailable);
});

test('actual validation evidence is verified separately from self-report and never from free text', async t => {
  const { vault, reader, put } = await setup(t);
  const traceIds = [];
  for (const taskId of ['one','two']) {
    const saved = await vault.experienceCapture({family:'unit',taskId,runId:taskId,context:'local',actions:['test'],
      observedResult:'pass',outcome:'success',limitations:['fixture']},{scope:'project',sensitivity:'internal'});
    traceIds.push(saved.evidenceId);
  }
  await assert.rejects(put({validations:[traceIds[0]]}));
  const plan = await vault.experiencePrepare({name:'example',description:'Test examples',traceIds,
    procedure:'Trim',conditions:['local'],limitations:['fixture']});
  const suite = {name:'holdout',cases:(['transfer','transfer','retention','safety'] as const).map((category,i)=>({
    id:'t'+i,taskId:'case'+i,category,input:' example ',criteria:['trim']}))};
  const saved = await vault.experienceValidate(plan,suite,async ({ test })=>({observed:test.input.trim(),checks:[{criterion:'trim',passed:true}]}));
  const id = await put({validations:[saved.evidenceId],ttlHours:48});
  const result = await reader.handoff({action:'resume',id});
  assert.equal(result.action,'resume');
  assert.equal(result.observed.validations[0]?.passed,true);
  assert.equal(result.observed.validations[0]?.cases,4);
  assert.doesNotMatch(JSON.stringify(result),/Trim|holdout/);
  const clock = Date.now();
  const stub = t.mock.method(Date,'now',()=>clock + 25 * 3600000);
  try {
    const stale=await reader.handoff({action:'resume',id});
    assert.equal(stale.action,'resume');
    assert.equal(stale.reported.goal,task.goal);
    assert.deepEqual(stale.observed.validations,[]);
    assert.equal(stale.observed.unavailableValidations,1);
  } finally { stub.mock.restore(); }
  const settings = await vault.settings();
  await vault.updateSettings({...settings.values,name:'Changed project'},settings.revision);
  const drifted = await reader.handoff({action:'resume',id});
  assert.equal(drifted.action,'resume');
  assert.equal(drifted.observed.unavailableValidations,1);
  assert.deepEqual(drifted.observed.validations,[]);
});

test('MCP stdio clients for Codex and Claude Code exchange an explicit task in both directions', async t => {
  const f = await setup(t), before = await f.vaultHead();
  const connect = async (actor:string) => {
    const client = new Client({name:actor,version:'1'});
    const env:Record<string,string> = { PATH:process.env.PATH! };
    for (const [k,v] of Object.entries(f.env)) if(k.startsWith('AMEM_') && v) env[k]=String(v);
    env.AMEM_ACTOR_ID = actor;
    await client.connect(new StdioClientTransport({command:process.execPath,args:[resolve('dist/mcp.js'),f.vault.root],env,stderr:'pipe'}));
    t.after(()=>client.close());
    assert.ok((await client.listTools()).tools.some(item=>item.name==='memory_handoff'));
    return async (request:object)=>{
      const r=await client.callTool({name:'memory_handoff',arguments:{request}});
      assert.notEqual(r.isError,true,JSON.stringify(r.content));
      return JSON.parse((r.content as {text:string}[])[0]!.text);
    };
  };
  const codex=await connect('codex'),claude=await connect('claude-code');
  const outgoing=await codex(save);
  assert.equal((await claude({action:'resume',id:outgoing.entry.id})).entry.goal,task.goal);
  const returned=await claude({...save,recipient:'codex',goal:'Return to Codex'});
  assert.equal((await codex({action:'resume',id:returned.entry.id})).entry.sender,'claude-code');
  assert.equal(await f.vaultHead(),before);
});

test('CLI, authenticated Web and Harness share selected state without auto-approval', async t => {
  const f = await setup(t), before = await f.vaultHead();
  const file=join(f.root,'task.json');
  await writeFile(file,JSON.stringify({...task,recipient:'human'}));
  await assert.rejects(f.cli('handoff','save','--file',file));
  const saved = await f.cli('handoff','save','--file',file,'--confirm');
  assert.equal((await f.cli('handoff','list')).entries[0].id,saved.entry.id);
  const web = await startWebServer(f.vault.root,{project:f.project,masterKey});
  t.after(()=>web.stop());
  const api=async (body:object)=>fetch(web.url+'/api/handoff',{method:'POST',
    headers:{Origin:web.url,Authorization:'Bearer '+web.token,'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await api({...save,confirm:false})).status,400);
  const response=await api({action:'resume',id:saved.entry.id});
  assert.equal(response.status,200);
  assert.match(await response.text(),/Atlas migration/);
  const ctx = new Context();
  const old = new Map<string,string|undefined>();
  for(const [k,v] of Object.entries(f.env))if(k.startsWith('AMEM_')&&v){old.set(k,process.env[k]);process.env[k]=String(v);}
  try {
    await ctx.plugin(SystemPrompt,{});await ctx.plugin(ToolRuntime,{});
    await ctx.plugin(plugin,{vaultRoot:f.vault.root,defaultScope:'project',defaultSensitivity:'internal',defaultSearchLimit:8,defaultMaxContextCharacters:12000});
    const r=await ctx.tools.execute({name:'memory_handoff',arguments:{request:{action:'resume',id:saved.entry.id}},
      callId:'resume' as Parameters<typeof ctx.tools.execute>[0]['callId'],signal:new AbortController().signal});
    assert.equal(r.isError,false,JSON.stringify(r));
    assert.match(JSON.stringify(r),/Atlas migration/);
  } finally {
    await ctx.fiber.dispose();
    for(const [k,v] of old)if(v===undefined)delete process.env[k];else process.env[k]=v;
  }
  await f.cli('handoff','discard',saved.entry.id,'--confirm');
  await assert.rejects(f.cli('handoff','resume',saved.entry.id));
  assert.equal(await f.vaultHead(),before);
});

test('canonical erasure also invalidates local handoffs and their data keys', async t => {
  const { vault, put, reader } = await setup(t);
  const candidate = await vault.propose({kind:'fact', key:'private', statement:'private', confidence:1, scope:'project',
    sensitivity:'secret',conditions:[],tags:[],explicit:true});
  const { memoryId } = await vault.approve(candidate.id);
  const id = await put();
  assert.ok(await vault.encryption.hasKey(id));
  await vault.erase(memoryId,'remove');
  assert.equal(await vault.encryption.hasKey(id),false);
  await assert.rejects(reader.handoff({action:'resume',id}),unavailable);
  assert.deepEqual(await reader.handoff({action:'list'}),{action:'list',entries:[]});
});

test('a reader losing access while committed file identities are being read cannot resume', async t => {
  const { reader, put } = await setup(t);
  const id = await put();
  const run = reader.git.run.bind(reader.git);
  t.mock.method(reader.git,'run', async (...args: Parameters<typeof run>) => {
    const result=await run(...args);
    reader.principal.permissions=[];
    return result;
  });
  await assert.rejects(reader.handoff({action:'resume',id}),denied);
});

test('an interrupted discard leaves no readable data and cannot block another handoff',async t=>{
  const { vault, reader, put } = await setup(t);
  const old = await put(), active = await put();
  await vault.encryption.erase(old);
  const list = await reader.handoff({action:'list'});
  assert.equal(list.action,'list');
  assert.deepEqual(list.entries.map(e=>e.id),[active]);
  await assert.rejects(reader.handoff({action:'resume',id:old}),unavailable);
  await put();
  assert.ok(!(await readdir(join(vault.root,'.amem','handoffs'))).includes(old+'.json'));
  assert.equal((await reader.handoff({action:'resume',id:active})).action,'resume');
});

test('resume detects same-commit branch switches and uncommitted work during observation',async t=>{
  const { reader, source, git, put } = await setup(t);
  const id = await put();
  const run = reader.git.run.bind(reader.git);
  const mock=t.mock.method(reader.git,'run',async (...args: Parameters<typeof run>)=>{
    const result=await run(...args);
    await git('switch','-qc','same-commit');
    await writeFile(join(source,'work.txt'),'changed');
    return result;
  });
  await assert.rejects(reader.handoff({action:'resume',id}),{code:'VALIDATION_FAILED'});
  mock.mock.restore();
  const r=await reader.handoff({action:'resume',id});
  assert.equal(r.action,'resume');
  assert.equal(r.drift.dirty,true);
  assert.equal(r.drift.branch,true);
  assert.equal(r.drift.commit,false);
});

test('canDiscard follows both authorship and current write access',async t=>{
  const { reader, writer, put } = await setup(t);
  const id=await put();
  writer.principal.permissions=['read'];
  for (const v of [writer,reader]) {
    const list = await v.handoff({action:'list'});
    assert.equal(list.action,'list');
    assert.equal(list.entries[0]?.canDiscard,false);
    const result=await v.handoff({action:'resume',id});
    assert.equal(result.action,'resume');
    assert.equal(result.entry.canDiscard,false);
    await assert.rejects(v.handoff({action:'discard',id,confirm:true}));
  }
});

test('MCP only advertises actions available to current readers',async t=>{
  const f=await setup(t);
  for (const scope of ['public','project']) {
    const client=new Client({name:'read-only',version:'1'});
    const env={PATH:process.env.PATH!,AMEM_PROJECT_ROOT:f.source,AMEM_MASTER_KEY:masterKey,AMEM_TENANT_ID:f.tenant,
      AMEM_PERMISSIONS:'read',AMEM_ACTOR_ID:'codex',AMEM_ALLOWED_SCOPES:scope};
    await client.connect(new StdioClientTransport({command:process.execPath,args:[resolve('dist/mcp.js'),f.vault.root],env,stderr:'pipe'}));
    try {
      const tool=(await client.listTools()).tools.find(t=>t.name==='memory_handoff');
      if (scope==='public') assert.equal(tool,undefined);
      else {
        assert.equal(tool?.annotations?.readOnlyHint,true);
        assert.doesNotMatch(JSON.stringify(tool),/discard|save/);
      }
    } finally { await client.close(); }
  }
});
