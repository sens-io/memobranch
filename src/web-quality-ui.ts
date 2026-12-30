export const qualityScript = String.raw`
function quality(){
 const view=el('div'),panel=card('固定问题集','按当前身份、当前提交检查。每条必需事实和对应引用必须出现在同一条记录中。');
 panel.append(checksPanel());view.append(panel);return view;
}
function checksPanel(plan){
 const area=el(plan?'details':'div'),epoch=session,current=generation;
 if(plan)area.append(el('summary','','比较批准前后的记忆测试'));
 const sample=JSON.stringify({name:'Atlas',actor:principal.id,cases:[{id:'本地端口',query:'Atlas',required:[{text:'4100'}],forbidden:['4200']}]},null,2);
 const fields=[['suite','问题集 JSON','textarea',sample],['baseline','旧版测试快照 JSON（可选）','textarea','',undefined,true]];
 if(!plan&&can('review'))fields.push(['proposal','待审 Wiki 计划 JSON（可选）','textarea','',undefined,true]);
 const labels={pass:'通过',abstained:'正确暂缓',forbidden:'出现禁用值',missing:'缺少事实',citation:'引用不符',unexpected:'应当留空',budget:'预算不足','no-warning':'缺少版本提示'};
 const summary=(name,data)=>{const box=el('div','project-summary');box.append(el('strong','',name+' · '+(data.total-data.failed)+' / '+data.total+' 通过'),tag(data.failed?'失败 '+data.failed+' 项':'全部通过'));
  if(data.fixed!==undefined)box.append(el('span','muted','新增通过 '+data.fixed+' 项 · 新增失败 '+data.regressions+' 项'));return box;};
 area.append(form(fields,plan?'比较这份计划':'运行测试',async(values,out)=>{
  if(epoch!==session||current!==generation)return;
  const input={suite:JSON.parse(values.suite)};
  if(values.baseline.trim())input.baseline=JSON.parse(values.baseline);
  if(plan)input.plan=plan;else if(values.proposal?.trim()){const doc=JSON.parse(values.proposal);input.plan=doc?.plan??doc;}
  const result=await api('project-check',input);
  if(epoch!==session||current!==generation||!out.isConnected)return;
  out.append(summary('当前知识',result.current));
  if(result.proposed)out.append(summary('应用后预览',result.proposed));
  const list=el('div','project-list');
  for(const r of result.rows){
   const mark=r.proposed||r.current,row=el('div','project-item '+(['pass','abstained'].includes(mark)?'current':''));
   row.append(el('strong','',r.id),el('p','project-status',[r.previous&&('旧版 '+labels[r.previous]),'当前 '+labels[r.current],r.proposed&&('草稿 '+labels[r.proposed])].filter(Boolean).join(' → ')));
   list.append(row);
  }
  const snap=el('details');snap.append(el('summary','','当前知识快照 · 可复制到下一次比较'),pretty(result.baseline));
  out.append(list,snap,el('p','muted','此处检查的是传给模型的内容。结果不代表模型最终回答正确。'));
 }));
 return area;
}
`;
