'use strict';
const $=id=>document.getElementById(id);
const rooms=[
 ['command','Comando','Coordenação','#72cadf'],['research','Investigação','Scout · Analyst','#74bce6'],['engineering','Engenharia','Maker','#d6ae6e'],
 ['security','Segurança','Auditor','#ea8585'],['laboratory','Laboratório','Ollama','#b9a2ff'],['archive','Arquivo','Scribe','#84daba'],['home','Casa','Home Assistant','#9ee4a7'],['nas','Pavilion-NAS','Docker · Discos','#91c8e8'],['media','Media','Sonarr · Radarr','#e19fc6']
];
let inventoryData={}, inventoryBusy={}, inventoryEpoch=0;
let selected='', snapshot=null, local=null, profiles=[], schedules=[], busy=false, loading=false, submission=null;
function node(tag,text,className){const n=document.createElement(tag);if(text!=null)n.textContent=text;if(className)n.className=className;return n;}
function action(text,fn){const b=node('button',text,'secondary');b.type='button';b.onclick=async()=>{b.disabled=true;try{await fn();}catch(e){notice(e.message);}finally{b.disabled=false;}};return b;}
function notice(text){$('notice').textContent=text;}
async function api(path,body){const opts={cache:'no-store',credentials:'same-origin',signal:AbortSignal.timeout(20000)};if(body!==undefined)Object.assign(opts,{method:'POST',headers:{'Content-Type':'application/json','X-Maestro-Action':'1'},body:JSON.stringify(body)});const r=await fetch(path,opts);let d;try{d=await r.json();}catch{throw Error('NAS: HTTP '+r.status);}if(!r.ok||d.ok===false)throw Error(d.error||'NAS: HTTP '+r.status);return d;}
function openChat(id){try{sessionStorage.setItem('maestro_resume_state',JSON.stringify({chatId:id,mod:'chat'}));localStorage.setItem('maestro_last_chat',id);}catch{}location.href='/';}
function status(s){return({running:'Em execução',queued:'Em fila',interrupted:'Interrompida',blocked:'Bloqueada',done:'Concluída',failed:'Falhou',stopped:'Parada',cancelled:'Cancelada',pending:'Pendente',on:'Ligado',off:'Desligado',unavailable:'Indisponível',unknown:'Desconhecido'})[s]||s||'A aguardar';}
function chip(s){const c=node('span',status(s),'chip');c.dataset.state=s;return c;}
function empty(parent,t){parent.append(node('p',t,'muted'));}
// --- Salas em píxel: cada luz é um interruptor, contentor ou missão real ---
const RW=128,RH=60,scenes={},calm=matchMedia('(prefers-reduced-motion: reduce)').matches;let tick=0;
const homeLights=()=>((inventoryData.home||{}).entities||[]).filter(e=>e.controllable);
const containers=()=>(inventoryData.nas||{}).containers||[];
const sick=c=>/unhealthy|restarting|dead/i.test(c.status+' '+c.state);
function roomLine(id,n){
 const run=n?n+' em execução':'';
 if(id==='home'){const l=homeLights();if(l.length)return (run?run+' · ':'')+l.filter(e=>e.state==='on').length+' de '+l.length+' ligados';}
 if(id==='nas'){const c=containers();if(c.length){const bad=c.filter(sick).length;return (run?run+' · ':'')+c.filter(x=>x.state==='running').length+' de '+c.length+' a correr'+(bad?' · '+bad+' com problemas':'');}}
 if(id==='laboratory'&&local)return (run?run+' · ':'')+(local.state==='available'?'PC ligado':'PC desligado');
 return run||'Livre';
}
function drawAll(){for(const id in scenes)drawRoom(id,scenes[id]);}
function drawRoom(id,s){
 const c=s.ctx,R=(x,y,w,h,f)=>{c.fillStyle=f;c.fillRect(x,y,w,h);},col=s.color,busy=s.crew>0;
 R(0,0,RW,RH,'#1b2f38');for(let y=20;y<RH;y+=8)for(let x=(y/8&1)*8;x<RW;x+=16)R(x,y,8,8,'#20363f');
 R(0,0,RW,18,'#2c434d');R(0,16,RW,2,'#53707b');R(0,18,RW,1,'#0c181e');
 for(let x=6;x<RW;x+=30)R(x,1,16,1,busy?'#e8fbff':'#5d7a84');
 const screen=(x,y,w,h)=>{R(x,y,w,h,'#0a161c');R(x+1,y+1,w-2,h-2,'#12303a');for(let i=2;i<h-1;i+=2)R(x+2,y+i,2+((i*7+x+(busy?tick:0))%(w-4)),1,col);};
 const desk=(x,y)=>{R(x,y,18,6,'#57707a');R(x,y+6,18,3,'#33474f');screen(x+4,y-7,10,7);};
 const shelf=(x,y,colors)=>{R(x,y,16,22,'#4a3a31');for(let r=0;r<3;r++){R(x+1,y+1+r*7,14,6,'#231a16');for(let i=0;i<6;i++)R(x+2+i*2,y+2+r*7+(i*r)%2,1,5-(i*r)%2,colors[(i+r)%colors.length]);}};
 if(id==='command'){screen(34,3,60,11);R(50,32,28,14,'#46606a');R(52,30,24,12,'#0d2129');c.globalAlpha=.55+.25*Math.sin(tick/4);R(60,33,8,6,col);R(63,24,2,9,col);c.globalAlpha=1;desk(10,30);desk(100,30);}
 else if(id==='research'){screen(8,4,24,10);shelf(94,8,['#d6ae6e','#74bce6','#ea8585']);shelf(110,8,['#84daba','#b9a2ff','#d6ae6e']);desk(20,34);desk(56,34);}
 else if(id==='engineering'){R(20,32,52,8,'#7a6242');R(20,40,52,4,'#4a3a27');const a=busy?Math.round(6*Math.sin(tick/3)):0;R(44+a,22,3,10,col);R(38+a,20,14,3,'#a8b9bf');R(92,24,24,22,'#26343b');R(94,26,20,14,'#0d1a20');R(98+((busy?tick:4)%12),30,4,3,col);R(96,38,16,1,'#a8b9bf');}
 else if(id==='security'){for(let i=0;i<5;i++)screen(8+i*23,3,20,11);desk(34,34);desk(74,34);R(116,22,4,4,busy&&tick%6<3?'#ff6b6b':'#5a2f33');}
 else if(id==='laboratory'){const on=local&&local.state==='available';R(48,22,32,26,'#28243b');R(50,24,28,22,'#14111f');for(let i=0;i<3;i++){R(53+i*9,28,6,14,on?col:'#3a3550');if(on)R(55+i*9,30+(tick+i*3)%10,2,2,'#ffffff');}desk(12,34);screen(90,4,26,10);}
 else if(id==='archive'){for(let i=0;i<5;i++)shelf(6+i*19,8,['#84daba','#d6ae6e','#74bce6','#ea8585']);desk(104,34);}
 else if(id==='home'){R(4,3,120,12,'#13222a');homeLights().slice(0,36).forEach((e,i)=>{const x=7+(i%18)*6.5|0,y=5+(i/18|0)*5;R(x,y,4,3,e.state==='on'?'#ffe28a':'#33474f');});R(14,34,34,8,'#7b5a5a');R(14,30,34,5,'#956d6d');R(12,32,3,11,'#956d6d');R(47,32,3,11,'#956d6d');R(86,32,22,4,'#8a6b4a');R(88,36,2,8,'#5d4833');R(104,36,2,8,'#5d4833');R(96,25,3,7,'#5a8f5e');R(94,23,7,4,'#7cc081');}
 else if(id==='nas'){const list=containers();for(let r=0;r<5;r++){const x=8+r*20;R(x,8,16,36,'#0b151a');R(x+1,9,14,34,'#263a44');}list.slice(0,60).forEach((k,i)=>{const r=i/12|0,j=i%12,x=11+r*20,y=11+j*2.6|0;R(x,y,10,1,'#16252c');const st=sick(k)?(tick%6<3?'#ff6b6b':'#7a3034'):k.state==='running'?((tick+i*5)%23===0?'#eafff2':'#5fe0a0'):'#4a5a62';R(x+(i%3),y,3,1,st);});((inventoryData.nas||{}).storage||[]).slice(0,4).forEach((d,i)=>{const h=30,u=Math.round(h*(1-d.available/d.total));R(110+i*4,12,3,h,'#0b151a');R(110+i*4,12+h-u,3,u,u/h>.85?'#e8a56a':col);});}
 else if(id==='media'){screen(38,2,52,13);R(20,30,88,4,'#6b3f55');R(20,38,88,4,'#6b3f55');for(let i=0;i<9;i++){R(23+i*9,28,6,4,'#8d5570');R(23+i*9,36,6,4,'#8d5570');}}
 // Tripulação: um residente em repouso; cada missão em execução põe um agente a andar.
 const man=(x,y,f,on)=>{R(x+1,y+10,5,1,'#0c181e');R(x+2,y,3,3,'#e6c3a0');R(x+1,y+3,5,4,f);R(x+2,y+7,1,3,'#2b3b43');R(x+4,y+7,1,3,'#2b3b43');if(on&&tick%4<2){R(x+2,y+9,1,1,'#1b2f38');}};
 if(!busy){c.globalAlpha=.6;man(60,46,col,false);c.globalAlpha=1;if(!calm&&tick%12<8)R(67,44-(tick%12>>2),2,1,'#a8c1c8');}
 for(let i=0;i<Math.min(s.crew,8);i++){const span=RW-14,t=(tick+i*31)%(span*2),x=t<span?t:span*2-t;man(3+x,45+(i%2)*3,col,true);R(10+x,40+(i%2)*3,4,3,'#ffffff');R(9+x,43+(i%2)*3,1,1,'#ffffff');}
}
function mapInit(){for(const [id,title,sub,color] of rooms){const b=node('button',null,'room');b.type='button';b.dataset.room=id;b.style.setProperty('--room',color);b.setAttribute('aria-pressed','false');const cv=node('canvas');cv.width=RW;cv.height=RH;cv.setAttribute('aria-hidden','true');b.append(node('strong',title),node('small',sub),cv,node('small','A consultar…','count'));scenes[id]={ctx:cv.getContext('2d'),color,crew:0};b.onclick=()=>{selected=id;render();selectInventory();if(innerWidth<=780)$('roomTitle').scrollIntoView({behavior:calm?'auto':'smooth',block:'start'});const proj={home:'casa',nas:'nas',media:'media'}[id];if(proj&&Array.from($('project').options).some(o=>o.value===proj))$('project').value=proj;};$('map').append(b);}}
function render(){if(!snapshot)return;const w=snapshot.workers||[],q=snapshot.queue||[];$('active').textContent=w.filter(x=>x.status==='running').length;$('waiting').textContent=q.filter(x=>x.status==='queued').length;$('queueState').textContent=snapshot.paused?'Fila: pausada':'Fila: ativa';$('pause').textContent=snapshot.paused?'Retomar admissões':'Pausar admissões';$('pause').disabled=false;
for(const r of $('map').children){const members=w.filter(x=>x.room===r.dataset.room&&x.status==='running');r.dataset.active=String(members.length>0);r.setAttribute('aria-pressed',String(selected===r.dataset.room));scenes[r.dataset.room].crew=members.length;r.querySelector('.count').textContent=roomLine(r.dataset.room,members.length);}
$('roomTitle').textContent=selected?rooms.find(r=>r[0]===selected)[1]:'Todas as missões';const shown=w.filter(x=>!selected||x.room===selected);$('roomSummary').textContent=shown.length+' etapas de missões ativas';const p=$('workers');p.replaceChildren();if(!shown.length)empty(p,'Sem atividade nesta área.');for(const x of shown){const e=node('div',null,'item');e.append(node('strong',x.title||'Missão'),chip(x.status),node('small',x.model||'Motor por selecionar'),node('small',x.step||''));if(x.depends_on?.length)e.append(node('small','Depende de: '+x.depends_on.join(', ')));if(x.read_only)e.append(node('small','Modo declarado: leitura'));if(x.chat_id)e.append(action('Abrir conversa',()=>openChat(x.chat_id)));p.append(e);}
const qp=$('queue');qp.replaceChildren();if(!q.length)empty(qp,'Sem pedidos pendentes.');for(const x of q){const e=node('div',null,'item'), row=node('div',null,'actions');e.append(node('strong',x.title||x.project||'Missão'),chip(x.status),node('small',x.reason));if(x.chat_id)row.append(action('Abrir',()=>openChat(x.chat_id)));if(x.status==='queued'||x.status==='interrupted')row.append(action('Cancelar',async()=>{if(confirm('Cancelar este pedido?')){await api('/api/chat/queue/cancel',{task_id:x.id});await refresh();}}));if(['interrupted','stopped'].includes(x.status))row.append(action('Retomar',async()=>{await api('/api/chat/queue/retry',{task_id:x.id});await refresh();}));if(x.status==='running')row.append(action('Parar conversa',async()=>{if(confirm('Parar a execução desta conversa?')){await api('/api/chat/stop',{id:x.chat_id});await refresh();}}));e.append(row);qp.append(e);}}
async function refresh(){if(loading)return;loading=true;try{snapshot=await api('/api/station');$('connection').textContent='NAS · ligado';render();}catch(e){$('connection').textContent='NAS · sem ligação / dados desatualizados';$('pause').disabled=true;notice(e.message);}finally{loading=false;}}
async function loadLocal(){try{local=await api('/api/local/status');$('local').textContent=local.game_mode?'Jogo':local.state==='available'?'Online':local.state==='offline'?'Offline':'Indisp.';$('localDetail').textContent=(local.reason||'Ollama disponível')+(local.busy?' · GPU ocupada':'');const el=$('profileModel'),v=el.value;el.replaceChildren(new Option('Automático local',''));for(const m of local.models||[])el.add(new Option(m.name,'local:'+m.name));if(v&&!Array.from(el.options).some(o=>o.value===v))el.add(new Option(v,v));el.value=v;}catch{$('local').textContent='—';$('localDetail').textContent='Telemetria indisponível';}}
async function loadProfiles(){try{profiles=(await api('/api/local/assistants')).assistants||[];const p=$('assistants');p.replaceChildren();if(!profiles.length)empty(p,'Sem perfis configurados.');for(const a of profiles){const e=node('div',null,'item'),row=node('div',null,'actions');e.append(node('strong',a.name),node('small',a.model_id||'Modelo local automático'));row.append(action('Conversar',async()=>{const c=(await api('/api/chat/new',{project:'nas',engine:'local'})).chat;await api('/api/local/chat',{id:c.id,assistant_id:a.id});openChat(c.id);}),action('Editar',()=>{const form=$('profile');form.closest('details').open=true;$('profileId').value=a.id;$('profileName').value=a.name;$('profileSystem').value=a.system;$('profileExamples').value=a.examples||'';const m=$('profileModel');if(a.model_id&&!Array.from(m.options).some(o=>o.value===a.model_id))m.add(new Option(a.model_id,a.model_id));m.value=a.model_id||'';$('profileMemory').checked=a.memory;form.scrollIntoView({block:'nearest'});}));e.append(row);p.append(e);}}catch(e){notice(e.message);}}
async function loadRoutines(){try{schedules=(await api('/api/schedules')).schedules||[];const p=$('routines');p.replaceChildren();const a=schedules.filter(s=>s.kind==='maestro_prompt');if(!a.length)empty(p,'Sem rotinas de IA.');for(const s of a){const e=node('div',null,'item'),row=node('div',null,'actions');e.append(node('strong',s.name+' · '+s.time_hhmm),node('small',s.execute_real?(s.enabled?'Execução diária ativa':'Pausada'):'Legado: requer autorização para execução real'),node('small',s.last_result||''));if(!s.execute_real)row.append(action('Autorizar rotina',async()=>{if(confirm('Autorizar execução diária real, incluindo os modelos externos dentro das quotas?')){await api('/api/schedules/save',{...s,execute_real:true,enabled:true});await loadRoutines();}}));else row.append(action(s.enabled?'Pausar':'Ativar',async()=>{await api('/api/schedules/toggle',{id:s.id});await loadRoutines();}));row.append(action('Executar agora',async()=>{if(confirm('Enviar esta missão para a fila do Maestro?')){const d=await api('/api/schedules/run',{id:s.id});notice(d.result);await Promise.all([loadRoutines(),refresh()]);}}));e.append(row);p.append(e);}}catch(e){notice(e.message);}}
function submit(form,fn){form.onsubmit=async e=>{e.preventDefault();const b=form.querySelector('button');if(b.disabled)return;b.disabled=true;try{await fn();}catch(err){notice(err.message);}finally{b.disabled=false;}};}
submit($('mission'),async()=>{const goal=$('objective').value.trim();if(!goal)return;const project=$('project').value;if(!submission||submission.goal!==goal||submission.project!==project){const c=(await api('/api/chat/new',{project,engine:'auto'})).chat;submission={id:c.id,project,goal,key:crypto.randomUUID?.()||String(Date.now())+'-'+Math.random()};}await api('/api/chat/send',{id:submission.id,project,engine:'auto',text:goal,images:[],docs:[],request_id:submission.key});submission=null;$('objective').value='';notice('Missão enviada à fila.');await refresh();});
submit($('profile'),async()=>{await api('/api/local/assistant/save',{id:$('profileId').value,name:$('profileName').value,system:$('profileSystem').value,examples:$('profileExamples').value,model_id:$('profileModel').value,memory:$('profileMemory').checked});notice('Perfil guardado no NAS.');$('profile').reset();$('profileId').value='';await loadProfiles();});
submit($('routine'),async()=>{await api('/api/schedules/save',{name:$('routineName').value,time_hhmm:$('routineTime').value,target:$('routineText').value,kind:'maestro_prompt',execute_real:true,enabled:true});$('routine').reset();notice('Rotina autorizada e guardada.');await loadRoutines();});
$('clearProfile').onclick=()=>{$('profile').reset();$('profileId').value='';};$('all').onclick=()=>{selected='';render();selectInventory();};$('pause').onclick=async()=>{if(!snapshot||busy)return;busy=true;$('pause').disabled=true;try{await api('/api/queue/policy',{paused:!snapshot.paused});await refresh();}catch(e){notice(e.message);}finally{busy=false;$('pause').disabled=false;}};
mapInit();drawAll();setInterval(()=>{if(!document.hidden&&!calm){tick++;drawAll();}},180);refresh();loadLocal();loadProfiles();loadRoutines();api('/api/folders').then(d=>{const el=$('project');for(const f of d.folders||[])if(f.id&&f.id!=='nas')el.add(new Option(f.name,f.id));}).catch(()=>{});
setInterval(()=>{if(!document.hidden)refresh();},4000);setInterval(()=>{if(!document.hidden)loadLocal();},15000);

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
 const p=$('devices');p.replaceChildren();$('inventoryStatus').textContent=data.error||'Atualizado às '+new Date((data.checked_at||data.updated_at||Date.now()/1000)*1000).toLocaleTimeString('pt-PT');
 if(data.error){empty(p,'Dados indisponíveis. Nenhum controlo enviado.');return;}
 if(current==='home'){
  const rows=(data.entities||[]).filter(matchesFilter);if(!rows.length)empty(p,'Sem entidades correspondentes.');
  for(const x of rows){const e=node('div',null,'item');if(x.state==='on'||x.state==='off')e.classList.add('device-'+x.state);e.append(node('strong',x.name),node('small',x.entity_id),node('span',(x.unit?x.state:status(x.state))+(x.unit?' '+x.unit:''),'chip'));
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
  const rows=(data.queue||[]).filter(matchesFilter);if(!rows.length)empty(p,'Sem itens ativos na fila.');
  for(const x of rows)p.append(metric(x.title||x.source||'Media',(x.status_label||x.status||'')+' · '+(x.timeleft||''),Number(x.progress||0)));
  for(const error of data.errors||[])empty(p,error);
 }
}
async function loadInventory(room,force=false){
 if(!inventoryRoutes[room]||inventoryBusy[room])return;
 if(!force&&room==='media')return; // Media can paginate large libraries; require deliberate refresh.
 inventoryBusy[room]=true;
 try{const data=await api(inventoryRoutes[room]);inventoryData[room]=data;render();if(selected===room)renderInventory();}
 catch(e){inventoryData[room]={error:e.message};if(selected===room)renderInventory();}
 finally{inventoryBusy[room]=false;}
}
$('deviceFilter').oninput=renderInventory;$('refreshInventory').onclick=()=>loadInventory(selected,true);
// As salas Casa e NAS desenham o estado real, mesmo sem estarem abertas.
loadInventory('home');loadInventory('nas');
setInterval(()=>{if(!document.hidden)loadInventory('home');},15000);
setInterval(()=>{if(!document.hidden)loadInventory('nas');},60000);
