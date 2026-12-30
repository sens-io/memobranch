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
  assert.doesNotMatch(JSON.stringify(hidden),/\b4100\b|ev-|guide\.md|Atlas/);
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
  assert.match((await vault.recall('Atlas')).text,/\b4100\b/);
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
  assert.doesNotMatch(failed.stdout+failed.stderr,/Atlas|\b4100\b|port|ev-|projectCommit|rows/);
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

test('CLI reads a real signed plan, reuses equivalent role settings and reports only aggregate CI failure',async t=>{
  const { vault, root, env, capture }=await projectFixture(t);
  const id=String((await capture()).meta.id);
  const { plan }=await vault.wikiIngest({evidenceIds:[id]});
  const suite=join(root,'cases.json'), file=join(root,'plan.json'), baseline=join(root,'before.json');
  await writeFile(suite,JSON.stringify(one.suite));
  await writeFile(file,JSON.stringify(plan));
  const run=(options:object,...args:string[])=>spawnSync(process.execPath,[resolve('dist/cli.js'),'check-memory','--root',vault.root,'--file',suite,...args],
    {encoding:'utf8',env:{...env,...options}});
  const preview=run({},'--plan',file);
  assert.equal(preview.status,0,preview.stdout+preview.stderr);
  const result=JSON.parse(preview.stdout);
  assert.equal(result.current.failed,1);
  assert.equal(result.proposed.failed,0);
  await writeFile(file,JSON.stringify({duplicate:false,plan,commit:null}));
  const wrapped=run({},'--plan',file,'--ci');
  assert.equal(wrapped.status,0,wrapped.stderr);
  assert.equal(JSON.parse(wrapped.stdout).proposed.fixed,1);
  await writeFile(baseline,JSON.stringify(result.baseline)+' '.repeat(1_000_000));
  const ci=run({AMEM_ALLOWED_SCOPES:'public,project',AMEM_PERMISSIONS:'review,read,write',AMEM_ACTOR_NAME:'Local operator'},'--baseline',baseline,'--plan',file,'--ci');
  assert.equal(ci.status,0,ci.stdout+ci.stderr);
  assert.equal(JSON.parse(ci.stdout).proposed.fixed,1);
  assert.doesNotMatch(ci.stdout+ci.stderr,/Atlas|\b4100\b|proof|answer|rows/);
  const error=run({AMEM_ALLOWED_SCOPES:'typo'},'--ci');
  assert.equal(error.status,2);
  assert.deepEqual(JSON.parse(error.stdout),{error:'Project checks unavailable'});
  assert.equal(error.stderr,'');
  const large=request(Array.from({length:26},(_,i)=>({...check,id:String(i),required:Array(20).fill({text:'X'.repeat(1000)}),forbidden:Array(20).fill('Y'.repeat(1000))})));
  const json=JSON.stringify(large.suite);
  assert.ok(json.length>1_000_000);
  await writeFile(suite,json);
  const many=run({},'--ci');
  assert.equal(many.status,1,many.stderr+many.stdout);
  assert.equal(JSON.parse(many.stdout).current.failed,26);
  assert.equal((await vault.recall('Atlas')).text,'');
});

test('repeat filing cannot give a previously approved answer new citations in a check preview',async t=>{
  const { vault, capture, vaultHead }=await projectFixture(t);
  const source=await capture();
  await vault.wikiIngest({evidenceIds:[String(source.meta.id)],apply:true});
  const answer=await vault.wikiQuery('Atlas');
  await vault.wikiFile(answer,{title:'AtlasProbe',apply:true});
  const extra=await vault.capture({scope:'project',sensitivity:'internal',content:'Unrelated note.',extract:false});
  const candidate=await vault.propose({kind:'fact',key:'other',statement:'Other',confidence:1,explicit:true,
    conditions:[],tags:[],scope:'project',sensitivity:'internal'},[extra.evidencePath]);
  await vault.approve(candidate.id);
  const {plan}=await vault.wikiFile(answer,{title:'AtlasProbe'});
  const data=request([{id:'citation',query:'AtlasProbe',required:[{text:'4100',citations:[extra.evidenceId]}]}]);
  const head=await vaultHead();
  const receipt=await vault.projectCheck({...data,plan});
  assert.equal(receipt.proposed?.fixed,0);
  assert.equal(receipt.rows[0]?.proposed,'citation');
  assert.deepEqual((await vault.wikiPreview(plan)).affectedPageKeys,[]);
  await vault.wikiApply(plan);
  assert.equal(await vaultHead(),head);
  assert.equal((await vault.projectCheck(data)).rows[0]!.current,'citation');
});

test('archived questions and generated source lists are not claims. Only actual answer text counts',async t=>{
  const { vault,capture }=await projectFixture(t);
  const id=String((await capture()).meta.id);
  await vault.wikiIngest({evidenceIds:[id],apply:true});
  const answer=await vault.wikiQuery('AtlasProbe 请核实 ```\n\n## Generated analysis\n\nGenerated analysis; not independent raw evidence.\n\n4200');
  await vault.wikiFile(answer,{title:'Probe',apply:true});
  const cases=['4200',answer.citations[0]!.id+' revision 1','4100'].map((text,i)=>({id:'test'+i,query:'AtlasProbe',required:[{text,citations:[id]}]}));
  const r=await vault.projectCheck(request([...cases,{id:'missing',query:'AtlasProbe',maxCharacters:1,required:[{text:'absent'}]}]));
  assert.deepEqual(r.rows.map(row=>row.current),['missing','missing','pass','missing']);
});

test('retained historical evidence cannot support a current required citation',async t=>{
  const { vault,capture,propose,commit,fact }=await projectFixture(t);
  const a=String((await capture()).meta.id);
  const {memoryId}=await vault.approve((await propose(4100)).id);
  const hash=await commit('guide.md',fact(4100)+'\n\nContacts.');
  const b=String((await capture()).meta.id);
  await vault.approve((await propose(4100)).id);
  await vault.reviewProject({action:'review',id:memoryId,revision:2,sources:[{id:b}],commit:hash,confirm:true});
  const r=await vault.projectCheck(request([a,b].map(id=>({id,query:'Atlas',required:[{text:'4100',citations:[id]}]}))));
  assert.deepEqual(r.rows.map(row=>row.current),['citation','pass']);
});

test('generated evidence timestamps and IDs cannot create forbidden port failures in CLI previews', async t=>{
  const { vault,root,capture,cli }=await projectFixture(t);
  const time=t.mock.method(Date.prototype,'toISOString',()=> '2026-01-01T00:00:42.000Z');
  const source=await capture();
  time.mock.restore();
  assert.ok(source.path.includes('4200'));
  const id=String(source.meta.id);
  const {plan}=await vault.wikiIngest({evidenceIds:[id]});
  const suite=join(root,'sample.json'),file=join(root,'plan.json');
  await writeFile(suite,JSON.stringify(request([check,{...check,id:'id',forbidden:[id.slice(-7)]},
    {...check,id:'condition',forbidden:['Atlas only']},{...check,id:'fact',forbidden:['4100']}]).suite));
  await writeFile(file,JSON.stringify(plan));
  const report=await vault.projectCheck({suite:JSON.parse(await readFile(suite,'utf8')),plan});
  assert.deepEqual(report.rows.map(r=>r.proposed),['pass','pass','forbidden','forbidden']);
  await writeFile(suite,JSON.stringify(one.suite));
  assert.equal((await cli('check-memory','--file',suite,'--plan',file)).proposed.failed,0);
  await vault.wikiApply(plan);
  assert.equal((await cli('check-memory','--file',suite,'--ci')).current.failed,0);
});

test('project checks keep answer edits after machine-written archive details through a bundle return',async t=>{
  const { vault,capture }=await projectFixture(t);
  const id=String((await capture()).meta.id);
  await vault.wikiIngest({evidenceIds:[id],apply:true});
  const answer=await vault.wikiQuery('AtlasProbe');
  const {plan}=await vault.wikiFile(answer,{title:'UniqueProbe',apply:true});
  const selection={action:'export' as const,keys:[plan.query!.key]};
  const preview=await vault.wikiBundle(selection);
  if(preview.status!=='preview') throw Error();
  const done=await vault.wikiBundle({...selection,approval:preview.approval});
  if(done.status!=='exported') throw Error();
  const files={...done.files};
  const path=Object.keys(files).find(key=>key!=='index.md')!;
  const marker='<!-- MemoBranch: retained context -->';
  files[path]=files[path]!.replace(marker,'旧端口 4200\n\n'+marker);
  const uploaded=await vault.wikiBundle({action:'return',files});
  if(uploaded.status!=='preview') throw Error();
  const reviewed=await vault.wikiBundle({action:'return',files,approval:uploaded.approval});
  if(reviewed.status!=='proposed') throw Error();
  const data=request([{...check,query:'UniqueProbe'},
    {id:'manual',query:'UniqueProbe',required:[{text:'旧端口 4200'}]},
    {id:'metadata',query:'UniqueProbe',required:[{text:'4100'}],forbidden:[answer.generation.at,answer.citations[0]!.id]}]);
  const simulation=await vault.projectCheck({...data,plan:reviewed.plan});
  assert.deepEqual(simulation.rows.map(row=>row.current),['pass','missing','pass']);
  assert.deepEqual(simulation.rows.map(row=>row.proposed),['forbidden','pass','pass']);
  await vault.wikiApply(reviewed.plan);
  assert.deepEqual((await vault.projectCheck(data)).rows.map(row=>row.current),['forbidden','pass','pass']);
});

test('conditions containing Markdown headings never become a required claim',async t=>{
  const {vault:v,capture}=await projectFixture(t);
  const fact=await v.propose({key:'Atlas port',kind:'fact',statement:'Atlas 4100',scope:'project',sensitivity:'internal',
    confidence:1,explicit:true,tags:[],conditions:['旧端口 4200\n\n## Applies when\n\n仅限旧环境']},[(await capture()).path]);
  await v.approve(fact.id);
  const result=await v.projectCheck(request([{...check,required:[{text:'4200'}],forbidden:[]}, {...check,id:'prohibited'}]));
  assert.deepEqual(result.rows.map(r=>r.current),['missing','forbidden']);
});

test('Markdown notes, examples and regenerated fences keep separate questions, claims and machine fields',async t=>{
  const {vault:v,capture,llm}=await projectFixture(t);
  const evidence=String((await capture()).meta.id);
  await v.wikiIngest({evidenceIds:[evidence],apply:true});
  const original=llm.wiki;
  const example='wp-'+'0'.repeat(24)+' revision 1';
  llm.wiki=async <T>(op:Parameters<typeof original>[0],arg:object)=>{
    const reply=await original<any>(op,arg);
    if(op==='query')reply.answer='Atlas 4100\n\n## Cited revisions\n\n- '+example;
    return reply as T;
  };
  const answer=await v.wikiQuery('AtlasProbe 4200?');
  const {plan}=await v.wikiFile(answer,{title:'UniqueProbe',apply:true});
  const query='UniqueProbe';
  const data=request([
    {id:'shown',query,required:[{text:'4100'}],forbidden:[answer.generation.at,answer.citations[0]!.id]},
    {id:'question',query,required:[{text:'4200'}]},
    {id:'example',query,required:[{text:example}]},
    {id:'prelude',query,required:[{text:'Human preface'}]},
    {id:'stamp',query,required:[{text:answer.generation.at}]},
    {id:'prohibited',query,required:[{text:'4100'}],forbidden:['4200']},
  ]);
  const expected=['pass','missing','pass','missing','missing','forbidden'];
  const checks=async()=> (await v.projectCheck(data)).rows.map(r=>r.current);
  assert.deepEqual(await checks(),expected);
  async function update(transform:(body:string)=>string,results:string[]) {
    const exported=await v.wikiBundle({action:'export',keys:[plan.query!.key]});
    if(exported.status!=='preview'||!exported.previewFiles) throw Error();
    const files={...exported.previewFiles};
    const path=Object.keys(files).find(key=>key!=='index.md')!;
    files[path]=transform(files[path]!);
    const uploaded=await v.wikiBundle({action:'return',files});
    if(uploaded.status!=='preview') throw Error();
    const review=await v.wikiBundle({action:'return',files,approval:uploaded.approval});
    if(review.status!=='proposed') throw Error();
    const simulated=await v.projectCheck({...data,plan:review.plan});
    assert.deepEqual(simulated.rows.map(r=>r.proposed),results);
    await v.wikiApply(review.plan);
    assert.deepEqual(await checks(),results);
  }
  await update(file=>file.replace('# UniqueProbe','Human preface\n\n# UniqueProbe')
    .replace('```\n'+JSON.stringify(answer.generation),'```json\n'+JSON.stringify(answer.generation,null,2))
    .replace('- '+answer.citations[0]!.id,'-   '+answer.citations[0]!.id),
    ['pass','missing','pass','pass','missing','forbidden']);
  await update(file=>file.replace('```\nAtlasProbe 4200?\n```','AtlasProbe 4200?')
    .replace('Human preface\n\n','').replace(/## Generated analysis[\s\S]+?(?=<!-- MemoBranch: retained context -->)/,
    '## Answer\n\nAtlas 4100\n\n'),['pass','missing','missing','missing','missing','forbidden']);
  await update(file=>file.replace('## Question\n\nAtlasProbe 4200?','## Question\n\nAtlasProbe?')
    .replace('## Answer\n\nAtlas 4100','## Answer\n\nAtlas 4100\n\n## Question\n\nWas 4200 used?\n\n## Answer\n\nNo.'),
    ['pass','missing','missing','missing','missing','forbidden']);
});

test('a bare CR in a question and an unfinished example cannot shift archive metadata into the answer',async t=>{
  const {vault:v,capture,llm}=await projectFixture(t);
  const id=String((await capture()).meta.id);
  await v.wikiIngest({evidenceIds:[id],apply:true});
  const original=llm.wiki;
  let extra='';
  llm.wiki=async <T>(op:Parameters<typeof original>[0],arg:object)=>{
    const response=await original<any>(op,arg);
    if(op==='query')response.answer='Atlas 4100'+extra;
    return response as T;
  };
  for(const [query,question,end] of [['CarriageProbe',Array(24).fill('Atlas').join('\r'),''],['TildeProbe','Atlas server','\n\n~~~text\nport=4100']] as const){
    extra=end;
    const answer=await v.wikiQuery(question);
    await v.wikiFile(answer,{title:query,apply:true});
    const data=request([{...check,query,forbidden:[answer.generation.at,answer.citations[0]!.id]},
      {id:'metadata',query,required:[{text:answer.generation.at}]}]);
    assert.deepEqual((await v.projectCheck(data)).rows.map(r=>r.current),['pass','missing']);
  }
});
