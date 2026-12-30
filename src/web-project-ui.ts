export const projectStyle = String.raw`
.project-summary { display:flex; align-items:center; justify-content:space-between; gap:14px; flex-wrap:wrap; }
.project-summary code { color:var(--mint); font:14px var(--mono); }
.project-list { margin:20px 0 0 6px; padding-left:21px; border-left:1px solid #395182; min-width:0; }
.project-item { position:relative; padding:14px 0; min-width:0; border-top:1px solid var(--line); overflow-wrap:anywhere; }
.project-reference { display:block; white-space:normal; overflow-wrap:anywhere; user-select:all; margin:8px 0; }
.project-item::before { position:absolute; content:""; width:9px; height:9px; border-radius:50%; background:#ffda94; left:-26px; top:25px; box-shadow:0 0 0 5px var(--surface); }
.project-item.current::before { background:var(--mint); }
.project-item.current .project-status { color:var(--mint); }
.project-status { color:#ffda94; font-weight:600; }
.project-item summary { margin:4px 0 0; }
.project-item details { padding:8px 0; }
.project-item .actions { margin:8px 0; }
`;

export const projectScript = String.raw`
async function projectView(){
 const epoch=generation,status=await api('project-status');
 const out=el('div'), box=card('当前代码版本','仅核对已提交文件。切换分支或提交后，请重新读取。');
 const bar=el('div','project-summary');
 bar.append(el('code','',status.configured?'HEAD  '+status.commit.slice(0,12):'未绑定 Git 项目'),
  button('重新核对',()=>navigate('projectView')));
 box.append(bar);out.append(box);
 if(!status.configured)box.append(empty('在启动工作台的环境设置 AMEM_PROJECT_ROOT，指向已授权的 Git 工作目录。关联其他工作目录时另设 AMEM_PROJECT_WORKTREE。'));
 else {
  const list=el('div','project-list'), names={current:'来源一致',changed:'引用有变',missing:'文件缺失',unverified:'无法核对',historical:'仅作历史参考'};
  const pending=status.checks.filter(c=>c.status!=='current').length;
  box.append(el('p','muted',(status.mode==='preview'?'仅预览，仍返回旧记录':'自动暂缓不适用的记录')+' · 已核对 '+status.checks.length+' 条 · '+pending+' 条需关注'));
  if(!status.checks.length)box.append(empty('还没有来自 Git 指南的已批准记忆。先同步该项目的文档，再按来源批准候选或 Wiki 提案。'));
  for(const item of status.checks.sort((a,b)=>Number(a.status==='current')-Number(b.status==='current'))){
   const row=el('section','project-item '+item.status), head=el('div','project-summary');
   head.append(el('strong','',item.title||item.id),el('span','project-status',names[item.status]));
   row.append(head,el('small','muted',item.id+' · v'+item.revision));
   const actions=el('div','actions');actions.append(button('查看记录',()=>openDocument(item.id,()=>navigate('projectView'))));
   for(const ref of item.sources)actions.append(button(ref.id+' · '+names[ref.status]+(ref.match==='paragraph'?' · 段落':''),()=>openDocument(ref.id)));
   row.append(actions);
   if(item.either)row.append(el('p','muted','已核准两个文件版本。只有与当前提交一致的来源才是本次引用。重新保存下方审核会替换此选择。'));
   if(can('review')&&item.reviewable&&item.alternate){
    const {from,to}=item.alternate;
    const choice=el('div','actions');
    choice.append(button('查看原版 · '+from,()=>openDocument(from)),button('查看当前版 · '+to,()=>openDocument(to)),
     actionButton('确认两个版本通用','project-review',{action:'both',id:item.id,revision:item.revision,commit:status.commit,from,to}));
    row.append(el('p','muted','请核对这两个版本都支持原结论与全部条件。此操作只认可这两份完整文件。'),choice);
   }
   if(can('review')&&item.reviewable&&item.sources.length){
    const detail=el('details');detail.append(el('summary','','审核适用范围'));
    const fields=item.sources.map((s,i)=>['p'+i,s.id+' · 支持段落（从 1 起，留空核对全文，填 0 只保留为旧来源）','text',s.status==='historical'&&item.status!=='historical'?'0':'',undefined,true]);
    fields.push(['history','只保留为历史参考','checkbox',item.status==='historical']);
    detail.append(form(fields,'保存审核',async data=>{
     if(epoch!==generation)return;
     const sources=item.sources.flatMap((s,i)=>{
      const value=data['p'+i].trim();
      if(value==='0')return [];
      if(value&&!/^[1-9]\d*$/.test(value))throw Error('段落编号须为正整数。');
      return [{id:s.id,...(value?{paragraph:Number(value)}:{})}];
     });
     if(!confirm('确认核对过引用及其限制条件，并将本次审核保存到 Git 历史？'))return;
     await api('project-review',{action:'review',id:item.id,revision:item.revision,commit:status.commit,sources,historical:data.history,confirm:true});
     if(epoch===generation)await navigate('projectView');
    }));
    row.append(detail);
   }
   list.append(row);
  }
  box.append(list);
 }
 const lookup=card('试读记忆','输入一个具体问题，检查 Agent 能收到哪些已批准的内容。');
 lookup.append(form([['query','项目问题'],['detail','返回层级','text','auto',['auto','full','overview','index']],
   ['maxCharacters','字符预算','number','12000']],'查看上下文',async(data,target)=>{
  const result=await api('recall',data);
  if(epoch!==generation)return;
  const labels={compact:'已返回精简引用，请展开后核对正文。',budget:'当前预算放不下一条记录。请增加预算或选择 index。',project:'资料与当前版本不符，请先核对引用。','no-match':'没有匹配且可用的已批准记录。',full:'已返回完整记录。'};
  const status=result.diagnostic?.status||(result.text?'full':result.truncated?'budget':'no-match');
  target.append(el('p','muted',labels[status]+' · '+result.budget.characters+' / '+result.budget.maxCharacters+' 字符 · '+result.budget.omitted.filter(x=>x.reason==='budget').length+' 条超出预算'));
  for(const line of result.text?result.text.split('\n\n'):[]){
   const record=JSON.parse(line),row=el('section','project-item');
   if(!record.reference){row.append(el('pre','',line));target.append(row);continue;}
   row.append(el('strong','',record.topic||record.type),el('small','muted',' · '+record.scope+' · '+record.level));
   row.append(el('code','project-reference',record.reference));
   if(record.conditions?.length)row.append(el('p','','适用条件'),textList(record.conditions,''));
   if(record.uncertainty?.length)row.append(el('p','','未确认事项'),textList(record.uncertainty,''));
   if(record.expiresAt)row.append(el('p','muted','到期时间 · '+record.expiresAt));
   if(record.sources?.length)row.append(el('p','muted','来源'),textList(record.sources,''));
   const detail=el('div');
   row.append(button('展开完整记录',async e=>{
    const btn=e.currentTarget;btn.disabled=true;
    try{
     const expanded=await api('expand',{reference:record.reference,maxCharacters:50000});
     if(epoch===generation)detail.replaceChildren(expanded.text?el('pre','',expanded.text):empty('超过单次展开预算，请打开原记录核对。'));
    }catch(e){if(epoch===generation)detail.replaceChildren(el('p','error',e.message));}
    finally{btn.disabled=false;}
   }),detail);
   target.append(row);
  }
  if(result.project)target.append(el('p','muted','本次核对 '+(result.project.commit||'未绑定').slice(0,12)+' · 发现 '+result.project.checks.filter(c=>c.status!=='current').length+' 条需复核的引用'));
 }));
 out.append(lookup);
 return out;
}
`;
