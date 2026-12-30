export const tasksScript = String.raw`
async function tasks(){
 const epoch=generation,view=el('div'),list=card('可继续的任务','交接内容是上次会话的记录，不会自动执行任何操作，也不包含发布授权。');
 const refresh=button('重新读取',()=>navigate('tasks'));list.append(refresh);view.append(list);
 let entries;
 try{({entries}=await api('handoff',{action:'list'}));}
 catch(e){list.append(el('p','error',e.message),empty('请检查本机 Git 项目绑定、加密密钥与项目读取权限。'));return view;}
 const details=card('任务详情','请选择一项任务，避免自动接着上次会话操作。');
 if(!entries.length)list.append(empty('目前没有可用交接。已过期的任务不再显示。'));
 const rows=el('div','project-list');list.append(rows);
 let read=0;
 const steps={requested:'已请求',started:'已开始',completed:'报告已完成',failed:'报告失败',interrupted:'中断'};
 for(const task of entries){
  const row=el('article','project-item'),bar=el('div','project-summary'),actions=el('div','actions');
  const title=task.goal.length>90?task.goal.slice(0,90)+'…':task.goal;
  bar.append(el('strong','',title),tag(task.sender+' → '+task.recipient));
  row.append(bar,el('p','muted',task.id+' · 到期 '+new Date(task.expiresAt).toLocaleString()));
  actions.append(button('核对并继续',async()=>{
   const serial=++read;details.replaceChildren(el('div','loading','正在核对…'));
   try{
    const r=await api('handoff',{action:'resume',id:task.id});if(epoch!==generation||serial!==read)return;
    const {drift:d,observed:o,reported:t}=r;
    const warnings=[d.branch&&'分支已变',d.commit&&'项目提交已变',d.knowledge&&'知识版本已变',o.previous.dirty&&'保存时有未提交变更',o.current.dirty&&'当前有未提交变更',d.untrackedOrMissing.length&&'部分路径没有已提交版本'].filter(Boolean);
    details.replaceChildren(el('h2','',t.goal),el('p',warnings.length?'project-status':'muted',warnings.join(' · ')||'两次核对的提交一致，工作区干净。'));
    details.append(el('h3','','Git 核对结果'),el('p','',o.previous.branch+' / '+o.previous.commit.slice(0,10)+' → '+o.current.branch+' / '+o.current.commit.slice(0,10)));
    details.append(textList(o.current.paths.map(p=>p.path+' · '+(!p.blob?'没有已提交版本':d.changed.includes(p.path)?'内容有变':'已提交内容一致')),'未指定文件'));
    details.append(el('h3','','已记录的验证'));
    if(o.validations.length||!o.unavailableValidations)details.append(textList(o.validations.map(v=>v.validationId+' · '+v.cases+' 项 · '+(v.passed?(v.needsRepeat?'首轮通过，待复验':'通过'):'未通过')),'未附验证记录，需自行核实。'));
    if(o.unavailableValidations)details.append(el('p','project-status','有 '+o.unavailableValidations+' 份验证结果已失效或无法访问，请重新核实。'));
    details.append(el('h3','','上次会话自述'),textList(t.progress.map(p=>steps[p.state]+' · '+p.step+(p.result?' · '+p.result:'')),'未填写进展'));
    details.append(el('h3','','约束'),textList(t.constraints,'未填写'),el('h3','','待核实'),textList(t.pending,'未填写'),el('h3','','建议下一步'),el('p','',t.next));
    const raw=el('details');raw.append(el('summary','','查看完整核对记录'),pretty(o));details.append(raw);
    details.scrollIntoView({block:'nearest'});
   }catch(e){if(epoch===generation&&serial===read)details.replaceChildren(el('p','error',e.message));}
  }));
  if(task.canDiscard&&can('write'))actions.append(button('撤销交接',async()=>{
   if(epoch!==generation||!confirm('确认删除这条本机交接？接收方之后将无法读取。'))return;
   try{await api('handoff',{action:'discard',id:task.id,confirm:true});if(epoch===generation)await navigate('tasks');}
   catch(e){if(epoch===generation)row.append(el('p','error',e.message));}
  }));
  row.append(actions);rows.append(row);
 }
 if(entries.length)view.append(details);
 if(can('write')){
  const create=card('保存进度','只写必要信息，使用接收方配置的身份。任务留在本机，不会进入 Wiki。');
  const lines=s=>s.split(/\r?\n/).map(v=>v.trim()).filter(Boolean);
  create.append(form([['recipient','接收方身份（如 codex、claude-code）'],['ttlHours','保留小时数（1–168）','number',24],['goal','任务目标'],
    ['state','当前状态','text','interrupted',Object.entries(steps)],['step','当前步骤','text','',undefined,true],['result','结果（自述）','text','',undefined,true],
    ['constraints','约束，每行一项','textarea','',undefined,true],['paths','项目相对路径，每行一项','textarea','',undefined,true],
    ['validations','验证证据 ID，每行一项','textarea','',undefined,true],['pending','仍待核实，每行一项','textarea','',undefined,true],['next','建议下一步','textarea']],
   '保存交接',async v=>{
    if(v.result&&!v.step)throw Error('请同时填写对应步骤。');
    if(epoch!==generation||!confirm('确认将记录提供给 '+v.recipient+'？请勿在交接中包含密钥或敏感信息。'))return;
    await api('handoff',{action:'save',recipient:v.recipient,goal:v.goal,next:v.next,ttlHours:v.ttlHours,confirm:true,
      progress:v.step?[{state:v.state,step:v.step,...(v.result?{result:v.result}:{})}]:[],validations:lines(v.validations),paths:lines(v.paths),pending:lines(v.pending),constraints:lines(v.constraints)});
    if(epoch===generation)await navigate('tasks');
   }));
  view.append(create);
 }
 return view;
}
`;
