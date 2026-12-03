import { problem } from './services.mjs';

const changed=()=>problem(409,'The queue changed. Refresh your transfers and try again.');
const movable=slot=>slot && ['Queued','Paused'].includes(slot.status);
const same=(a,b)=>a.length===b.length && a.every((id,i)=>id===b[i]);

export function queueControls(db,services,category,blocked){
  // Only one pending permutation can touch the shared download client at a time.
  db.exec('CREATE TABLE IF NOT EXISTS queue_move(singleton INTEGER PRIMARY KEY CHECK(singleton=1),owner TEXT,firstJob TEXT,lastJob TEXT,slots TEXT)');
  const read=()=>db.prepare('SELECT * FROM queue_move WHERE singleton=1').get();
  const clear=()=>db.prepare('DELETE FROM queue_move WHERE singleton=1').run();
  const jobs=owner=>db.prepare("SELECT * FROM jobs WHERE owner=? AND state='tracking'").all(owner).filter(j=>!blocked(j));
  const matches=(slot,job)=>slot && (slot.cat || slot.category)===category && (job.remote ? slot.nzo_id===job.remote :
    [slot.filename,slot.name,slot.nzb_name].some(name=>name==='parcel-'+(job.attemptId || job.id) || name==='parcel-'+(job.attemptId || job.id)+'.nzb'));
  function owned(slots,owner){
    const records=jobs(owner);
    return slots.flatMap((slot,index)=>{
      const job=movable(slot) && records.find(j=>matches(slot,j));
      return job?[{job,slot,index}]:[];
    });
  }
  let cached=[],loading,expires=0,lock=Promise.resolve();
  function exclusive(fn){
    const task=lock.then(fn);
    lock=task.catch(()=>{});
    return task;
  }
  async function list(owner){
    if(!services.queueSlots || !jobs(owner).length)return [];
    if(!loading && Date.now()>=expires){
      loading=services.queueSlots().then(slots=>{cached=slots;},()=>{cached=[];})
        .finally(()=>{loading=null;expires=Date.now()+3000;});
    }
    if(loading){
      let timer;
      try{await Promise.race([loading,new Promise(done=>{timer=setTimeout(done,800);})]);}
      finally{clearTimeout(timer);}
    }
    const rows=owned(cached,owner);
    return rows.map(({job,slot},i)=>({id:job.id,position:i+1,
      up:i && rows[i-1].slot.priority===slot.priority?rows[i-1].job.id:null,
      down:rows[i+1] && rows[i+1].slot.priority===slot.priority?rows[i+1].job.id:null}));
  }
  async function reconcile(){
    const plan=read();
    if(!plan)return;
    const original=JSON.parse(plan.slots);
    const first=original[0],last=original.at(-1);
    // Refer to anchors by NZO identity. Jobs ahead can finish between requests.
    for(let pass=0;pass<3;pass++){
      const slots=await services.queueSlots();
      const byId=new Map(slots.map(slot=>[slot.nzo_id,slot]));
      const records=jobs(plan.owner);
      const endpoints=[[first,plan.firstJob],[last,plan.lastJob]];
      if(!endpoints.every(([id,jobId])=>records.some(j=>j.id===jobId && matches(byId.get(id),j))) ||
         !movable(byId.get(first)) || !movable(byId.get(last)) || byId.get(first).priority!==byId.get(last).priority){
        clear();throw changed();
      }
      const left=slots.indexOf(byId.get(first)),right=slots.indexOf(byId.get(last));
      const middle=original.slice(1,-1).filter(id=>byId.has(id));
      const desired=[last,...middle,first];
      const span=slots.slice(Math.min(left,right),Math.max(left,right)+1).map(s=>s.nzo_id);
      if(same(span,desired)){clear();return;}
      if(same(span,[first,...middle,last])){
        await services.moveSlot(last,first);
        continue;
      }
      // After insertion, the old first job is immediately after the new first.
      const start=slots.indexOf(byId.get(last));
      const rest=slots.slice(start,start+middle.length+2);
      if(middle.length && same(rest.map(s=>s.nzo_id),[last,first,...middle]) &&
          rest.every(s=>s.priority===byId.get(first).priority)){
        await services.moveSlot(first,middle.at(-1));
        continue;
      }
      clear();throw changed();
    }
    throw changed();
  }
  async function move(owner,id,direction,neighbor){
    return exclusive(async()=>{
      try{
        await reconcile();
        const slots=await services.queueSlots(),rows=owned(slots,owner);
        const i=rows.findIndex(r=>r.job.id===id);
        const next=rows[i+(direction==='up'?-1:1)];
        if(i<0 || !next || next.job.id!==neighbor || next.slot.priority!==rows[i].slot.priority)throw changed();
        const [first,last]=[rows[i],next].sort((a,b)=>a.index-b.index);
        const span=slots.slice(first.index,last.index+1);
        if(span.some(s=>s.priority!==first.slot.priority))throw changed();
        db.prepare('INSERT INTO queue_move VALUES(1,?,?,?,?)').run(owner,first.job.id,last.job.id,JSON.stringify(span.map(s=>s.nzo_id)));
        await reconcile();
      }finally{expires=0;}
    });
  }
  return {list,move,resume:()=>read()?exclusive(async()=>{try{await reconcile();}finally{expires=0;}}):Promise.resolve()};
}

