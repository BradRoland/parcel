export function adminPanel({$,node,bytes,states,showProgress,api,notice,cancelButton}){
  const when=value=>value?new Date(value).toLocaleString(): 'Unrecorded';
  let page=0,visitors=0,sequence=0,initialized=false,lastJobs='';
  const open=new Set();
  function transfer(job){
    const item=node('details'); item.open=open.has(job.id);
    item.ontoggle=()=>{if(item.isConnected){if(item.open)open.add(job.id);else open.delete(job.id);}};
    const head=node('summary');
    const identity=node('div');identity.append(node('strong',job.title),node('div',(job.name || 'Unrecorded account')+' · '+job.source,'meta'));
    const phase=node('div',null,'admin-phase');
    if(['submitting','tracking','packing','sending','cleanup'].includes(job.state))showProgress(phase,job);
    else phase.append(node('span',states[job.state] || job.state,'status'));
    head.append(identity,phase);item.append(head);
    const details=node('dl');
    const deletion=job.cleanupResult==='removed'?'Deleted '+when(job.removedAt):
      job.cleanupResult==='absent'?'Already absent when checked '+when(job.removedAt):
      job.state==='collected'?'Cleanup completed before detailed records began':
      job.state==='cleanup'?'Cleanup pending':job.state==='failed'?'No verified deletion':'No deletion recorded';
    for(const [label,value] of [['Queued',when(job.created)],['Requested from',job.requestIp || 'Unrecorded'],['File size',bytes(job.payloadBytes ?? job.size)],
      ['Sent to device',when(job.saveAt)],['Saved from',job.saveIp || 'Unrecorded'],['Server copy',deletion],
      ['Cleanup reason',job.cleanupReason==='cancel'?'Canceled transfer':job.cleanupReason==='share'?'Shared download sent':job.cleanupReason==='expiry'?'Retention deadline':job.state==='collected'?'Save confirmed':null],
      ['Auto-delete deadline',job.deleteAfter?when(job.deleteAfter):null],['Last message',job.note]]){
      if(value)details.append(node('dt',label),node('dd',value));
    }
    item.append(details);
    if(job.canCancel)item.append(cancelButton(job,true));
    if(job.events.length){const history=node('ul',null,'history');for(const e of job.events)history.append(node('li',when(e.at)+' · '+(states[e.step] || e.step)));item.append(history);}
    return item;
  }
  async function refresh(){
    const current=++sequence, state=$('job-filter').value;
    const data=await api('/api/admin?'+new URLSearchParams({state,page,visitors}));
    if(current!==sequence || $('admin').hidden)return;
    if(!initialized){$('stall-minutes').value=data.stallMinutes;$('retention-days').value=data.retentionDays;$('block-adult').checked=data.blockAdult;initialized=true;}
    const s=data.summary;
    function metrics(id,items){
      $(id).replaceChildren(...items.map(([label,value])=>{
        const el=node('div');el.append(node('span',label),node('strong',String(value)));return el;
      }));
    }
    metrics('metrics',[['In progress',s.active],['Awaiting collection',s.waiting],['Failed',s.failed],['Storage freed',bytes(s.removedBytes)]]);
    metrics('more-metrics',[['Collected',s.collected],['Auto-deleted',s.expired],['Canceled',s.canceled],['Accounts online · 5m',s.online],['Accounts · 30d',s.users],['IPs · 30d',s.ips],['Searches · 30d',s.searches]]);
    const version=JSON.stringify(data.jobs);
    if(version!==lastJobs){lastJobs=version;$('admin-jobs').replaceChildren(...(data.jobs.length?data.jobs.map(transfer):[node('p','No matching transfers.','placeholder')]));}
    $('job-page').textContent=data.total?(page*data.pageSize+1)+'–'+Math.min((page+1)*data.pageSize,data.total)+' of '+data.total:'0 transfers';
    $('jobs-prev').disabled=page===0;$('jobs-next').disabled=(page+1)*data.pageSize>=data.total;
    $('visits').replaceChildren(...data.visitors.map(v=>{const tr=node('tr');for(const value of [v.guest?'Guest':v.name || 'Unrecorded',v.ip || 'Unknown',v.via,when(v.seen),v.views,v.searches])tr.append(node('td',value));return tr;}));
    $('vis-page').textContent='Page '+(visitors+1);$('vis-prev').disabled=!visitors;$('vis-next').disabled=!data.moreVisitors;
  }
  const update=()=>refresh().catch(e=>notice(e.message));
  $('job-filter').onchange=()=>{page=0;update();};
  $('jobs-prev').onclick=()=>{page--;update();};$('jobs-next').onclick=()=>{page++;update();};
  $('vis-prev').onclick=()=>{visitors--;update();};$('vis-next').onclick=()=>{visitors++;update();};
  $('content-form').onsubmit=async e=>{
    e.preventDefault();const b=e.target.querySelector('button');b.disabled=true;
    try{
      const {blockAdult}=await api('/api/admin/content?blockAdult='+($('block-adult').checked?'on':'off'),'POST');
      $('content-status').textContent=blockAdult?'Adult-content blocking is on.':'Adult-content blocking is off.';
    }catch(err){notice(err.message);}finally{b.disabled=false;}
  };
  $('stall-form').onsubmit=async e=>{
    e.preventDefault();const button=e.target.querySelector('button');button.disabled=true;
    try{
      const {minutes}=await api('/api/admin/stalls?minutes='+encodeURIComponent($('stall-minutes').value),'POST');
      $('stall-status').textContent=minutes?'Saved. Timeout is '+minutes+' minutes.':'Stall protection is off.';
    }catch(err){notice(err.message);}finally{button.disabled=false;}
  };
  $('retention-form').onsubmit=async e=>{
    e.preventDefault();const button=e.target.querySelector('button');button.disabled=true;
    try{const {days}=await api('/api/admin/retention?days='+encodeURIComponent($('retention-days').value),'POST');
      $('retention-status').textContent='Saved. New transfers will be kept for '+days+(days===1?' day.':' days.');
    }catch(err){notice(err.message);}finally{button.disabled=false;}
  };
  return refresh;
}
