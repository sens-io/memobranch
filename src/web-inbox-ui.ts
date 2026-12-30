export const inboxScript = String.raw`
async function inbox(){
 const root=el('div'), epoch=generation, overview=card('资料变化','按已授权的来源和影响范围分组。查看列表或差异时不会调用模型。');
 root.append(overview);
 const header=el('div','project-summary');
 const refresh=()=>navigate('inbox');
 if(!(await api('project-status')).configured){
  overview.append(empty('请先在启动工作台的环境绑定 AMEM_PROJECT_ROOT，再回到这里查看。'),button('查看版本核对',()=>navigate('projectView')));
  return root;
 }
 const data=await api('inbox',{action:'list'}), writable=can('write'), preferences=writable&&data.preferences;
 const open=data.groups.filter(g=>g.status==='open');
 header.append(el('strong','',open.length+' 组待处理 · '+data.watches.filter(w=>w.changed&&!w.paused).length+' 个问题待复核'),
  el('code','',data.commit.slice(0,12)),button('重新核对',refresh));
 overview.append(header);
 if(writable&&!data.preferences)overview.append(empty('设置 AMEM_MASTER_KEY 后即可在本机保存订阅和处理记录。'));
 const run=(title,item,action,target,extra={})=>button(title,async e=>{
  if(epoch!==generation)return;
  const control=e.currentTarget,query=['prepare','refresh'].includes(action);
  if(query&&!confirm('调用已配置的 Wiki 模型生成待审草稿？这一步不会批准变更。'))return;
  if(action==='remove'&&!confirm('取消订阅？已批准的页面会保留。'))return;
  control.disabled=true;const loading=el('p','loading','正在核对资料…');target.append(loading);
  try{
   const value=await api('inbox',{action,id:item.id,version:item.version,...(action==='diff'?{}:{confirm:true}),...extra});
   if(epoch!==generation)return;
   target.replaceChildren();
   if(action==='diff'){
    if(!value.diff){target.append(empty('当前版本尚未导入，暂时无法比较。'));return;}
    const lines=el('div','diff');
    for(const line of value.diff.lines)lines.append(el('div','diff-line '+line.kind,({added:'+ ',removed:'− ',context:'  ',omitted:'… '})[line.kind]+line.text));
    target.append(el('p','muted',value.before+' → '+value.after+(value.diff.truncated?' · 仅显示部分差异':'')),lines);
   }else if(value.job){
    target.append(el('p','muted','已关联编译任务 · '+value.job.id+' · '+value.job.status),button('查看并启动任务',()=>navigate('jobs')));
   }else if(value.plan)await showPlan(target,value);
   else if(value.duplicate)target.append(empty('这份资料已经生成并批准过 Wiki 页，可查看已有页面或重新核对常用问题。'));
   else await refresh();
  }catch(e){if(epoch===generation)target.append(el('p','error',e.message),button('重读列表',refresh));}
  finally{loading.remove();control.disabled=false;}
 },['prepare','refresh'].includes(action)?'primary':'');
 const list=el('div','project-list'),later=el('details');
 later.append(el('summary','','已延期或驳回 · '+(data.groups.length-open.length)));
 if(!open.length)overview.append(empty('当前没有待处理的资料变化。'));
 overview.append(list);
 for(const g of data.groups){
  const row=el('section','project-item'), line=el('div','project-summary'),controls=el('div','actions'),target=el('div');
  line.append(el('strong','',g.path),el('span','project-status',g.status==='deferred'?'延期至 '+stamp(g.until):g.status==='dismissed'?'本次已驳回':({changed:'已导入新版本',missing:'文件已不存在',unimported:'待导入新版本'})[g.kind]));
  row.append(line,el('p','muted',g.pages.length+' 条受影响记录 · '+g.questions.length+' 个订阅问题'));
  const related=el('details'),links=el('div','actions');
  related.append(el('summary','','查看受影响的记忆和页面'),links);
  for(const page of g.pages)links.append(button(page.title+' · v'+page.revision,()=>openDocument(page.id,refresh)));
  for(const source of g.sources){
   links.append(button('旧资料 '+source,()=>openDocument(source)));
   if(g.latest)controls.append(run(g.sources.length>1?'与 '+source+' 比较':'比较新旧资料',g,'diff',target,{source}));
  }
  if(g.latest)links.append(button('当前资料 '+g.latest,()=>openDocument(g.latest)));
  else row.append(el('p','muted','缺少当前版本的证据。请核对文件位置或同步已提交的资料，再刷新列表。'));
  if(g.additional.length){
   row.append(el('p','muted','草稿会同时核对以下文件的完整版本：'+g.additional.map(e=>e.path).join('、')));
   for(const item of g.additional)links.append(button(item.path+' · '+item.evidenceId,()=>openDocument(item.evidenceId)));
  }
  if(g.awaiting?.length)row.append(el('p','muted','请先导入以下文件的最新版本：'+g.awaiting.join('、')));
  if(g.status==='open'){
   if(writable&&g.latest&&!g.awaiting?.length)controls.append(run('生成 Wiki 草稿',g,'prepare',target));
   if(preferences&&g.latest&&!g.awaiting?.length)controls.append(run('加入编译队列',g,'enqueue',target));
   if(preferences)controls.append(run('延期一天',g,'defer',target,{hours:24}),run('驳回本次提醒',g,'dismiss',target));
  }else if(preferences)controls.append(run('恢复处理',g,'retry',target));
  row.append(related,controls,target);
  (g.status==='open'?list:later).append(row);
 }
 if(data.groups.length>open.length)overview.append(later);
 const questions=card('常用问题','从已批准的问答或比较页面订阅。仅当依赖有变化时可生成新答案，批准后再更新订阅。');
 const rows=el('div','project-list');questions.append(rows);
 if(!data.watches.length)questions.append(empty('在 LLM Wiki 中保存并批准问答，打开页面详情，选择「订阅此问题」。'),button('打开 LLM Wiki',()=>navigate('wiki')));
 for(const w of data.watches){
  const row=el('section','project-item '+(w.changed?'':'current')),line=el('div','project-summary'),controls=el('div','actions'),target=el('div');
  line.append(el('strong','',w.title),el('span','project-status',w.paused?'已暂停':w.changed?'依赖有变':'引用未变'));
  row.append(line,el('p','',w.question),el('p','muted','上次批准 · '+stamp(w.checkedAt)+(w.conflicted?' · 存在冲突':'')));
  for(const issue of w.issues)row.append(el('p','muted',issue));
  if(w.changed&&!w.ready)row.append(el('p','muted','先导入最新资料并批准相应的支持页面，再更新答案。'));
  const refs=el('div','actions');
  for(const c of w.citations)refs.append(button(c.id+' · v'+c.revision+(c.revision===c.current?'':' → '+(c.current?'v'+c.current:'不可用')),()=>openDocument(c.id)));
  controls.append(button('上次批准的答案',()=>openDocument(w.pageId,refresh)));
  if(preferences){
   if(!w.paused&&w.ready)controls.append(run('生成新答案草稿',w,'refresh',target));
   controls.append(run(w.paused?'继续订阅':'暂停订阅',w,'pause',target,{paused:!w.paused}),run('取消订阅',w,'remove',target));
  }
  row.append(refs,controls,target);rows.append(row);
 }
 for(const emptyWatch of data.unavailable){
  const target=el('div'),row=el('div','project-item');
  row.append(el('p','muted','原页面已不可用。'));
  if(preferences)row.append(run('取消订阅',emptyWatch,'remove',target));
  row.append(target);rows.append(row);
 }
 root.append(questions);
 return root;
}
`;
