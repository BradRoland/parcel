import { renderRelease } from './release.js';
import { adminPanel } from './admin.js';
const $=id=>document.getElementById(id);
const node=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n;};
const icon=name=>{const wrap=node('span',null,'icon');const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');const use=document.createElementNS(svg.namespaceURI,'use');use.setAttribute('href','#i-'+name);svg.setAttribute('aria-hidden','true');svg.append(use);wrap.append(svg);return wrap;};
let user, jobs=[], offered=[], received, searching=false, pollBusy=false, renderedJobs;
const activeSaves=new Set();
const localProgress=new Map();
const linkToken=location.pathname.match(/^\/receive\/([\w-]{43})$/)?.[1];
const onTransfers=()=>location.hash==='#transfers';
function notice(message){$('notice').replaceChildren(document.createTextNode(message));$('notice').hidden=!message;}
async function api(path,method='GET'){
  const res=await fetch(path,{method,cache:'no-store'});
  const data=await res.json();
  if(!res.ok){if(res.status===401){$('welcome').hidden=false;$('login').href='/login?next='+encodeURIComponent(location.pathname);}throw Error(data.error || 'Parcel could not complete this request.');}
  return data;
}
function action(label,fn,cls='secondary') {
  const b=node('button',label,cls);
  b.onclick=async()=>{b.disabled=true;try{await fn();}catch(e){notice(e.message);}finally{b.disabled=false;}};
  return b;
}
function bytes(n){if(!Number.isFinite(n)||n<0)return 'Size unknown';let i=0;while(n>=1024 && i<4){n/=1024;i++;}return new Intl.NumberFormat(undefined,{maximumFractionDigits:1}).format(n)+' '+['B','KiB','MiB','GiB','TiB'][i];}
function empty(title,copy,symbol){const box=node('div',null,'empty');box.append(icon(symbol),node('strong',title),node('p',copy));return box;}
function row(title,meta){
  const el=node('article',null,'row'),info=node('div',null,'info'),actions=node('div',null,'actions');
  info.append(node('strong',title),node('div',meta,'meta'));el.append(icon('file'),info,actions);return {el,info,actions};
}
const resultNames=new Intl.Collator(undefined,{numeric:true,sensitivity:'base'});
function orderedResults(order,results){
  if(order==='original')return results;
  const [field,direction]=order.split('-');
  const sign=direction==='desc' ? -1 : 1;
  const value=result=>field==='grabs' ? result.details?.grabs : result[field];
  return [...results].sort((a,b)=>{
    const left=value(a),right=value(b);
    if(left==null || right==null)return Number(left==null)-Number(right==null);
    const difference=typeof left==='number' ? left-right : resultNames.compare(left,right);
    return sign*difference;
  });
}
function ageLabel(age){
  if(age==null)return 'Age unknown';
  return age<1 ? 'Today' : Math.floor(age)+'d old';
}
$('show-incomplete').addEventListener('change',drawResults);
$('result-order').addEventListener('change',drawResults);
function releaseTitle(info,release,queueButton){
  const title=info.querySelector('strong'),button=node('button',release.title,'release-title');
  button.type='button';button.setAttribute('aria-haspopup','dialog');
  button.onclick=()=>{
    $('release-name').textContent=release.title;
    renderRelease($('release-facts'),release);
    const actions=$('release-action');actions.replaceChildren();
    if(queueButton && !queueButton.disabled){
      const queue=node('button',queueButton.textContent,'primary');
      queue.onclick=()=>{$('release-dialog').close();queueButton.click();};actions.append(queue);
    }
    if(release.library){
      const line=node('p','Checking '+release.library+' library...','meta');
      $('release-facts').append(line);
      api('/api/library/'+release.id).then(data=>{line.textContent=data.status;},()=>{line.textContent=release.library+' library status unavailable.';});
    }
    $('release-dialog').showModal();
  };
  title.replaceChildren(button);
}
function drawResults(){
  const shown=offered.filter(r=>!r.incomplete || $('show-incomplete').checked);
  $('incomplete-filter').hidden=!offered.some(r=>r.incomplete);
  $('result-sort').hidden=shown.length<2;
  $('matches').textContent=shown.length+' '+(shown.length===1?'release':'releases');
  $('list').replaceChildren(...orderedResults($('result-order').value,shown).map(r=>{
    const meta=[r.indexer,r.category,bytes(r.size),ageLabel(r.age)];
    const grabs=r.details?.grabs;
    if(grabs!=null)meta.push(grabs.toLocaleString()+(grabs===1?' grab':' grabs'));
    else if($('result-order').value.startsWith('grabs-'))meta.push('Grabs unknown');
    const {el,info,actions}=row(r.title,meta.join(' · '));
    const b=action(r.queued?'Queued':r.incomplete?'Blocklisted NZB':'Queue download',async()=>{
      const reply=await api('/api/queue/'+r.id+'?alternates='+($('auto-alternates').checked?'on':'off'),'POST');r.queued=reply.id;drawResults();await refresh();
      notice('Added to your transfers.');
    });
    b.disabled=!!r.queued || r.incomplete;releaseTitle(info,r,b);actions.append(b);return el;
  }));
  if(offered.length && !shown.length)$('list').append(empty('No other postings found','Try broader keywords or show blocklisted NZBs.','search'));
  if(!offered.length)$('list').append(empty('No releases found','Try a different keyword or search category.','search'));
}
$('searchform').onsubmit=async e=>{
  e.preventDefault();if(searching)return;searching=true;notice('');
  $('searchbutton').disabled=true;$('searchbutton').textContent='Searching…';$('results').hidden=true;
  $('category').disabled=true;
  const params=new URLSearchParams({q:$('query').value.trim(),category:$('category').value});
  try{offered=await api('/api/search?'+params);$('show-incomplete').checked=false;drawResults();$('results').hidden=false;}
  catch(err){notice(err.message);}finally{searching=false;$('category').disabled=false;$('searchbutton').disabled=false;$('searchbutton').textContent='Search';}
};
$('category').onchange=()=>{
  if($('results').hidden)return;
  if($('query').value.trim())$('searchform').requestSubmit();
  else $('results').hidden=true;
};
const states={canceling:'Canceling',canceled:'Canceled',recovering:'Searching for an alternate',submitting:'Requesting release',tracking:'Checking SABnzbd',packing:'Preparing files',ready:'Ready to save',sending:'Sending to device',delivered:'Confirm your save',cleanup:'Removing server copy',collected:'Collected',expired:'Auto-deleted',failed:'Failed'};
function duration(seconds) {
  if(seconds<60)return Math.max(1,Math.ceil(seconds))+'s';
  const minutes=Math.ceil(seconds/60);
  if(minutes<60)return minutes+'m';
  return Math.floor(minutes/60)+'h '+minutes%60+'m';
}
function showProgress(info,j) {
  const live=localProgress.get(j.id) || j.activity;
  const phase=live?.phase || states[j.state] || j.state;
  info.append(node('span',phase,'status'));
  if(j.note && j.note!==phase && !localProgress.has(j.id))info.append(node('span',j.note,'note'));
  const complete=['ready','delivered','collected'].includes(j.state);
  if(['ready','delivered'].includes(j.state) && j.deleteAfter)info.append(node('div','Auto-deletes '+new Date(j.deleteAfter).toLocaleString(),'transfer-detail'));
  if(j.attemptNo>1)info.append(node('div','Posting attempt '+j.attemptNo,'transfer-detail'));
  if(['expired','failed','recovering','canceling','canceled'].includes(j.state))return;
  const pct=live ? live.percent : complete ? 100 : null;
  const meter=node('progress');meter.max=100;meter.setAttribute('aria-label',j.title+' — '+phase);
  if(pct!=null)meter.value=pct;
  info.append(meter);
  const details=[];
  if(pct!=null)details.push(Math.floor(pct)+'%');
  if(live?.done!=null && live.total!=null)details.push(bytes(live.done)+' of '+bytes(live.total));
  if(live?.eta>0)details.push('About '+duration(live.eta)+' left');
  else if(phase==='Paused')details.push('ETA paused');
  else if(!complete || live)details.push(pct===100?'Finishing…':'Estimating time…');
  info.append(node('div',details.join(' · '),'transfer-detail'));
}
async function confirmSaved(id) {
  // The final bytes can arrive just before the server records stream completion.
  for(let i=0;i<5;i++){
    try{await api('/api/jobs/'+id+'/confirm','POST');return;}catch(err){if(i===4)throw err;await new Promise(r=>setTimeout(r,250));}
  }
}
async function save(job,preissued){
  if(activeSaves.has(job.id))return;
  activeSaves.add(job.id);
  let writable;
  try{
    let handle;
    if(typeof window.showSaveFilePicker==='function'){
      try{handle=await window.showSaveFilePicker({suggestedName:job.filename});}
      catch(err){if(err.name==='AbortError')return;if(err.name!=='SecurityError')throw err;}
    }
    const url=preissued || (await api('/api/jobs/'+job.id+'/link','POST')).url;
    const endpoint='/api'+url+'/file';
    if(handle){
      writable=await handle.createWritable();
      const resp=await fetch(endpoint,{cache:'no-store',mode:'same-origin',redirect:'error'});
      if(!resp.ok){if(resp.status===401)throw Error('Sign in again to save this file.');throw Error((await resp.json()).error);}
      const total=Number(resp.headers.get('Content-Length'));
      let count=0, lastPaint=0;
      const start=performance.now(), writer=writable.getWriter();
      try{
        await resp.body.pipeTo(new WritableStream({async write(chunk){
          await writer.write(chunk);count+=chunk.byteLength;
          const now=performance.now(), elapsed=(now-start)/1000;
          if(now-lastPaint>=500 || count===total){
            localProgress.set(job.id,{phase:'Saving to device',done:count,total,percent:total?Math.floor(100*count/total):100,
              eta:count>0 && elapsed>=1 ? Math.ceil((total-count)*elapsed/count) : null});
            drawJobs();lastPaint=now;
          }
        }}));
      }finally{writer.releaseLock();}
      if(count!==total)throw Error('The transfer was interrupted. Open Transfers to try again.');
      await writable.close();writable=null;
      await confirmSaved(job.id);notice('Saved to your device. Parcel is removing the server copy.');
    }else{
      const download=node('a');download.href=endpoint;download.download=job.filename;
      document.body.append(download);download.click();download.remove();
      notice('After the download finishes, choose “I saved it” to remove the server copy.');
    }
    if(linkToken){$('save').hidden=true;const a=node('a','Open transfers');a.href='/#transfers';$('receive').append(a);}
  }finally{if(writable)await writable.abort().catch(()=>{});activeSaves.delete(job.id);localProgress.delete(job.id);await refresh();drawJobs();}
}
async function copyLink(j){
  const {url}=await api('/api/jobs/'+j.id+'/link','POST');
  const full=new URL(url,location.origin).href;
  try{await navigator.clipboard.writeText(full);notice('One-time link copied. Sign in with your account to use it within 15 minutes.');}
  catch{notice('Copy this one-time link. It expires in 15 minutes. ');const input=node('input');input.id='copyfield';input.readOnly=true;input.value=full;input.setAttribute('aria-label','One-time download link');$('notice').append(input);input.select();}
}
async function share(job){
  const {url,expires}=await api('/api/jobs/'+job.id+'/share','POST');
  const full=new URL(url,location.origin).href;
  const expiry=new Date(expires).toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'});
  const detail='Anyone with this link can download once until '+expiry+'.';
  try{await navigator.clipboard.writeText(full);notice('Share link copied. '+detail);}
  catch{
    notice(detail+' Copy the link below. ');
    const input=node('input');input.id='copyfield';input.readOnly=true;input.value=full;
    input.setAttribute('aria-label','Shareable download link');$('notice').append(input);input.select();
  }
}
function findAlternative(job){
  const words=job.title.replace(/[._]+/g,' ').trim().split(/\s+/);
  const cutoff=words.findIndex((word,i)=>i>0 && /^(?:2160p|1080[pi]|720p|bluray|web-dl|x26[45]|repack|multi\d*)$/i.test(word));
  const seed=words.slice(0,cutoff<0?5:Math.min(cutoff,8)).join(' ');
  location.hash='#search';
  view();
  $('query').value=(job.searchQuery || seed).slice(0,180);
  $('category').value=job.searchCategory || 'all';
  $('searchform').requestSubmit();
  $('query').focus();
}
function cancelButton(job,admin=false){
  return action('Cancel download',async()=>{
    if(!window.confirm('Cancel "'+job.title+'"? Parcel will stop this transfer, expire its links and remove its server copy.'))return;
    await api((admin?'/api/admin/jobs/':'/api/jobs/')+job.id+'/cancel','POST');
    notice('Cancellation requested.');
    await refresh();
  });
}
function transferRow(j){
  const {el,info,actions}=row(j.title,j.source+' · '+bytes(j.size));
  showProgress(info,j);
  releaseTitle(info,j);
  if(j.queue){
    info.append(node('span','Your queue #'+j.queue.position,'meta'));
    for(const dir of ['up','down']){
      const neighbor=j.queue[dir];
      if(!neighbor)continue;
      actions.append(action('Move '+dir,async()=>{
        await api('/api/jobs/'+j.id+'/move?'+new URLSearchParams({direction:dir,neighbor}),'POST');
        await refresh();
      }));
    }
  }
  if(j.canCancel)actions.append(cancelButton(j));
  if(j.autoRetry && ['tracking','submitting','recovering'].includes(j.state))actions.append(action('Stop auto-retry',async()=>{await api('/api/jobs/'+j.id+'/stop-alternates','POST');await refresh();}));
  if(j.state==='failed' && ['missing_articles','bad_nzb','stalled'].includes(j.failureKind))actions.append(action('Try alternate postings',async()=>{await api('/api/jobs/'+j.id+'/alternates','POST');await refresh();},'primary'));
  if(j.state==='failed')actions.append(action('Find another release',()=>findAlternative(j)));
  if(j.state==='ready' && !activeSaves.has(j.id))actions.append(action('Save to device',()=>save(j),'primary'),action('Copy personal link',()=>copyLink(j)),action('Share for 15 minutes',()=>share(j)));
  if(j.state==='delivered' && !activeSaves.has(j.id)){
    actions.append(action('I saved it',async()=>{await confirmSaved(j.id);notice('Removing the server copy.');await refresh();},'primary'),
      action('Download again',async()=>{await api('/api/jobs/'+j.id+'/retry','POST');await refresh();}));
  }
  return el;
}
function drawJobs(){
  const shown=onTransfers()?jobs:jobs.slice(0,3);
  const receiveJob=received && jobs.find(j=>j.id===received.id);
  const version=JSON.stringify([onTransfers(),shown,receiveJob,[...activeSaves],[...localProgress]]);
  if(version===renderedJobs)return;
  renderedJobs=version;
  if(receiveJob){$('receive-progress').replaceChildren();showProgress($('receive-progress'),receiveJob);}
  $('jobs').replaceChildren(...shown.map(transferRow));
  $('jobs').hidden=!shown.length && $('show-failed').checked;
  if(!shown.length)$('jobs').append(empty('No transfers to show','Queue a release from search or show failed transfers.','tray'));
  $('viewall').hidden=onTransfers() || !jobs.length;
}

const failureCursors=[null];
let nextFailures=null,failureRequest=0,renderedFailures='';
async function loadFailures(){
  if(!$('show-failed').checked || $('transfers').hidden)return;
  const sequence=++failureRequest,before=failureCursors.at(-1);
  const data=await api('/api/jobs/failed'+(before?'?before='+encodeURIComponent(before):''));
  if(sequence!==failureRequest || !$('show-failed').checked)return;
  nextFailures=data.next;
  const version=JSON.stringify([before,data]);
  if(renderedFailures!==version){
    renderedFailures=version;
    $('failed-jobs').replaceChildren(...data.jobs.map(transferRow));
    if(!data.jobs.length)$('failed-jobs').append(node('p',before?'No older failed transfers.':'No failed transfers.','placeholder'));
  }
  $('failure-pages').hidden=failureCursors.length===1 && !nextFailures;
  $('failure-page').textContent='Page '+failureCursors.length;
  $('newer-failures').disabled=failureCursors.length===1;
  $('older-failures').disabled=!nextFailures;
}
function updateFailures(){
  nextFailures=null;
  $('newer-failures').disabled=true;$('older-failures').disabled=true;
  loadFailures().catch(err=>notice(err.message));
}
$('show-failed').checked=false;
$('show-failed').onchange=()=>{
  ++failureRequest;
  failureCursors.splice(1);renderedFailures='';
  $('failure-history').hidden=!$('show-failed').checked;
  $('jobs').hidden=!jobs.length && $('show-failed').checked;
  $('failed-jobs').replaceChildren(node('p','Loading failed transfers...','placeholder'));
  $('failure-pages').hidden=true;
  updateFailures();
};
$('older-failures').onclick=()=>{if(nextFailures){failureCursors.push(nextFailures);updateFailures();}};
$('newer-failures').onclick=()=>{if(failureCursors.length>1){failureCursors.pop();updateFailures();}};
const refreshAdmin=adminPanel({$,node,bytes,states,showProgress,api,notice,cancelButton});
const onAdmin=()=>user?.admin && !linkToken && ['#admin','#admin-settings'].includes(location.hash);
async function refresh(){if(!user?.name || pollBusy)return;pollBusy=true;try{if(onAdmin()){await refreshAdmin();}else{jobs=await api('/api/jobs?failed=hide');drawJobs();await loadFailures();}}finally{pollBusy=false;}}
function view(){
  const full=onTransfers(),admin=onAdmin();$('admin').hidden=!admin;$('nav-admin').hidden=!user?.admin;document.body.classList.toggle('page-transfers',full);
  const settings=admin && location.hash==='#admin-settings';
  $('admin-activity').hidden=settings;$('admin-settings').hidden=!settings;
  for(const [id,selected] of [['activity-tab',!settings],['settings-tab',settings]]){
    if(selected)$(id).setAttribute('aria-current','page');else $(id).removeAttribute('aria-current');
  }
  $('search').hidden=!user?.name || full || admin || !!linkToken;
  $('transfers').hidden=!user?.name || admin || !!linkToken;
  $('transfertitle').textContent=full?'Your transfers':'Recent transfers';
  for(const [id,selected] of [['nav-search',!full&&!admin],['nav-transfers',full],['nav-admin',admin]]){const n=$(id);n.href=(linkToken?'/':'')+('#'+id.slice(4));if(selected&&!linkToken)n.setAttribute('aria-current','page');else n.removeAttribute('aria-current');}
  drawJobs();
}
async function init(){
  user=await api('/api/me');
  if(!user.name){$('welcome').hidden=false;$('login').href='/login?next='+encodeURIComponent(location.pathname);return;}
  document.querySelector('nav').hidden=false;$('account').hidden=false;$('username').textContent=user.name;
  $('category').replaceChildren(...user.categories.map(c=>new Option(c.label,c.key)));
  if(user.preview){$('footnote').textContent='Local sample workspace';$('query').placeholder='Try “coast” in the sample catalogue';$('account').querySelector('form').hidden=true;}
  view();await refresh();
  if(linkToken){
    $('receive').hidden=false;$('save').hidden=true;
    try{received=await api('/api/receive/'+linkToken);$('receive-name').textContent=received.filename;const facts=node('div');$('receive-name').after(facts);renderRelease(facts,received);$('save').hidden=false;
      $('save').onclick=async()=>{try{await save(received,'/receive/'+linkToken);}catch(e){notice(e.message);}};
    }catch(err){$('receive-name').textContent=err.message;const a=node('a','Open transfers');a.href='/#transfers';$('receive').append(a);}
  }
  setInterval(()=>{if(!document.hidden)refresh().catch(e=>notice(e.message));},3500);
}
window.addEventListener('hashchange',()=>{view();refresh().catch(e=>notice(e.message));});
document.addEventListener('keydown',e=>{if(e.key==='/'&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!['INPUT','TEXTAREA'].includes(document.activeElement.tagName)&&!$('search').hidden){e.preventDefault();$('query').focus();}});
init().catch(e=>notice(e.message));

