import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { localAdminPrincipal, MemoryVault } from '../src/index.js';
import { startWebServer } from '../src/web.js';
import { projectFixture } from './project-fixture.js';

const request = (cases:object[],actor='human')=>({ suite:{ name:'Synthetic Atlas', actor, cases } });
const check = { id:'port', query:'Atlas', required:[{text:'4100'}],forbidden:['4200'] };
const one = request([check]);
const invalid = { code:'VALIDATION_FAILED' };

test('memory checks distinguish missing, forbidden, wrong supporting record, authority and budget',async t=>{
  const { vault, propose, initial, capture, tenant, project, vaultHead, calls } = await projectFixture(t);
  const ev = await capture();
  await vault.approve((await propose(4100)).id);
  const other=await vault.capture({content:'Atlas label',scope:'project',sensitivity:'internal',extract:false});
  const fact=await vault.propose({ key:'Atlas label', kind:'fact',statement:'Atlas label is teal',scope:'project',sensitivity:'internal',
    confidence:1,explicit:true,tags:[],conditions:[] },[other.evidencePath]);
  await vault.approve(fact.id);
  const before=await vaultHead();
  const r=await vault.projectCheck(request([
    {...check,required:[{text:'PORT   ４１００',citations:[ev.meta.id]}]},
    {...check,id:'wrong',required:[{text:'4100',citations:[other.evidenceId]}]},
    {...check,id:'budget',maxCharacters:10},
    {...check,id:'forbid',forbidden:['4100']},
    {...check,id:'missing',required:[{text:'unrecorded'}]},
    {id:'refuse',query:'UnknownX',expect:'empty'},
    {id:'warning',query:'UnknownX',expect:'withheld'},
    {id:'unexpected',query:'Atlas',expect:'empty'},
    {id:'not-a-refusal',query:'Atlas',expect:'empty',maxCharacters:1},
    {...check,id:'metadata',required:[{text:String(ev.meta.id)}]},
  ]));
  assert.deepEqual(r.rows.map(item=>item.current),['pass','citation','budget','forbidden','missing','abstained','no-warning','unexpected','budget','missing']);
  assert.equal(r.current.failed,8);
  assert.equal(r.baseline.projectCommit,initial);
  assert.equal(r.baseline.vaultCommit,before);
  assert.equal(await vaultHead(),before);
  assert.equal(calls.length,0);
  const restricted = new MemoryVault(vault.root,{project,principal:{...localAdminPrincipal(),id:'reader',tenantId:tenant,permissions:['read'],maxSensitivity:'public',scopes:['public']}});
  const hidden=await restricted.projectCheck(request([{query:'Atlas',id:'refuse',expect:'empty'}],'reader'));
  assert.equal(hidden.current.failed,0);
  assert.doesNotMatch(JSON.stringify(hidden),/4100|ev-|guide\.md|Atlas/);
  await assert.rejects(restricted.projectCheck(one),invalid);
  await assert.rejects(new MemoryVault(vault.root).projectCheck(one),invalid);
  await assert.rejects(new MemoryVault(vault.root,{project:{...project,mode:'preview'}}).projectCheck(one),invalid);
});

test('signed baselines compare compatible approved snapshots and require evidence for withholding',async t=>{
  const { vault, initial, propose, commit, fact, git }=await projectFixture(t);
  const a=await vault.projectCheck(one);
  assert.equal(a.current.failed,1);
  await vault.approve((await propose(4100)).id);
  const b=await vault.projectCheck({...one,baseline:a.baseline});
  assert.equal(b.current.fixed,1);
  assert.equal(b.rows[0]?.previous,'missing');
  await git('switch','-qc','other');
  await commit('guide.md',fact(4200));
  const c=await vault.projectCheck({...one,baseline:b.baseline});
  assert.equal(c.current.regressions,1);
  assert.equal((await vault.projectCheck(request([{query:'Atlas',id:'check-withheld',expect:'withheld'}]))).current.failed,0);
  await assert.rejects(vault.projectCheck({...one,baseline:{...c.baseline,outcomes:['pass']}}),invalid);
  await assert.rejects(vault.projectCheck({...request([{...check,query:'another'}]),baseline:b.baseline}),invalid);
  await assert.rejects(vault.projectCheck({suite:{...one.suite,commit:initial}}),invalid);
  await assert.rejects(vault.projectCheck(request([check,check])),invalid);
  await assert.rejects(vault.projectCheck({...one,run:'not-a-real-option'}),invalid);
  await assert.rejects(vault.projectCheck(request([{...check,expect:'empty'}])),invalid);
});

test('proposed Wiki pages participate in identical ranking and citations without touching the first canonical page',async t=>{
  const { vault, capture, calls, vaultHead, project, tenant }=await projectFixture(t);
  const ev=await capture(), id=String(ev.meta.id);
  const {plan}=await vault.wikiIngest({evidenceIds:[id]});
  assert.ok(plan);
  const before=await vaultHead(), n=calls.length;
  const suite=request([{...check,required:[{text:'4100',citations:[id]}]}, {id:'empty',query:'Atlas',expect:'empty'}]);
  const result=await vault.projectCheck({...suite,plan});
  assert.deepEqual(result.rows.map(r=>[r.current,r.proposed]),[['missing','pass'],['abstained','unexpected']]);
  assert.equal(result.proposed?.fixed,1);
  assert.equal(result.proposed?.regressions,1);
  assert.deepEqual(result.baseline.outcomes,['missing','abstained']);
  assert.equal(await vaultHead(),before);
  assert.equal((await vault.recall('Atlas')).text,'');
  assert.equal(calls.length,n);
  const reader=new MemoryVault(vault.root,{project,principal:{...localAdminPrincipal(),tenantId:tenant,permissions:['read']}});
  await assert.rejects(reader.projectCheck({...one,plan}),{code:'AUTHORIZATION_DENIED'});
  await assert.rejects(vault.projectCheck({...one,plan:{...plan,pages:[{...plan.pages[0],body:'rewritten'}]}}),invalid);
  await vault.wikiApply(plan);
  const actual=await vault.projectCheck({...suite,baseline:result.baseline});
  assert.deepEqual(actual.rows.map(r=>r.current),result.rows.map(r=>r.proposed));
  await assert.rejects(vault.projectCheck({...suite,plan}),invalid);
});

test('proposal changing a body replaces the current version for testing, without cross-contamination',async t=>{
  const { vault, capture, vaultHead }=await projectFixture(t);
  const id=String((await capture()).meta.id);
  const first=await vault.wikiIngest({ evidenceIds:[id],apply:true });
  const original=vault.llm.wiki;
  vault.llm.wiki=async <T>(op:Parameters<typeof original>[0],data:object)=>{
    const result=await original<any>(op,data);
    if(op==='compile')result.pages.push({...first.plan!.pages[0],body:'Atlas listens on port 4200.',
      evidenceIds:[id,...result.pages[0].evidenceIds]});
    return result as T;
  };
  const { plan }=await vault.wikiCorrect(first.plan!.pages[0]!.key,'Update the example to 4200',{expectedRevision:1});
  const before=await vaultHead();
  const testData=request([check,{id:'new',query:'Atlas',required:[{text:'4200'}],forbidden:['4100']}]);
  const simulation=await vault.projectCheck({...testData,plan});
  assert.equal(await vaultHead(),before);
  assert.deepEqual(simulation.rows.map(row=>row.current),['pass','forbidden']);
  assert.deepEqual(simulation.rows.map(row=>row.proposed),['forbidden','pass']);
  assert.match((await vault.recall('Atlas')).text,/4100/);
  await vault.wikiApply(plan);
  assert.deepEqual((await vault.projectCheck(testData)).rows.map(row=>row.current),simulation.rows.map(row=>row.proposed));
});

test('CLI CI returns aggregate-only outcomes, including failures. Web uses the same signed baseline',async t=>{
  const { vault, env, root, propose, project }=await projectFixture(t);
  const file=join(root,'private-suite.json'), baseline=join(root,'snapshot.json');
  await writeFile(file,JSON.stringify(one.suite));
  const run=(...args:string[])=>spawnSync(process.execPath,[resolve('dist/cli.js'),'check-memory','--root',vault.root,'--file',file,...args],{encoding:'utf8',env});
  const failed=run('--ci');
  assert.equal(failed.status,1,failed.stderr);
  assert.equal(JSON.parse(failed.stdout).current.failed,1);
  assert.doesNotMatch(failed.stdout+failed.stderr,/Atlas|4100|port|ev-|projectCommit|rows/);
  const snapshot=run('--snapshot');
  await writeFile(baseline,snapshot.stdout);
  await vault.approve((await propose(4100)).id);
  const passed=run('--baseline',baseline,'--ci');
  assert.equal(passed.status,0,passed.stdout+passed.stderr);
  assert.equal(JSON.parse(passed.stdout).current.fixed,1);
  const unavailable=run('--ci','--plan',join(root,'unknown.json'));
  assert.equal(unavailable.status,2);
  assert.doesNotMatch(unavailable.stdout+unavailable.stderr,/unknown\.json|private-suite|Atlas/);
  const web=await startWebServer(vault.root,{project,principal:{...localAdminPrincipal(),tenantId:env.AMEM_TENANT_ID,
    permissions:['read','write','review'],scopes:['project','public'],maxSensitivity:'internal',name:'human'}});
  t.after(()=>web.stop());
  const api=await fetch(web.url+'/api/project-check',{method:'POST',headers:{Origin:web.url,Authorization:'Bearer '+web.token,'Content-Type':'application/json'},
    body:JSON.stringify({...one,baseline:JSON.parse(await readFile(baseline,'utf8'))})});
  const r=await api.json() as any;
  assert.equal(api.status,200,JSON.stringify(r));
  assert.equal(r.result.current.fixed,1);
});
