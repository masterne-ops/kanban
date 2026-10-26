(() => {
'use strict';
const $ = id => document.getElementById(id);
const kinds = {windows:'Windows',mac:'Mac',linux:'Linux',box:'盒子',other:'其他'};
const statuses = {online:'在线',offline:'离线',pending:'待接入'};
let hosts = [], loading = false, credentials = null, search = '', statusFilter = '', expanded = new Set(), editDrafts = new Map();
async function api(path, body) {
  const response = await fetch(path, {method:body ? 'POST':'GET',headers:{'Content-Type':'application/json','X-Kanban-User':currentUsername},...(body ? {body:JSON.stringify(body)}:{})});
  if (response.status === 401) { location.assign('login');throw new Error('登录已过期'); }
  const result = await response.json();if (!response.ok) throw new Error(result.error || '请求失败');return result;
}
function message(value) { $('hostFeedback').textContent=value; }
function page(open) {
  $('hostsWorkspace').hidden=!open;
  $('btnHosts').setAttribute('aria-current', open?'page':'false');
  if (open) {
    $('projectWorkspace').hidden=true;$('personalInboxMask').hidden=true;$('personalInboxMask').classList.remove('show');
    document.body.classList.remove('viewing-inbox');$('btnPersonalInbox').setAttribute('aria-current','false');
    setProjectsOpen(false);history.replaceState(null,'','#hosts');
  }
}
function bytes(value) { return value == null?'—':(value/1073741824).toFixed(1)+' GB'; }
function metric(value) { return value == null?'—':value.toFixed(0)+'%'; }
function seen(value) { return value?new Date(value*1000).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}):'尚未上报'; }
function uptime(value) { if(value==null)return '—';const hours=Math.floor(value/3600);return hours>=24?Math.floor(hours/24)+' 天 '+hours%24+' 小时':hours+' 小时'; }
function serviceTable(services, type) {
  const selected=services.filter(s=>type==='listener'?s.kind==='listener':s.kind!=='listener');
  if(!selected.length)return '<p class="host-note">'+(type==='listener'?'没有采集到可见的 TCP 监听端口。':'没有采集到运行中的系统服务。')+'</p>';
  return `<div class="host-table-scroll"><table class="host-services"><thead><tr><th>${type==='listener'?'进程':'服务名称'}</th><th>${type==='listener'?'监听地址':'状态'}</th><th>PID</th></tr></thead><tbody>${selected.map(s=>`<tr><td>${esc(s.name||'未知进程')}</td><td>${type==='listener'?esc((s.address||'*')+':'+s.port):esc(s.state||'running')}</td><td>${esc(String(s.pid??'—'))}</td></tr>`).join('')}</tbody></table></div>`;
}
function render() {
  const filtered=hosts.filter(h=>(!statusFilter||h.status===statusFilter)&&JSON.stringify([h.name,h.kind,h.notes,h.publicAddress,h.sshCommand,h.sshNotes,h.report]).toLocaleLowerCase().includes(search));
  $('hostSummary').textContent=`${hosts.length} 台主机 · ${hosts.filter(h=>h.status==='online').length} 台在线`;
  $('hostRows').innerHTML=filtered.map(h=>{
    const r=h.report,s=r.services||[],listeners=s.filter(x=>x.kind==='listener'), draft=editDrafts.get(h.id)||h;
    const displayAddress=h.publicAddress?'公网 '+h.publicAddress:(r.addresses||[]).join(' · ')||'等待采集';
    return `<details class="host-row" data-host="${esc(h.id)}" ${expanded.has(h.id)?'open':''}><summary><span class="host-main"><strong>${esc(h.name)}</strong><span>${esc(r.hostname||kinds[h.kind])}</span></span><span class="host-state ${h.status}">${statuses[h.status]}</span><span class="host-system">${esc(r.os==='Darwin'?'macOS':r.os||kinds[h.kind])}<small title="${esc(displayAddress)}">${esc(displayAddress)}</small></span><span class="host-resource">CPU ${metric(r.cpuPercent)}<small>内存 ${metric(r.memoryPercent)}</small></span><span class="host-ports">${listeners.length} 个端口<small>${s.length-listeners.length} 个服务</small></span><span class="host-seen">${seen(h.last_seen)}</span></summary><div class="host-detail">
    ${h.status==='offline'?'<p class="host-note">已超过 3 分钟未收到上报，以下为最后一次采集结果。</p>':''}
    <div class="host-ssh"><h3>SSH 连接</h3>${h.sshCommand?`<div class="host-ssh-command"><input readonly aria-label="SSH 连接命令 ${esc(h.name)}" value="${esc(h.sshCommand)}" spellcheck="false"><button class="btn" type="button" data-copy-ssh="${esc(h.id)}">复制命令</button></div>${h.sshNotes?`<p class="host-note">${esc(h.sshNotes)}</p>`:''}`:'<p class="host-note">尚未设置 SSH 命令，可在下方填写并保存。</p>'}</div>
    <dl class="host-facts">${h.publicAddress?`<div><dt>公网 IP</dt><dd>${esc(h.publicAddress)}</dd></div>`:''}<div><dt>网卡 IP</dt><dd>${esc((r.addresses||[]).join(' · ')||'待采集')}</dd></div><div><dt>系统版本</dt><dd>${esc([r.os,r.release,r.arch].filter(Boolean).join(' · ')||'待采集')}</dd></div><div><dt>CPU 使用率</dt><dd>${metric(r.cpuPercent)}</dd></div><div><dt>连续运行</dt><dd>${uptime(r.uptimeSeconds)}</dd></div><div><dt>内存使用</dt><dd>${metric(r.memoryPercent)} · 共 ${bytes(r.memoryTotal)}</dd></div><div><dt>系统盘</dt><dd>${bytes(r.diskTotal)} · 已用 ${metric(r.diskPercent)}</dd></div></dl>
    ${(r.warnings||[]).map(w=>`<p class="host-warning">${esc(w)}</p>`).join('')}
    ${h.last_seen?`<details open class="host-service-group"><summary>监听端口（${listeners.length}）</summary>${serviceTable(s,'listener')}</details><details class="host-service-group"><summary>运行服务（${s.length-listeners.length}）</summary>${serviceTable(s,'service')}</details>`:'<p class="host-note">安装采集程序后，这里会自动显示主机信息与运行服务。</p>'}
    <form class="host-edit" data-edit-host="${esc(h.id)}"><label>主机名称<input name="name" value="${esc(draft.name)}" maxlength="100" required></label><label>公网 IP<input name="publicAddress" value="${esc(draft.publicAddress||'')}" maxlength="64" placeholder="云服务器外网 IP" spellcheck="false"></label><label>SSH 命令<input name="sshCommand" value="${esc(draft.sshCommand||'')}" maxlength="2000" placeholder="ssh 用户名@主机地址" spellcheck="false"></label><label>SSH 连接说明<textarea name="sshNotes" maxlength="4000" rows="2" placeholder="在哪台电脑执行、密钥或中转配置要求…">${esc(draft.sshNotes||'')}</textarea></label><label>备注<textarea name="notes" maxlength="4000" rows="2" placeholder="设备位置、用途、服务访问地址…">${esc(draft.notes)}</textarea></label><div><button class="btn" type="submit">保存</button> <button class="btn" type="button" data-reconnect="${esc(h.id)}">重新接入</button> <button class="btn host-remove" type="button" data-remove="${esc(h.id)}">移除主机</button></div></form>
    </div></details>`;
  }).join('') || `<div class="host-empty"><h2>${hosts.length?'没有匹配的主机':'接入第一台主机'}</h2><p>${hosts.length?'换一个名称、IP 或服务关键词试试。':'点击「接入主机」，在设备上安装采集程序。'}</p></div>`;
  $('hostRows').querySelectorAll('.host-row').forEach(row=>row.addEventListener('toggle',()=>{if(row.open)expanded.add(row.dataset.host);else expanded.delete(row.dataset.host);}));
}
async function load(quiet=false) {
  if(loading)return;loading=true;if(!quiet)message('正在读取主机…');
  try { const result=await api('api/hosts');hosts=result.hosts;render();if(!quiet)message(''); }
  catch(error){message('加载失败：'+error.message+'，可点击刷新重试。');}
  finally{loading=false;}
}
function showConnection(result,name) {
  credentials={url:new URL('.',location.href).href,token:result.token};
  $('hostConnection').hidden=false;$('hostConnectionTitle').textContent='接入 '+name;
  $('hostConfigDownload').disabled=false;$('hostConnection').scrollIntoView({block:'nearest'});
}
$('btnHosts').onclick=()=>{page(true);load();};
$('hostProjects').onclick=openProjects;
$('hostBack').onclick=()=>{page(false);$('projectWorkspace').hidden=false;history.replaceState(null,'',location.pathname);};
$('btnPersonalInbox').addEventListener('click',()=>page(false));
$('tabs').addEventListener('click',e=>{if(e.target.closest('[data-board]'))page(false);});
$('hostAdd').onclick=()=>{$('hostCreate').open=true;$('hostCreateForm').elements.name.focus();};
$('hostCreateCancel').onclick=()=>{$('hostCreate').open=false;};
$('hostCreateForm').onsubmit=async e=>{
  e.preventDefault();const form=e.target,button=form.querySelector('[type=submit]');button.disabled=true;
  try{const name=form.elements.name.value.trim();const result=await api('api/hosts/manage',{action:'create',name,kind:form.elements.kind.value});form.reset();$('hostCreate').open=false;await load();showConnection(result,name);message('主机已创建，请下载配置并安装采集程序。');}
  catch(error){message(error.message);}finally{button.disabled=false;}
};
$('hostRows').addEventListener('input',e=>{const form=e.target.closest('[data-edit-host]');if(form)editDrafts.set(form.dataset.editHost,{name:form.elements.name.value,publicAddress:form.elements.publicAddress.value.trim(),sshCommand:form.elements.sshCommand.value.trim(),sshNotes:form.elements.sshNotes.value,notes:form.elements.notes.value});});
$('hostRows').addEventListener('submit',async e=>{
  const form=e.target.closest('[data-edit-host]');if(!form)return;e.preventDefault();const button=form.querySelector('[type=submit]');button.disabled=true;
  try{await api('api/hosts/manage',{action:'update',id:form.dataset.editHost,name:form.elements.name.value.trim(),publicAddress:form.elements.publicAddress.value.trim(),sshCommand:form.elements.sshCommand.value.trim(),sshNotes:form.elements.sshNotes.value,notes:form.elements.notes.value});editDrafts.delete(form.dataset.editHost);await load();message('主机信息已保存。');}catch(error){message(error.message);}finally{button.disabled=false;}
});
$('hostRows').onclick=async e=>{
  const copy=e.target.closest('[data-copy-ssh]');
  if(copy){
    const host=hosts.find(h=>h.id===copy.dataset.copySsh);if(!host?.sshCommand)return;
    try{await navigator.clipboard.writeText(host.sshCommand);copy.textContent='已复制';message('SSH 命令已复制，在终端粘贴执行。');setTimeout(()=>{if(copy.isConnected)copy.textContent='复制命令';},2000);}
    catch(_){const input=copy.closest('.host-ssh-command').querySelector('input');input.focus();input.select();message('自动复制失败，命令已选中，请按 Ctrl/Cmd+C 复制。');}
    return;
  }
  const button=e.target.closest('[data-reconnect],[data-remove]');if(!button)return;
  const id=button.dataset.reconnect||button.dataset.remove,host=hosts.find(h=>h.id===id);if(!host)return;
  const rotate=!!button.dataset.reconnect;
  if(!confirm(rotate?'重新接入会立即停用旧配置，需要在该设备重新安装。继续？':'移除主机后将停止接收该设备上报。继续？'))return;
  button.disabled=true;
  try{const result=await api('api/hosts/manage',{action:rotate?'rotate':'archive',id});await load();if(rotate)showConnection(result,host.name);else if(credentials){credentials=null;$('hostConnection').hidden=true;}message(rotate?'已生成新配置，旧配置已停用。':'主机已移除。');}catch(error){message(error.message);}finally{button.disabled=false;}
};
$('hostConfigDownload').onclick=()=>{
  if(!credentials)return;
  const url=URL.createObjectURL(new Blob([JSON.stringify(credentials,null,2)],{type:'application/json'}));
  const link=document.createElement('a');link.href=url;link.download='kanban-host.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  message('配置含此主机的上报令牌，请仅保存到对应设备。');
};
$('hostConnectionClose').onclick=()=>{credentials=null;$('hostConnection').hidden=true;};
$('hostSearch').oninput=e=>{search=e.target.value.trim().toLocaleLowerCase();render();};
$('hostStatus').onchange=e=>{statusFilter=e.target.value;render();};
$('hostRefresh').onclick=()=>load();
setInterval(()=>{if(!$('hostsWorkspace').hidden&&!document.hidden&&!$('hostRows').contains(document.activeElement)&&!$('hostCreate').open)load(true);},15000);
if(location.hash==='#hosts'){if(currentUsername)$('btnHosts').click();else document.addEventListener('kanban:authenticated',()=>$('btnHosts').click(),{once:true});}
})();
