/* Shared keyboard, form naming and dialog behavior across the existing surfaces. */
(() => {
const $=id=>document.getElementById(id);
const passwordToggle=$('togglePassword');
if(passwordToggle) passwordToggle.onclick=()=>{
 const input=$('password'),show=input.type==='password';input.type=show?'text':'password';
 passwordToggle.textContent=show?'隐藏密码':'显示密码';passwordToggle.setAttribute('aria-pressed',String(show));
};
if(!$('workspace'))return;
const layers=[...document.querySelectorAll('.mask')];
let stack=[],lastTrigger=null,previousTop=null;
const origins=new Map();
const visibleControls=root=>[...root.querySelectorAll('button,input,textarea,select,a[href],summary,[tabindex="0"]')].filter(x=>!x.disabled&&x.getClientRects().length);
function nameControls(){
 document.querySelectorAll('label:not([for])').forEach(label=>{
   const control=label.querySelector('input,select,textarea')||label.nextElementSibling;
   if(control?.matches('input,select,textarea')){if(!control.id)control.id='field-'+Math.random().toString(36).slice(2,10);label.htmlFor=control.id;}
 });
 const names={title:'名称',due:'截止日期',owner:'负责人',status:'状态',content:'内容',expected:'预期结果'};
 $('chainBody').querySelectorAll('input,select,textarea').forEach(el=>{
   if(el.hasAttribute('aria-label'))return;
   const name=names[el.dataset.field]||el.placeholder||'任务信息';
   const prefix=el.closest('.ctask')?'子任务':el.closest('.node')?'节点':'支线';
   el.setAttribute('aria-label',prefix+name);
 });
 $('sync')?.setAttribute('role','status');
 $('toast')?.setAttribute('role','status');
}
function syncDialogs(){
 const opened=layers.filter(x=>x.classList.contains('show'));
 const newLayers=opened.filter(x=>!stack.includes(x));
 for(const layer of newLayers){stack.push(layer);origins.set(layer,lastTrigger);}
 stack=stack.filter(x=>opened.includes(x));
 stack.sort((a,b)=>(Number(getComputedStyle(a).zIndex)||0)-(Number(getComputedStyle(b).zIndex)||0));
 const top=stack.at(-1);
 document.querySelector('.app-shell').inert=!!top;
 layers.forEach(layer=>{
   layer.inert=!!top&&layer!==top;
   const dialog=layer.querySelector('[role=dialog]');
   if(dialog)dialog.setAttribute('aria-modal',String(layer===top));
 });
 document.body.classList.toggle('modal-open',!!top);
 if(previousTop&&!opened.includes(previousTop)){
   const origin=origins.get(previousTop);
   if(origin?.isConnected&&origin.getClientRects().length&&!origin.closest('[inert]'))origin.focus();
 }
 if(top&&!top.contains(document.activeElement))visibleControls(top)[0]?.focus();
 previousTop=top||null;
 nameControls();
}
document.addEventListener('click',e=>{
 const trigger=e.target.closest('button,summary,[role=button]');if(trigger)lastTrigger=trigger;
 const menu=$('utilityMenu');
 if(menu?.open&&!menu.contains(e.target))menu.open=false;
 if(e.target.closest('#utilityMenu button'))menu.open=false;
},true);
document.addEventListener('keydown',e=>{
 const top=stack.at(-1);if(!top)return;
 if(e.key==='Escape'){
  const close={mask:'btnCancel',typeMask:'btnTypeCancel',chainMask:'btnCloseChain',settingsMask:'closeSettings',captureMask:'captureClose',readmeMask:'readmeClose',personalInboxMask:'personalInboxClose'}[top.id];
  if(close){e.preventDefault();e.stopImmediatePropagation();$(close)?.click();}return;
 }
 if(e.key==='Tab'){
  const all=visibleControls(top),first=all[0],last=all.at(-1);
  if(e.shiftKey&&document.activeElement===first){e.preventDefault();e.stopImmediatePropagation();last?.focus();}
  else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();e.stopImmediatePropagation();first?.focus();}
 }
},true);
new MutationObserver(syncDialogs).observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['class']});
function settingsTab(name){
 const admin=typeof isAdmin!=='undefined'&&isAdmin;
 $('settingsAccountsTab').hidden=!admin;$('settingsAiTab').hidden=true;
 if(!admin&&name!=='workspace')name='workspace';
 $('settingsWorkspace').hidden=name!=='workspace';
 $('accountManagement').hidden=name!=='accounts';
 $('deepseekSettings').hidden=name!=='ai';
 for(const tab of $('settingsNav').querySelectorAll('button')){tab.setAttribute('aria-selected',String(tab.dataset.settingsTab===name));tab.tabIndex=tab.dataset.settingsTab===name?0:-1;}
}
$('settingsNav').addEventListener('click',e=>{const button=e.target.closest('[data-settings-tab]');if(button)settingsTab(button.dataset.settingsTab);});
$('settingsNav').addEventListener('keydown',e=>{
 if(!['ArrowLeft','ArrowRight','Home','End'].includes(e.key))return;
 const tabs=[...e.currentTarget.querySelectorAll('button')].filter(x=>!x.hidden);let index=tabs.indexOf(document.activeElement);
 index=e.key==='Home'?0:e.key==='End'?tabs.length-1:(index+(e.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length;
 e.preventDefault();settingsTab(tabs[index].dataset.settingsTab);tabs[index].focus();
});
$('btnSettings').addEventListener('click',()=>settingsTab('workspace'));
$('aiTab').addEventListener('keydown',captureTabs);
$('inboxTab').addEventListener('keydown',captureTabs);
function captureTabs(e){if(['ArrowLeft','ArrowRight','Home','End'].includes(e.key)){e.preventDefault();const target=e.key==='Home'?$('aiTab'):e.key==='End'?$('inboxTab'):e.currentTarget.id==='aiTab'?$('inboxTab'):$('aiTab');target.click();target.focus();}}
nameControls();syncDialogs();
})();
