export const graphCss = String.raw`
.mb-map{display:grid;grid-template-columns:1fr minmax(130px,.8fr) 1fr;align-items:center;gap:18px;background:radial-gradient(var(--line) .8px,transparent 1px) 0 0/16px 16px;padding:22px 12px;border:1px solid var(--line);border-radius:14px;margin-block:14px}
.mb-map>div{min-width:0;position:relative;display:grid;gap:9px}
.mb-map button,.mb-pivot{height:auto;white-space:normal;overflow-wrap:anywhere;text-align:left;padding:12px;background:var(--surface);border:1px solid var(--line);border-left:3px solid #34cdb1}
.mb-map>div:last-child button{border-left-color:var(--accent)}
.mb-map .mb-pivot{border:2px solid var(--accent);border-radius:12px;box-shadow:0 6px 24px #2355ed25}
.mb-map .mb-pivot:before,.mb-map .mb-pivot:after{content:"";position:absolute;top:50%;width:20px;border-top:2px dotted var(--accent)}
.mb-pivot:before{right:100%}.mb-pivot:after{left:100%}
.mb-map small{display:block;font-size:12px;color:var(--muted);overflow-wrap:anywhere}
.mb-time{display:flex;gap:12px;flex-wrap:wrap;align-items:end;margin-block:12px}
.mb-time label{flex:1 1 190px;min-width:0}
.mb-time input,.mb-time select{max-width:100%}
@media(max-width:720px){.mb-map{grid-template-columns:1fr}.mb-map .mb-pivot:before,.mb-map .mb-pivot:after{display:none}}
`;

export const graphScript = String.raw`
function wikiGraphPanel(catalog){
 const panel=card('知识图谱 · 影响分析','选择页面查看引用关系。点击节点切换中心，数字表示最少经过几次引用。');
 if(!catalog.length){panel.append(empty('暂无可读取的知识页面。'));return panel;}
 const pick=field('focus','中心页面','text',catalog[0].key,catalog.map(p=>[p.key,p.title+' · '+p.key]));
 const date=field('time','历史时间（本地）','datetime-local');date.input.step='1';date.input.required=false;
 const tools=el('div','mb-time'),body=el('div');body.setAttribute('aria-live','polite');
 const rail=el('div','mb-time');
 let generation=0,pending;
 function clear(){generation++;if(pending)pending.abort();body.replaceChildren();}
 async function load(commit){
  if(typeof commit!=='string'){commit=undefined;rail.replaceChildren();}
  clear();const run=generation;pending=new AbortController();
  body.append(el('p','loading','正在读取引用关系…'));
  try{
   const key=pick.input.value,at=date.input.value?new Date(date.input.value).toISOString():undefined;
   const data=await api('wiki-graph',commit?{key,commit}:at?{key,at}:{key},pending.signal);
   if(run!==generation)return;
   const past=data.mode==='historical-support',root=data.nodes.find(n=>n.key===data.key);
   if(!past&&data.timeline.length){
    const dates=data.timeline,slider=field('revision','提交时间轴 · 最近 '+dates.length+' 次变更','range');
    slider.input.min='0';slider.input.max=String(dates.length);slider.input.step='1';slider.input.value=slider.input.max;
    const caption=el('output','','当前');
    slider.input.addEventListener('input',()=>{clear();const point=dates[Number(slider.input.value)];caption.textContent=point?stamp(point.committedAt):'当前';});
    slider.input.addEventListener('change',()=>{date.input.value='';void load(dates[Number(slider.input.value)]?.commit);});
    rail.replaceChildren(slider.label,caption);
   }
   const map=el('div','mb-map'),center=el('div','mb-pivot');
   center.append(el('small','','中心页面 · v'+root.revision),el('strong','',root.title),el('small','',root.key+' · '+root.evidenceCount+' 条证据'));
   function side(kind,title){
    const column=el('div'),items=data.nodes.filter(n=>n[kind]).sort((a,b)=>a[kind]-b[kind]);
    column.append(el('strong','',title+' · '+items.length));
    for(const n of items){
     const node=button(n.title,()=>{if(!Array.from(pick.input.options).some(o=>o.value===n.key)){
       const choice=el('option','',n.title+' · '+n.key);choice.value=n.key;pick.input.append(choice);
      }
      pick.input.value=n.key;rail.replaceChildren();void load(data.commit);});
     node.append(el('small','',n.key+' · v'+n.revision+' · '+n[kind]+' 跳'));column.append(node);
    }
    if(!items.length)column.append(el('small','','没有关联页面'));
    return column;
   }
   map.append(side('support','依赖页面'),center,past?el('div','','历史视图仅展示当时的依赖。'):side('impact','可能受影响'));
   const detail=el('details');detail.append(el('summary','','查看全部引用 · '+data.edges.length));
   for(const edge of data.edges)detail.append(el('p','',edge.from+' → '+edge.to+(edge.required===null?' · 链接':' · 依赖 v'+edge.required)+(edge.stale?' · 版本已变化':'')));
   body.replaceChildren(el('p','',past?'历史提交 '+(data.selection?stamp(data.selection.committedAt):'')+' · '+data.commit.slice(0,12):'当前可见页面 · 影响范围仅供复核'),map,detail);
  }catch(error){if(run===generation)body.replaceChildren(el('p','error',error.message));}
 }
 pick.input.addEventListener('change',load);date.input.addEventListener('input',()=>{clear();rail.replaceChildren();});
 tools.append(pick.label,date.label,button('查看图谱',load,'primary'),button('回到当前',()=>{date.input.value='';void load();}));
 panel.append(tools,rail,body);return panel;
}
`;
