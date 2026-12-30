/** The browser owns its files. The server only sees selected Markdown strings. */
export const bundleStyle=String.raw`
.bundle-workbench { margin-top:16px; }
.bundle-workbench .bundle-controls { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr)); gap:24px; }
.bundle-controls>div{min-width:0}
.bundle-options { max-height:248px; overflow:auto; border-block:1px solid var(--line); margin:14px 0; }
.bundle-options label { display:grid; grid-template-columns:auto minmax(0,1fr); gap:6px 12px; align-items:center; padding:12px 6px; cursor:pointer; }
.bundle-options label+label { border-top:1px solid var(--line); }
.bundle-options input { grid-row:span 2; align-self:center; width:16px; height:16px; }
.bundle-options label:has(:checked){background:var(--surface-2,#17294b)}
.bundle-options small,.bundle-workbench strong { overflow-wrap:anywhere; }
.bundle-workbench input[type=file] { min-width:0; width:100%; margin:12px 0; padding:12px; border:1px dashed #5774ad; }
.bundle-workbench input::file-selector-button { padding:7px; margin-right:10px; color:inherit; border:1px solid var(--line); background:var(--surface); border-radius:5px; cursor:pointer; }
.bundle-workbench .bundle-result:not(:empty) { margin-top:16px; padding-top:14px; border-top:1px solid var(--line); }
.bundle-result details { margin:10px 0; }
`;
export const bundleScript=String.raw`
// Small, bounded, uncompressed ZIP. Only the server-generated filenames enter
// this writer. A returned archive must be unpacked by its owner before upload.
function bundleArchive(files){
 const encoder=new TextEncoder(),parts=[],directory=[];
 let offset=0,dirSize=0;
 for(const [path,source] of Object.entries(files)){
  if(!/^(?:index|wp-[a-f0-9]{24})\.md$/.test(path))throw Error('文件名异常');
  const name=encoder.encode(path),data=encoder.encode(source);
  let crc=0xffffffff;for(const value of data){crc^=value;for(let i=0;i<8;i++)crc=(crc>>>1)^(crc&1?0xedb88320:0);}
  const local=new Uint8Array(30),header=new DataView(local.buffer);
  header.setUint32(0,0x04034b50,true);header.setUint16(4,20,true);header.setUint16(6,0x800,true);
  header.setUint16(12,33,true);header.setUint32(14,(crc^0xffffffff)>>>0,true);
  header.setUint32(18,data.length,true);header.setUint32(22,data.length,true);header.setUint16(26,name.length,true);
  const central=new Uint8Array(46),entry=new DataView(central.buffer);central.set(local.subarray(4),6);
  entry.setUint32(0,0x02014b50,true);entry.setUint16(4,20,true);entry.setUint32(42,offset,true);
  directory.push(central,name);parts.push(local,name,data);offset+=30+name.length+data.length;dirSize+=46+name.length;
 }
 const end=new Uint8Array(22),view=new DataView(end.buffer);
 view.setUint32(0,0x06054b50,true);view.setUint16(8,directory.length/2,true);view.setUint16(10,directory.length/2,true);
 view.setUint32(12,dirSize,true);view.setUint32(16,offset,true);
 return new Blob([...parts,...directory,end],{type:'application/zip'});
}

function bundlePanel(catalog){
 const epoch=generation, current=session, box=card('交换 Wiki 页面','将选中的页面导出为 Open Knowledge Format 0.3。可在其他 Wiki 里编辑正文，再带回这里审核。');
 box.classList.add('bundle-workbench');
 const controls=el('div','bundle-controls'),out=el('div','bundle-result'),left=el('div'),right=el('div');
 out.setAttribute('aria-live','polite');
 const pages=catalog.filter(p=>!p.legacy&&p.status==='active'&&['internal','public'].includes(p.sensitivity));
 const list=el('div','bundle-options'),chosen=new Set(),counter=el('span','muted','已选 0 / 25');
 const input=el('input');input.type='file';input.multiple=true;input.accept='.md';input.setAttribute('aria-label','选择完整的 Markdown 文件包');
 const offer=button('预览导出',()=>run('export')),back=button('比较回传内容',()=>run('return'));
 const status=el('p','muted');let busy=false,version=0;
 const live=n=>current===session&&epoch===generation&&version===n;
 function enable(){
  offer.disabled=busy||!chosen.size;back.disabled=busy||!input.files?.length;
  input.disabled=busy;counter.textContent='已选 '+chosen.size+' / 25';
  for(const item of list.querySelectorAll('input'))item.disabled=busy||(!item.checked&&chosen.size>=25);
 }
 function clear(){if(!busy){version++;out.replaceChildren();status.textContent='';enable();}}
 left.append(el('h3','','导出已批准页面'));
 for(const page of pages){
  const label=el('label'),check=el('input');check.type='checkbox';check.value=page.key;
  check.addEventListener('change',()=>{if(check.checked)chosen.add(page.key);else chosen.delete(page.key);clear();});
  label.append(check,el('strong','',page.title),el('small','muted',page.key+' · v'+page.revision+' · '+page.scope+' / '+page.sensitivity));
  list.append(label);
 }
 if(!pages.length)left.append(empty('暂无可导出的生效页面。'));
 const actions=el('div','actions');actions.append(offer,counter);left.append(list,actions);
 controls.append(left);
 if(can('write')){
  input.addEventListener('change',clear);
  right.append(el('h3','','带回编辑内容'),el('p','','先解压，再选中 index.md 和全部页面。只改正文，保留页头和底部的关联说明。开头有代码时，请用完整的围栏代码块。请勿添加超出原分级的资料。'),input,back);controls.append(right);
 }
 box.append(controls,status,out);enable();
 async function load(){
  const files={},items=Array.from(input.files);
  if(items.length<2||items.length>26||items.reduce((n,f)=>n+f.size,0)>2000000)throw Error('请选择完整的文件包，含目录共 2 到 26 个文件，总量不超过 2 MB。');
  for(const f of items){
   if(!/^(?:index|wp-[a-f0-9]{24})\.md$/.test(f.name)||Object.hasOwn(files,f.name))throw Error('请保留导出的文件名，每个文件只选择一次。');
   files[f.name]=new TextDecoder('utf-8',{fatal:true}).decode(await f.arrayBuffer());
  }
  return files;
 }
 async function run(action,approval){
  if(busy)return;
  const n=++version,exporting=action==='export';
  busy=true;enable();out.replaceChildren();status.textContent=approval?'正在重新核对版本和权限…':'正在检查所选页面…';
  try{
   const body=exporting?{action,keys:[...chosen]}:{action,files:await load()};
   if(!live(n))return;
   const result=await api('bundle',{...body,...(approval&&{approval})});
   if(!live(n))return;
   status.textContent='';
   if(result.status==='preview'){
    const summary=el('div','review-summary');
    summary.append(el('strong','',exporting?'将导出 '+result.pages.length+' 页 · 明文副本无法远程撤回':'检测到 '+result.edits.length+' 页正文变动 · 确认后保存一份原始证据'));
    summary.append(el('p','',exporting?'只包含页面、关联说明和来源标识。请将压缩包保存在可信位置。':'请核对全部改动。不会自动批准。若生成提案失败，已保存的证据仍会保留。'));
    out.append(summary);
    for(const p of result.pages){
     const info=el('details');info.append(el('summary','',p.title+' · v'+p.revision+' · '+p.scope+' / '+p.sensitivity+(p.omittedLinks?' · '+p.omittedLinks+' 项关联不导出':'')));
     info.append(el('p','muted','更新于 '+stamp(p.updatedAt)+' · '+p.sourceIds.length+' 份来源 · '+p.links.length+' 项关联'));
     if(exporting)info.append(el('pre','',result.previewFiles[p.file]));else info.append(pretty(p));
     out.append(info);
    }
    if(exporting){const index=el('details');index.append(el('summary','','目录 · index.md'),el('pre','',result.previewFiles['index.md']));out.append(index);}
    for(const edit of result.edits){
     const review=el('div','comparison');
     for(const [title,text] of [['原正文',edit.before],['回传正文',edit.body]]){
      const column=el('section','version-panel');column.append(el('h3','',title),el('pre','',text));review.append(column);
     }
     out.append(el('h3','',edit.key+' · 新增 '+edit.diff.added+' 行 / 移除 '+edit.diff.removed+' 行'),review);
    }
    out.append(button(exporting?'确认下载明文 ZIP':'保存证据并生成提案',()=>{if(live(n))void run(action,result.approval);},'primary'));
   }else if(result.status==='exported'){
    const archive=bundleArchive(result.files);
    const save=()=>{if(!live(n))return;const link=el('a'),url=URL.createObjectURL(archive);link.href=url;link.download='memobranch-wiki.zip';box.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);};
    out.append(el('p','review-summary','已生成 '+result.pages.length+' 个页面和目录，已请求浏览器下载。请妥善保存明文副本。'),button('再次下载本次副本',save));save();
   }else{
    out.append(el('p','review-summary','证据已保存 · '+result.evidenceId+'。正式页面尚未修改。'));
    await showPlan(out,result);
   }
  }catch(error){if(live(n))status.textContent=error.message;}
  finally{busy=false;if(live(n))enable();}
 }
 return box;
}
`;
