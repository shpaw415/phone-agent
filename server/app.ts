// Phone Agent — dashboard app (bundled by the control plane from index.html).
// UI strings come from /api/i18n (manifest-resident dictionary, served by the
// page server); the fallback below only covers a dead i18n route.
var T: Record<string, string> = { net: "?", live: "Live", history: "History", missions: "Missions", newMission: "New mission",
  ready: "Ready", setup: "Setup needed", place: "Place the call", placing: "…", hangup: "Hang up",
  you: "Operator", agent: "Agent", caller: "Caller", set: "set", missing: "missing", report: "Report", vmTag: "voicemail",
  tourBtn: "Guided tour" };
function start(d) {
function $(id){return document.getElementById(id)}
var curLang='';
// Dashboard language contract: ?lang= beats the host hint (x-open-bot-language
// header / plugin json setting, resolved by /api/i18n), which beats the browser
// locale. The dictionary is refreshed periodically so a live dashboard
// language switch re-applies without a reload.
function applyLang(d2) {
  var lang = String(new URLSearchParams(location.search).get('lang') || (d2 && d2.language) || (navigator.language || 'en')).slice(0, 2).toLowerCase();
  var L = (d2 && d2.langs) || {};
  T = L[lang] || L.en || T;
  if (lang === curLang) return;
  curLang = lang;
  try { document.documentElement.lang = lang; } catch (e) {}
$('t-sub').textContent=T.callsSub;
$('nav-calls').textContent=T.navCalls;$('nav-missions').textContent=T.navMissions;$('nav-settings').textContent=T.navSettings;
$('t-live').textContent=T.live;$('t-hist').textContent=T.history;
$('h-when').textContent=T.when;$('h-dir').textContent=T.dirLabel;$('h-num').textContent=T.number;$('h-dur').textContent=T.dur;$('h-st').textContent=T.status;
$('c-nocalls').textContent=T.noCalls;$('foot').textContent=T.costsNote;
$('t-new').textContent=T.newMission;$('t-list').textContent=T.missions;
$('l-to').textContent=T.to;$('l-m').textContent=T.missionText;$('m-place').textContent=T.place;$('m-nom').textContent=T.noMissions;
$('t-check').textContent=T.settingsChecks;$('l-vurl').textContent=T.voiceUrl;$('l-surl').textContent=T.statusUrl;
$('t-cur').textContent=T.current;$('t-cli').textContent=T.fromThread;
$('t-tunnel').textContent=T.tunnel;
$('l-adv').textContent=T.adv;$('l-voice').textContent=T.voice;$('l-model').textContent=T.model;
$('l-from').textContent=T.fromLbl;$('l-prov').textContent=T.prov;$('l-inst').textContent=T.inst;
$('l-caps').textContent=T.caps;$('l-tmo').textContent=T.tmo;
$('s-cli').textContent=T.place2+'\nob-plugin-phone-agent-call --to "+18195550123" --mission "…"';
$('tour-replay').textContent=T.tourBtn;
}
applyLang(d);
// Guided tour replay: only wired when the dashboard bridge is present (the
// raw browser has no window.openbot.tours), so it degrades to hidden. The
// label follows the language via applyLang.
var tr=$('tour-replay');
if(window.openbot&&window.openbot.tours){
  tr.style.display='';
  tr.onclick=function(){window.openbot.tours.offer('phone-tour');};
}
setInterval(function(){fetch('api/i18n').then(function(r){return r.json()}).then(applyLang).catch(function(){});},10000);
function banner(id,k,t){var b=$(id);b.className='banner '+k;b.textContent=t;}
function fmt(s){s=Math.max(0,Math.round(s||0));var m=Math.floor(s/60);return m+':'+(s%60<10?'0':'')+(s%60);}
function esc(s){var d=document.createElement('div');d.textContent=String(s==null?'':s);return d.innerHTML;}
var current='calls';
function show(sec){current=sec;
  ['calls','missions','settings'].forEach(function(x){
    $('sec-'+x).style.display=(x===sec)?'block':'none';
    $('nav-'+x).className='navbtn'+((x===sec)?' on':'');});
  try{location.hash=sec;}catch(e){}
  if(sec==='missions')loadMissions();
  if(sec==='settings')loadSettings();}
$('nav-calls').onclick=function(){show('calls');};
$('nav-missions').onclick=function(){show('missions');};
$('nav-settings').onclick=function(){show('settings');};
// Initial view: a frame opened at /missions or /settings (tour steps, pasted
// links) preselects that section; otherwise the hash decides.
var pm=(location.pathname||'').match(/(missions|settings)\/?$/);
var h=pm?pm[1]:(location.hash||'').replace('#','');
show(['calls','missions','settings'].indexOf(h)>=0?h:'calls');
window.addEventListener('hashchange',function(){var h2=(location.hash||'').replace('#','');if(['calls','missions','settings'].indexOf(h2)>=0&&h2!==current)show(h2);});
var activeSid='',beeped={};
function beep(){try{var c=new (window.AudioContext||window.webkitAudioContext)();var o=c.createOscillator(),g=c.createGain();
o.connect(g);g.connect(c.destination);o.frequency.value=880;g.gain.value=0.12;o.start();
setTimeout(function(){o.stop();c.close();},350);}catch(e){}}
function pill(t,c){var p=$('c-livepill');p.textContent=t;p.className='pill'+(c?' '+c:'');}
function loadCalls(){fetch('api/status').then(function(r){return r.json()}).then(function(s){
  if(s.ready){banner('c-banner','ok',T.ready);}else{banner('c-banner','setup',T.setup);}}).catch(function(){banner('c-banner','err',T.net);});
  fetch('api/calls').then(function(r){return r.json()}).then(renderCalls).catch(function(){});}
function renderCalls(j){
  var calls=j.calls||[];
  var act=calls.filter(function(c){return !c.endedAt&&c.status!=='completed'&&c.status!=='failed'&&c.status!=='no-answer'&&c.status!=='busy'&&c.status!=='canceled';});
  var inc=act.filter(function(c){return c.direction==='in';});
  if(inc.length){var c0=inc[0];
    $('c-ring').style.display='block';$('c-ring').textContent=T.incoming+' '+T.from+' '+(c0.from||'')+' — '+T.answeredByAgent;
    if(!beeped[c0.callSid]){beeped[c0.callSid]=1;beep();setTimeout(beep,1200);}}
  else{$('c-ring').style.display='none';}
  if(act.length){pill(act.length+' '+T.live,'live');var a=act[0];
    if(a.callSid!==activeSid){activeSid=a.callSid;renderLive(a,false);}
    fetch('api/calls?full='+encodeURIComponent(activeSid)).then(function(r){return r.json()}).then(function(d){if(d.call)renderLive(d.call,true);}).catch(function(){});}
  else{activeSid='';$('c-livebox').innerHTML='';pill('—','');}
  var tb=$('c-calls');tb.innerHTML='';var done=calls.filter(function(c){return c.endedAt;});
  $('c-nocalls').style.display=done.length?'none':'block';
  done.slice(0,15).forEach(function(c){var tr=document.createElement('tr');
    var cells=[new Date(c.startedAt).toLocaleString(),c.direction==='in'?T.in:T.out,(c.direction==='in'?c.from:c.to)||'',
    c.durationSec?fmt(c.durationSec):'—',c.status+(c.voicemail?' • '+T.vmTag:'')];
    cells.forEach(function(v){var td=document.createElement('td');td.textContent=v;tr.appendChild(td);});tb.appendChild(tr);});
}
function renderLive(c,keep){
  var box=$('c-livebox');var html='';
  html+='<div class=row style=margin-bottom:8px><span class="dir '+(c.direction||'out')+'">'+(c.direction==='in'?T.in:T.out)+'</span>' +
    '<span class=pill '+(c.status==='in-progress'?'live':'ring')+'>'+(c.status||'')+'</span>' +
    '<span>'+((c.direction==='in'?c.from:c.to)||'')+'</span><span style=flex:1></span><button class=danger id=c-hang>'+T.hangup+'</button></div>';
  html+='<label>'+T.transcript+'</label><div id=c-log></div>';
  html+='<div class=row style=margin-top:8px><input type=text id=c-whisper placeholder="'+T.whisperPh+'"><button id=c-wh class=primary>'+T.whisperSend+'</button></div>';
  if(!keep){box.innerHTML=html;$('c-hang').onclick=function(){fetch('api/hangup',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({callSid:c.callSid})}).then(loadCalls);};
    $('c-wh').onclick=sendWhisper;$('c-whisper').onkeydown=function(e){if(e.key==='Enter')sendWhisper();};}
  var log=$('c-log');if(!log)return;log.innerHTML='';var tr=c.transcript||[];
  if(!tr.length){log.innerHTML='<div class=empty>…</div>';return;}
  tr.forEach(function(t){var d=document.createElement('div');d.className='msg '+t.role;
    var w=document.createElement('span');w.className='who';w.textContent=t.role==='agent'?T.agent:(t.role==='caller'?T.caller:T.you);
    d.appendChild(w);var p=document.createElement('span');p.textContent=t.text;d.appendChild(p);log.appendChild(d);});
  log.scrollTop=log.scrollHeight;}
function sendWhisper(){var i=$('c-whisper');var v=i.value.trim();if(!v||!activeSid)return;
  fetch('api/whisper',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({callSid:activeSid,text:v})}).then(function(){i.value='';});}
$('m-place').onclick=function(){
  var to=$('m-to').value.trim(),m=$('m-text').value.trim();if(!to||!m)return;
  var adv={};
  var amp={voice:'m-voice',model:'m-model',from:'m-from',phone_provider:'m-prov',instructions:'m-inst',capabilities:'m-caps',timeout:'m-tmo'};
  for(var k in amp){var v=$(amp[k]).value.trim();if(v)adv[k]=v;}
  $('m-place').disabled=true;$('m-place').textContent=T.placing;$('m-msg').textContent='';
  fetch('api/missions/place',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.assign({to:to,mission:m},adv))})
  .then(function(r){return r.json()}).then(function(j){
    $('m-place').disabled=false;$('m-place').textContent=T.place;
    if(j.ok){$('m-to').value='';$('m-text').value='';$('m-inst').value='';$('m-caps').value='';$('m-msg').textContent=j.callSid||'';loadMissions();}
    else{$('m-msg').textContent=(j.error||'error')+' — '+(j.hint||'');}})
  .catch(function(){$('m-place').disabled=false;$('m-place').textContent=T.place;$('m-msg').textContent=T.net;});};
function loadMissions(){fetch('api/status').then(function(r){return r.json()}).then(function(st){
  if(st.ready){banner('m-banner','ok',T.ready);}else{banner('m-banner','setup',T.setup);}}).catch(function(){});
  fetch('api/missions').then(function(r){return r.json()}).then(function(j){
  var ms=(j.missions||[]).slice().reverse();
  $('m-nom').style.display=ms.length?'none':'block';
  var box=$('m-list');box.innerHTML='';
  ms.forEach(function(m){var d=document.createElement('div');d.style.cssText='border-top:1px solid var(--line);padding:10px 0;';
    var live=!m.endedAt;
    var pv=m.params?[m.params.voice,m.params.model].filter(Boolean).join(' / '):'';
    d.innerHTML='<div class=row><span class=pill '+(live?'ring':'')+'>'+esc(m.status)+'</span><strong>'+esc(m.to)+'</strong>' +
      (pv?'<span class=sub>'+esc(pv)+'</span>':'') +
      '<span class=sub>'+new Date(m.createdAt).toLocaleString()+'</span></div>' +
      '<div class=sub style=margin:4px 0>'+esc(m.mission).slice(0,300)+'</div>' +
      (m.report?'<details><summary>'+T.report+'</summary><div class=sub style=white-space:pre-wrap>'+esc(m.report)+'</div></details>':'');
    box.appendChild(d);});
}).catch(function(){});}
function kw(){var d=document.createElement('div');d.className='row';d.style.cssText='padding:6px 0;border-bottom:1px solid var(--line);justify-content:space-between';return d}
function row(label,ok,val){var d=kw();
  var l=document.createElement('span');l.textContent=label;
  var r=document.createElement('span');r.innerHTML='<span class='+(ok?'ok':'err')+'>'+(ok?T.set:T.missing)+'</span>'+(val?' <span class=sub>'+val+'</span>':'');
  d.appendChild(l);d.appendChild(r);return d;}
function loadSettings(){fetch('api/settings').then(function(r){return r.json()}).then(function(s){
  var pn=s.phoneProvider==='signalwire'?T.signalwireName:T.twilioName;
  $('t-hooks').textContent=T.webhooks.replace('{p}',pn);
  $('t-hookhelp').textContent=T.webhookHelp.replace('{p}',pn);
  var c=$('s-checks');c.innerHTML='';
  c.appendChild(row(T.kxai,s.hasKey));
  if(s.phoneProvider==='signalwire'){
    c.appendChild(row(T.kswSpace,s.signalwire.space));
    c.appendChild(row(T.kswProject,s.signalwire.project));
    c.appendChild(row(T.kswToken,s.signalwire.token));
    c.appendChild(row(T.kswPhone,s.signalwire.phone,s.signalwire.phone?('…'+String(s.signalwire.phone).slice(-4)):''));
  }else{
    c.appendChild(row(T.ksid,s.twilio.sid));
    c.appendChild(row(T.ktok,s.twilio.token));
    c.appendChild(row(T.kphone,s.twilio.phone,s.twilio.phone?('…'+String(s.twilio.phone).slice(-4)):''));
  }
  c.appendChild(row(T.kbase,s.publicBase));
  if(s.ready){banner('s-banner','ok',T.ready);}else{banner('s-banner','setup',T.setup);}
  var hook=s.phoneProvider==='signalwire'?'/signalwire/':'/twilio/';
  if(s.publicBase){$('s-vurl').textContent=s.publicBase+hook+'voice';$('s-surl').textContent=s.publicBase+hook+'status';}
  else{$('s-vurl').textContent='—';$('s-surl').textContent='—';}
  var cu=$('s-cur');cu.innerHTML='';
  [[T.phoneProvider,pn],[T.model,s.defaults?.model||s.model],[T.voice,s.defaults?.voice||s.voice],[T.autoAnswer,s.autoAnswer?'on':'off']].forEach(function(p){
    var d=kw();d.innerHTML='<span>'+p[0]+'</span><span class=sub>'+p[1]+'</span>';cu.appendChild(d);});
  var tu=$('s-tunnel');tu.innerHTML='';
  var tn=s.tunnel||null;
  var modeTxt=tn?(tn.mode==='endpoint'?T.tEndpoint:tn.mode==='tunnel'?T.tAuto:tn.mode==='manual'?T.tManual:T.tOff):T.tEndpoint;
  var rows=[[T.tunnel,modeTxt]];
  if(tn&&tn.url)rows.push(['URL',String(tn.url)]);
  if(tn&&tn.wiring){
    var w=tn.wiring;
    var wtxt=w.ok?T.tWired:(w.error?('⚠ '+w.error):(w.skipped||T.tNone));
    rows.push([T.tWiring,wtxt]);
  }
  rows.forEach(function(p){
    var d=document.createElement('div');d.className='row';d.style.cssText='padding:6px 0;border-bottom:1px solid var(--line);justify-content:space-between;gap:10px';
    d.innerHTML='<span>'+p[0]+'</span><span class=mono style=word-break:break-all>'+esc(p[1])+'</span>';tu.appendChild(d);});
}).catch(function(){banner('s-banner','err',T.net);});}
loadCalls();
setInterval(function(){if(current==='calls')loadCalls();},2500);
setInterval(function(){if(current==='missions')loadMissions();},3000);
}
fetch('api/i18n').then(function(r){return r.json()}).then(start).catch(function(){start(null)});
