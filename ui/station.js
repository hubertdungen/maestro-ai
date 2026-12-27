'use strict';
const $=id=>document.getElementById(id);
const rooms=[
 ['command','Comando','Coordenação','#72cadf'],['research','Investigação','Scout · Analyst','#74bce6'],['engineering','Engenharia','Maker','#d6ae6e'],
 ['security','Segurança','Auditor','#ea8585'],['laboratory','Laboratório','Ollama','#b9a2ff'],['archive','Arquivo','Scribe','#84daba'],['home','Casa','Home Assistant','#9ee4a7'],['nas','Pavilion-NAS','Docker · Discos','#91c8e8'],['media','Media','Sonarr · Radarr','#e19fc6']
];
let selected='', snapshot=null, local=null, profiles=[], schedules=[], busy=false, loading=false, submission=null;
function node(tag,text,className){const n=document.createElement(tag);if(text!=null)n.textContent=text;if(className)n.className=className;return n;}
function action(text,fn){const b=node('button',text,'secondary');b.type='button';b.onclick=async()=>{b.disabled=true;try{await fn();}catch(e){notice(e.message);}finally{b.disabled=false;}};return b;}
function notice(text){$('notice').textContent=text;}
async function api(path,body){const opts={cache:'no-store',credentials:'same-origin',signal:AbortSignal.timeout(20000)};if(body!==undefined)Object.assign(opts,{method:'POST',headers:{'Content-Type':'application/json','X-Maestro-Action':'1'},body:JSON.stringify(body)});const r=await fetch(path,opts);let d;try{d=await r.json();}catch{throw Error('NAS: HTTP '+r.status);}if(!r.ok||d.ok===false)throw Error(d.error||'NAS: HTTP '+r.status);return d;}
function openChat(id){try{sessionStorage.setItem('maestro_resume_state',JSON.stringify({chatId:id,mod:'chat'}));localStorage.setItem('maestro_last_chat',id);}catch{}location.href='/';}
function status(s){return({running:'Em execução',queued:'Em fila',interrupted:'Interrompida',blocked:'Bloqueada',done:'Concluída',failed:'Falhou',stopped:'Parada',cancelled:'Cancelada',pending:'Pendente'})[s]||s||'A aguardar';}
function chip(s){const c=node('span',status(s),'chip');c.dataset.state=s;return c;}
function empty(parent,t){parent.append(node('p',t,'muted'));}
function mapInit(){for(const [id,title,sub,color] of rooms){const b=node('button',null,'room');b.type='button';b.dataset.room=id;b.style.setProperty('--room',color);b.setAttribute('aria-pressed','false');const equipment=node('div',null,'equipment');equipment.setAttribute('aria-hidden','true');for(let i=0;i<3;i++)equipment.append(node('i'));const crew=node('div',null,'crew');crew.setAttribute('aria-hidden','true');b.append(node('strong',title),node('small',sub),equipment,crew,node('small','A consultar…','count'));b.onclick=()=>{selected=id;render();selectInventory();const proj={home:'casa',nas:'nas',media:'media'}[id];if(proj&&Array.from($('project').options).some(o=>o.value===proj))$('project').value=proj;};$('map').append(b);}}
function render(){if(!snapshot)return;const w=snapshot.workers||[],q=snapshot.queue||[];$('active').textContent=w.filter(x=>x.status==='running').length;$('waiting').textContent=q.filter(x=>x.status==='queued').length;$('queueState').textContent=snapshot.paused?'Fila: pausada':'Fila: activa';$('pause').textContent=snapshot.paused?'Retomar admissões':'Pausar admissões';$('pause').disabled=false;
for(const r of $('map').children){const members=w.filter(x=>x.room===r.dataset.room&&x.status==='running');r.dataset.active=String(members.length>0);r.setAttribute('aria-pressed',String(selected===r.dataset.room));r.querySelector('.crew').replaceChildren(...members.slice(0,12).map(()=>node('i',null,'sprite')));r.querySelector('.count').textContent=members.length+' em execução';}
$('roomTitle').textContent=selected?rooms.find(r=>r[0]===selected)[1]:'Todas as missões';const shown=w.filter(x=>!selected||x.room===selected);$('roomSummary').textContent=shown.length+' etapas de missões activas';const p=$('workers');p.replaceChildren();if(!shown.length)empty(p,'Sem actividade nesta área.');for(const x of shown){const e=node('div',null,'item');e.append(node('strong',x.title||'Missão'),chip(x.status),node('small',x.model||'Motor por seleccionar'),node('small',x.step||''));if(x.depends_on?.length)e.append(node('small','Depende de: '+x.depends_on.join(', ')));if(x.read_only)e.append(node('small','Modo declarado: leitura'));if(x.chat_id)e.append(action('Abrir conversa',()=>openChat(x.chat_id)));p.append(e);}
const qp=$('queue');qp.replaceChildren();if(!q.length)empty(qp,'Sem pedidos pendentes.');for(const x of q){const e=node('div',null,'item'), row=node('div',null,'actions');e.append(node('strong',x.title||x.project||'Missão'),chip(x.status),node('small',x.reason));if(x.chat_id)row.append(action('Abrir',()=>openChat(x.chat_id)));if(x.status==='queued'||x.status==='interrupted')row.append(action('Cancelar',async()=>{if(confirm('Cancelar este pedido?')){await api('/api/chat/queue/cancel',{task_id:x.id});await refresh();}}));if(['interrupted','stopped'].includes(x.status))row.append(action('Retomar',async()=>{await api('/api/chat/queue/retry',{task_id:x.id});await refresh();}));if(x.status==='running')row.append(action('Parar conversa',async()=>{if(confirm('Parar a execução desta conversa?')){await api('/api/chat/stop',{id:x.chat_id});await refresh();}}));e.append(row);qp.append(e);}}
async function refresh(){if(loading)return;loading=true;try{snapshot=await api('/api/station');$('connection').textContent='NAS · ligado';render();}catch(e){$('connection').textContent='NAS · sem ligação / dados desactualizados';$('pause').disabled=true;notice(e.message);}finally{loading=false;}}
async function loadLocal(){try{local=await api('/api/local/status');$('local').textContent=local.game_mode?'Jogo':local.state==='available'?'Online':local.state==='offline'?'Offline':'Indisp.';$('localDetail').textContent=(local.reason||'Ollama disponível')+(local.busy?' · GPU ocupada':'');const el=$('profileModel'),v=el.value;el.replaceChildren(new Option('Automático local',''));for(const m of local.models||[])el.add(new Option(m.name,'local:'+m.name));if(v&&!Array.from(el.options).some(o=>o.value===v))el.add(new Option(v,v));el.value=v;}catch{$('local').textContent='—';$('localDetail').textContent='Telemetria indisponível';}}
async function loadProfiles(){try{profiles=(await api('/api/local/assistants')).assistants||[];const p=$('assistants');p.replaceChildren();if(!profiles.length)empty(p,'Sem perfis configurados.');for(const a of profiles){const e=node('div',null,'item'),row=node('div',null,'actions');e.append(node('strong',a.name),node('small',a.model_id||'Modelo local automático'));row.append(action('Conversar',async()=>{const c=(await api('/api/chat/new',{project:'nas',engine:'local'})).chat;await api('/api/local/chat',{id:c.id,assistant_id:a.id});openChat(c.id);}),action('Editar',()=>{const form=$('profile');form.closest('details').open=true;$('profileId').value=a.id;$('profileName').value=a.name;$('profileSystem').value=a.system;$('profileExamples').value=a.examples||'';const m=$('profileModel');if(a.model_id&&!Array.from(m.options).some(o=>o.value===a.model_id))m.add(new Option(a.model_id,a.model_id));m.value=a.model_id||'';$('profileMemory').checked=a.memory;form.scrollIntoView({block:'nearest'});}));e.append(row);p.append(e);}}catch(e){notice(e.message);}}
async function loadRoutines(){try{schedules=(await api('/api/schedules')).schedules||[];const p=$('routines');p.replaceChildren();const a=schedules.filter(s=>s.kind==='maestro_prompt');if(!a.length)empty(p,'Sem rotinas de IA.');for(const s of a){const e=node('div',null,'item'),row=node('div',null,'actions');e.append(node('strong',s.name+' · '+s.time_hhmm),node('small',s.execute_real?(s.enabled?'Execução diária activa':'Pausada'):'Legado: requer autorização para execução real'),node('small',s.last_result||''));if(!s.execute_real)row.append(action('Autorizar rotina',async()=>{if(confirm('Autorizar execução diária real, incluindo os modelos externos dentro das quotas?')){await api('/api/schedules/save',{...s,execute_real:true,enabled:true});await loadRoutines();}}));else row.append(action(s.enabled?'Pausar':'Activar',async()=>{await api('/api/schedules/toggle',{id:s.id});await loadRoutines();}));row.append(action('Executar agora',async()=>{if(confirm('Enviar esta missão para a fila do Maestro?')){const d=await api('/api/schedules/run',{id:s.id});notice(d.result);await Promise.all([loadRoutines(),refresh()]);}}));e.append(row);p.append(e);}}catch(e){notice(e.message);}}
function submit(form,fn){form.onsubmit=async e=>{e.preventDefault();const b=form.querySelector('button');if(b.disabled)return;b.disabled=true;try{await fn();}catch(err){notice(err.message);}finally{b.disabled=false;}};}
submit($('mission'),async()=>{const goal=$('objective').value.trim();if(!goal)return;const project=$('project').value;if(!submission||submission.goal!==goal||submission.project!==project){const c=(await api('/api/chat/new',{project,engine:'auto'})).chat;submission={id:c.id,project,goal,key:crypto.randomUUID?.()||String(Date.now())+'-'+Math.random()};}await api('/api/chat/send',{id:submission.id,project,engine:'auto',text:goal,images:[],docs:[],request_id:submission.key});submission=null;$('objective').value='';notice('Missão enviada à fila.');await refresh();});
submit($('profile'),async()=>{await api('/api/local/assistant/save',{id:$('profileId').value,name:$('profileName').value,system:$('profileSystem').value,examples:$('profileExamples').value,model_id:$('profileModel').value,memory:$('profileMemory').checked});notice('Perfil guardado no NAS.');$('profile').reset();$('profileId').value='';await loadProfiles();});
submit($('routine'),async()=>{await api('/api/schedules/save',{name:$('routineName').value,time_hhmm:$('routineTime').value,target:$('routineText').value,kind:'maestro_prompt',execute_real:true,enabled:true});$('routine').reset();notice('Rotina autorizada e guardada.');await loadRoutines();});
$('clearProfile').onclick=()=>{$('profile').reset();$('profileId').value='';};$('all').onclick=()=>{selected='';render();selectInventory();};$('pause').onclick=async()=>{if(!snapshot||busy)return;busy=true;$('pause').disabled=true;try{await api('/api/queue/policy',{paused:!snapshot.paused});await refresh();}catch(e){notice(e.message);}finally{busy=false;$('pause').disabled=false;}};
mapInit();refresh();loadLocal();loadProfiles();loadRoutines();api('/api/folders').then(d=>{const el=$('project');for(const f of d.folders||[])if(f.id&&f.id!=='nas')el.add(new Option(f.name,f.id));}).catch(()=>{});
setInterval(()=>{if(!document.hidden)refresh();},4000);setInterval(()=>{if(!document.hidden)loadLocal();},15000);

let inventoryData={}, inventoryBusy={}, inventoryEpoch=0;
const inventoryRoutes={home:'/api/station/home',nas:'/api/station/nas',media:'/api/media/queue'};
function fmtBytes(n){if(n==null)return '—';const gb=n/1e9;return gb>=1000?(gb/1000).toFixed(2)+' TB':gb.toFixed(1)+' GB';}
function matchesFilter(x){const q=$('deviceFilter').value.toLowerCase().trim();return !q||Object.values(x).some(v=>typeof v==='string'&&v.toLowerCase().includes(q));}
function metric(label,detail,pct){const e=node('div',null,'item');e.append(node('strong',label),node('small',detail));if(Number.isFinite(pct)){const bar=node('div',null,'device-meter'),fill=node('i');fill.style.width=Math.max(0,Math.min(100,pct))+'%';fill.dataset.high=String(pct>85);bar.append(fill);e.append(bar);}return e;}
function selectInventory(){
 const show=!!inventoryRoutes[selected];$('inventory').hidden=!show;if(!show)return;
 inventoryEpoch++;$('inventoryTitle').textContent={home:'Entidades da casa',nas:'Inventário do NAS',media:'Fila de media'}[selected];
 $('filterWrap').hidden=selected==='nas';$('deviceFilter').value='';$('devices').replaceChildren();$('inventoryStatus').textContent='A consultar…';
 loadInventory(selected,true);
}
function renderInventory(){
 const current=selected, data=inventoryData[current];if(!data||!inventoryRoutes[current])return;
 const p=$('devices');p.replaceChildren();$('inventoryStatus').textContent=data.error||'Actualizado às '+new Date((data.checked_at||data.updated_at||Date.now()/1000)*1000).toLocaleTimeString('pt-PT');
 if(data.error){empty(p,'Dados indisponíveis. Nenhum controlo enviado.');return;}
 if(current==='home'){
  const rows=(data.entities||[]).filter(matchesFilter);if(!rows.length)empty(p,'Sem entidades correspondentes.');
  for(const x of rows){const e=node('div',null,'item');if(x.state==='on'||x.state==='off')e.classList.add('device-'+x.state);e.append(node('strong',x.name),node('small',x.entity_id),node('span',x.state+(x.unit?' '+x.unit:''),'chip'));
   if(x.controllable){const desired=x.state==='on'?'turn_off':'turn_on', label=x.state==='on'?'Desligar':'Ligar';
    e.append(action(label,async()=>{if(!confirm(label+' '+x.name+'?'))return;
      try{await api('/api/station/home/action',{entity_id:x.entity_id,action:desired,expected_state:x.state});notice('Comando aceite pelo Home Assistant. A confirmar estado.');}finally{await loadInventory('home',true);}
    }));
   }p.append(e);
  }
 }else if(current==='nas'){
  const h=data.host||{};if(h.hostname)p.append(metric(h.hostname,'Carga 1 min: '+Number(h.load_1m||0).toFixed(2)+' · Uptime: '+Math.floor((h.uptime_seconds||0)/3600)+' h'));
  if(h.memory_total)p.append(metric('Memória RAM',fmtBytes(h.memory_total-h.memory_available)+' / '+fmtBytes(h.memory_total),100*(h.memory_total-h.memory_available)/h.memory_total));
  for(const d of data.storage||[])p.append(metric(d.mount,fmtBytes(d.available)+' livres de '+fmtBytes(d.total),100*d.used/d.total));
  if((data.storage||[]).length===0)empty(p,'Sem volumes locais identificados.');
  for(const c of data.containers||[])p.append(metric(c.name,c.state+' · '+c.status+' · '+c.image));
  if((data.containers||[]).length===0)empty(p,'Sem inventário Docker.');
  for(const [k,v] of Object.entries(data.errors||{}))empty(p,k+': '+v);
 }else{
  const rows=(data.queue||[]).filter(matchesFilter);if(!rows.length)empty(p,'Sem itens activos na fila.');
  for(const x of rows)p.append(metric(x.title||x.source||'Media',(x.status_label||x.status||'')+' · '+(x.timeleft||''),Number(x.progress||0)));
  for(const error of data.errors||[])empty(p,error);
 }
}
async function loadInventory(room,force=false){
 if(!inventoryRoutes[room]||inventoryBusy[room])return;
 if(!force&&room==='media')return; // Media can paginate large libraries; require deliberate refresh.
 inventoryBusy[room]=true;
 try{const data=await api(inventoryRoutes[room]);inventoryData[room]=data;if(selected===room)renderInventory();}
 catch(e){inventoryData[room]={error:e.message};if(selected===room)renderInventory();}
 finally{inventoryBusy[room]=false;}
}
$('deviceFilter').oninput=renderInventory;$('refreshInventory').onclick=()=>loadInventory(selected,true);
setInterval(()=>{if(!document.hidden&&selected==='home')loadInventory('home');},15000);
setInterval(()=>{if(!document.hidden&&selected==='nas')loadInventory('nas');},30000);
