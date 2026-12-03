import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { authentication, token, digest } from './auth.mjs';
import { MediaServices, problem, searchCategories, releaseIsAdult } from './services.mjs';
import { inspect, matchesStorage, payload, cleanup } from './files.mjs';
import { queueControls } from './queue.mjs';
import { recovery, articleHash, postingKey } from './recovery.mjs';
import { insights, requestAddress } from './insights.mjs';

const assets = new Map([['/','text/html'],['/app.js','text/javascript'],['/admin.js','text/javascript'],['/release.js','text/javascript'],['/share','text/html'],['/share.js','text/javascript'],['/theme.js','text/javascript'],['/style.css','text/css'],['/geist.woff2','font/woff2'],['/mark.svg','image/svg+xml']]);
const publicDir = fileURLToPath(new URL('./public/',import.meta.url));
function json(res,body,code=200) { res.writeHead(code,{'Content-Type':'application/json'});res.end(JSON.stringify(body)); }
export async function makeApp(config, services = new MediaServices(config), monotonic=()=>performance.now()) {
  const root = await fs.realpath(config.root);
  await fs.mkdir(config.data,{recursive:true});
  const db = new DatabaseSync(path.join(config.data,'parcel.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,owner TEXT,name TEXT,expires INTEGER);
    CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,owner TEXT NOT NULL,title TEXT NOT NULL,source TEXT NOT NULL,size INTEGER,
      created INTEGER NOT NULL,state TEXT NOT NULL,remote TEXT,progress INTEGER DEFAULT 0,note TEXT DEFAULT '',
      signature TEXT,filename TEXT,link TEXT,expires INTEGER);
    CREATE TABLE IF NOT EXISTS shares(job TEXT PRIMARY KEY,hash TEXT UNIQUE NOT NULL,expires INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS retire_share AFTER UPDATE OF state ON jobs
      WHEN OLD.state='ready' AND NEW.state!='ready'
      BEGIN DELETE FROM shares WHERE job=NEW.id; END;
    CREATE INDEX IF NOT EXISTS job_owner ON jobs(owner,created);
    CREATE UNIQUE INDEX IF NOT EXISTS job_link ON jobs(link) WHERE link IS NOT NULL;
    UPDATE jobs SET state='ready',link=NULL WHERE state='sending';
    UPDATE jobs SET state='tracking' WHERE state='submitting';`);
  const stmt = sql=>db.prepare(sql);
  const auth = authentication(config,db);
  const audit=insights(db,config);
  const blocked=row=>audit.blocksAdult() && releaseIsAdult(row);
  const alternates=recovery(db,services,blocked);
  const queue=queueControls(db,services,config.category,blocked);
  const cancellable=['submitting','tracking','packing','recovering','ready','sending','delivered'];
  const payloadJob=job=>job.attemptId?{...job,id:job.attemptId}:job;
  const releaseData=job=>({title:job.title,indexer:job.source,size:job.size,filename:job.filename,details:JSON.parse(job.releaseInfo || '{}')});
  const offers = new Map(), submitting = new Set();
  const activity = new Map(), streams = new Map();
  function decorate(job){
    job.canCancel=cancellable.includes(job.state);
    if(job.releaseInfo){job.details=JSON.parse(job.releaseInfo);delete job.releaseInfo;}
    const live=activity.get(job.id), send=streams.get(job.id);
    if (job.state==='tracking' && live && Date.now()-live.updated<30000) {
      const {phase,percent,done,total,eta}=live;
      job.activity={phase,percent,done,total,eta};
    }
    if (job.state==='sending' && send) {
      const {done,total,started}=send, elapsed=(Date.now()-started)/1000;
      job.activity={phase:'Sending to device',done,total,percent:total ? Math.floor(100*done/total) : null,
        eta:done>0 && elapsed>=1 ? Math.ceil((total-done)*elapsed/done) : null};
    }
  }
  const fields = 'id,title,source,size,created,state,progress,note,filename,deleteAfter,searchQuery,searchCategory,failureKind,autoRetry,attemptNo,releaseInfo';
  const stallTimers=new Map();
  const clearIntent=stmt('UPDATE jobs SET stallSentAt=NULL,stallLimit=NULL WHERE id=?');
  function stalled(job,minutes){
    const note='Removed from SABnzbd and blocklisted after '+minutes+' minutes without download progress.';
    alternates.fail(job,'stalled',note);
    activity.delete(job.id);stallTimers.delete(job.id);
  }
  let working = false, searches = 0;
  async function tick(){await Promise.all([pollJobs(),alternates.tick(),queue.resume().catch(()=>{})]);}
  async function pollJobs() {
    if (working) return;
    working = true;
    try {
      stmt("UPDATE jobs SET state='cleanup',cleanupReason='expiry',link=NULL,note='' WHERE state IN ('ready','delivered') AND deleteAfter<=?").run(Date.now());
      let headRequest;
      const currentHead=()=>headRequest ??= services.stallHead();
      const pendingJobs=stmt("SELECT * FROM jobs WHERE state IN ('tracking','packing','cleanup','canceling') ORDER BY created").all();
      const tracking=new Set(pendingJobs.filter(j=>j.state==='tracking').map(j=>j.id));
      for(const id of stallTimers.keys())if(!tracking.has(id))stallTimers.delete(id);
      for (const job of pendingJobs) {
        if (submitting.has(job.id)) continue;
        try {
          if(job.state==='canceling'){
            if(alternates.isBusy(job.id) || streams.has(job.id))continue;
            const target=payloadJob(job);
            if(!job.signature && services.stop){
              const stop=await services.stop(target);
              if(stop.pending)continue;
              if(stop.completed && !matchesStorage(config.remoteRoot,target.id,stop.storage))throw problem(409,'Check the completed path before removing this transfer.');
              if(!stop.completed && Date.now()<job.retryAt)continue;
            }
            if(!target.signature){
              try{target.signature=(await inspect(root,target)).signature;}
              catch(err){if(err.code!=='ENOENT')throw err;}
            }
            const result=await cleanup(root,target);
            stmt("UPDATE jobs SET state='canceled',note='',removedAt=?,cleanupResult=? WHERE id=? AND state='canceling'").run(Date.now(),result,job.id);
            activity.delete(job.id);
            continue;
          }
          if (job.state === 'cleanup') {
            const result=await cleanup(root,payloadJob(job));
            stmt("UPDATE jobs SET state=?,note='',link=NULL,removedAt=?,cleanupResult=? WHERE id=?").run(job.cleanupReason==='expiry'?'expired':'collected',Date.now(),result,job.id);
            continue;
          }
          const status = await services.status(payloadJob(job));
          if(stmt('SELECT state FROM jobs WHERE id=?').get(job.id)?.state!==job.state)continue;
          if(job.stallSentAt && status.missing){
            if(Date.now()-job.stallSentAt>=30000)stalled(job,job.stallLimit);
            continue;
          }
          if(job.stallSentAt)clearIntent.run(job.id);
          const minutes=audit.stallMinutes();
          const watching=minutes>0 && services.stallHead && job.state==='tracking' &&
            status.remote && ['Downloading','Stalled'].includes(status.activity?.phase);
          const head=watching?await currentHead():null;
          if(head && head.remote===status.remote){
            if(stmt('SELECT state FROM jobs WHERE id=?').get(job.id)?.state!=='tracking')continue;
            const now=monotonic(),previous=stallTimers.get(job.id);
            const continuous=previous && previous.remote===head.remote && previous.remaining===head.remaining && now-previous.seen<=60000;
            const since=continuous?previous.since:now;
            stallTimers.set(job.id,{...head,since,seen:now});
            if(now-since>=minutes*60000){
              const fresh=await services.stallHead();
              if(fresh?.remote===head.remote && fresh.remaining===head.remaining && audit.stallMinutes()===minutes &&
                 stmt("UPDATE jobs SET stallSentAt=?,stallLimit=?,remote=? WHERE id=? AND state='tracking'").run(Date.now(),minutes,head.remote,job.id).changes){
                await services.removeStalled(head.remote);
                if(stmt('SELECT state FROM jobs WHERE id=?').get(job.id)?.state==='tracking')stalled(job,minutes);
                continue;
              }
              stallTimers.delete(job.id);
            }
          }else stallTimers.delete(job.id);
          if(stmt('SELECT state FROM jobs WHERE id=?').get(job.id)?.state!==job.state)continue;
          if (status.activity) {
            const at=Date.now(), current=status.activity, previous=activity.get(job.id);
            const continuous=previous && previous.phase===current.phase && current.percent!=null &&
              previous.percent!=null && current.percent>=previous.percent && at-previous.updated<30000;
            const base=continuous ? previous.base : {at,percent:current.percent};
            let eta=current.eta;
            if (eta===null && continuous && !['Paused','Queued'].includes(current.phase) &&
                current.percent>base.percent && current.percent<100) {
              eta=Math.ceil((100-current.percent)*(at-base.at)/(current.percent-base.percent)/1000);
            }
            activity.set(job.id,{...current,eta,base,updated:at});
          } else activity.delete(job.id);
          if (status.state === 'packing') {
            if (!matchesStorage(config.remoteRoot,job.attemptId || job.id,status.storage)) throw problem(409,'Check the dedicated SABnzbd category folder. Its completed path does not match this transfer.');
            stmt("UPDATE jobs SET state='packing',note='' WHERE id=?").run(job.id);
            const snapshot = await inspect(root,payloadJob(job));
            stmt("UPDATE jobs SET state='ready',progress=100,note='',filename=?,signature=?,remote=?,payloadBytes=?,deleteAfter=? WHERE id=? AND state='packing'")
              .run(snapshot.name,snapshot.signature,status.remote,snapshot.files.reduce((sum,f)=>sum+f.size,0),audit.deadline(),job.id);
          } else if(['missing_articles','bad_nzb'].includes(status.failureKind)){
            alternates.fail(job,status.failureKind,status.note);
          } else {
            stmt('UPDATE jobs SET state=?,remote=COALESCE(?,remote),progress=?,note=?,failureKind=? WHERE id=?')
              .run(status.state,status.remote||null,status.progress||0,status.note||'',status.failureKind || null,job.id);
          }
        } catch (err) {
          stallTimers.delete(job.id);
          activity.delete(job.id);
          const note = err.status ? err.message : 'Check the output mount and its permissions. Parcel will retry.';
          stmt('UPDATE jobs SET note=? WHERE id=? AND state=?').run(note,job.id,job.state);
        }
      }
    } finally {working = false;}
  }
  async function sendFile(req,res,job,shared) {
    stmt("UPDATE jobs SET state='sending',link=NULL WHERE id=?").run(job.id);
    const meter={total:null,done:0,started:Date.now(),abort:()=>res.destroy()};
    streams.set(job.id,meter);
    try {
      const snapshot=await inspect(root,payloadJob(job));
      if (snapshot.signature!==job.signature) throw problem(409,'The release changed after completion. Check its server folder.');
      const {stream,length}=await payload(snapshot);
      if(res.destroyed){stream.destroy();throw problem(409,'Transfer interrupted.');}
      const encoded=encodeURIComponent(snapshot.name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16));
      res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':"attachment; filename*=UTF-8''"+encoded,'Content-Length':length,'Accept-Ranges':'none','X-Accel-Buffering':'no'});
      meter.total=length;
      const counter=new Transform({transform(chunk,encoding,next){meter.done+=chunk.length;next(null,chunk);}});
      await pipeline(stream,counter,res);
      const ip=requestAddress(req,config).ip;
      if(shared){
        stmt("UPDATE jobs SET state='cleanup',cleanupReason='share',note='',saveAt=?,saveIp=? WHERE id=? AND state='sending'").run(Date.now(),ip,job.id);
        void tick();
      }else{
        stmt("UPDATE jobs SET state='delivered',note='',saveAt=?,saveIp=? WHERE id=? AND state='sending'").run(Date.now(),ip,job.id);
      }
    } catch(err) {
      stmt("UPDATE jobs SET state='ready',note='Transfer interrupted. You can download it again.' WHERE id=? AND state='sending'").run(job.id);
      throw err;
    } finally { streams.delete(job.id); }
  }
  const server = http.createServer(async(req,res)=>{
    const url = new URL(config.origin);
    // Assign components from the request without trusting its Host header.
    let incoming;
    try { incoming = new URL(req.url,'http://localhost'); }
    catch { return json(res,{error:'Invalid request URL.'},400); }
    url.pathname=incoming.pathname;url.search=incoming.search;
    const route=url.pathname, method=req.method;
    const link=route.match(/^\/api\/receive\/([\w-]{43})(\/file)?$/);
    const fileLink=Boolean(link?.[2]);
    const landing=fileLink ? '/receive/'+link[1] : null;
    const openingPage=req.headers['sec-fetch-mode']==='navigate' || /text\/html/.test(req.headers.accept || '');
    res.setHeader('Cache-Control','private, no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      // Older open tabs use a form POST. A no-referrer form can carry an opaque Origin.
      const legacyForm=fileLink && req.headers['sec-fetch-site']==='same-origin' &&
        (!req.headers.origin || req.headers.origin==='null');
      if (method === 'POST' && req.headers.origin !== config.origin && !legacyForm) throw problem(403,'Open Parcel in its original tab and try again.');
      if (await auth.route(req,res,url)) return;
      const asset = /^\/receive\/[\w-]{43}$/.test(route) ? '/' : route;
      if (method === 'GET' && assets.has(asset)) {
        if(asset==='/')audit.observe(req,auth.user(req),'view');
        const content = await fs.readFile(path.join(publicDir,asset==='/'?'index.html':asset==='/share'?'share.html':asset.slice(1)));
        res.writeHead(200,{'Content-Type':assets.get(asset)});res.end(content);return;
      }
      const user = auth.user(req);
      const admin=Boolean(config.adminOwner && user?.owner===config.adminOwner);
      if (route === '/api/me' && method === 'GET') return json(res,{name:user?.name || null,admin,preview:!!config.preview,
        categories:user ? searchCategories.map(({key,label})=>({key,label})) : []});
      const sharedFile=route.match(/^\/api\/shared\/([\w-]{43})(\/info)?$/);
      if(sharedFile && ['GET','HEAD'].includes(method)){
        const now=Date.now();
        const job=stmt("SELECT j.* FROM shares s JOIN jobs j ON j.id=s.job WHERE s.hash=? AND s.expires>? AND j.state='ready' AND j.deleteAfter>?")
          .get(digest(sharedFile[1]),now,now);
        if(!job || blocked(job))throw problem(410,'This share link expired or has already been used. Ask the sender for a new link.');
        if(sharedFile[2])return json(res,releaseData(job));
        if(method==='HEAD' || /prefetch|prerender/i.test([req.headers.purpose,req.headers['sec-purpose']].join(' '))){
          res.writeHead(204);res.end();return;
        }
        audit.observe(req,user,'download');
        await sendFile(req,res,job,true);return;
      }
      if (!user) {
        if (fileLink && method==='GET' && (openingPage || !req.headers['sec-fetch-mode'])) {
          res.writeHead(303,{Location:landing});res.end();return;
        }
        throw problem(401,'Sign in with Authentik to continue.');
      }
      if (route === '/api/search' && method === 'GET') {
        const q = (url.searchParams.get('q') || '').trim();
        const requested = url.searchParams.getAll('category');
        const category = searchCategories.find(c=>c.key===(requested[0] ?? 'all'));
        if (!category || requested.length>1) throw problem(400,'Choose one search category.');
        if (!q || q.length>180) throw problem(400,'Enter a search of 1 to 180 characters.');
        if (searches>=6) throw problem(429,'All search slots are busy. Try again in a moment.');
        searches++;
        try {
          audit.observe(req,user,'search');
          const found=await services.search(q,category);
          const list=audit.blocksAdult()?found.filter(row=>!releaseIsAdult(row)):found;
          for (const [key,o] of offers) if (o.until<Date.now()) offers.delete(key);
          return json(res,list.map(({descriptor,...row})=>{
            const id=token();
            while (offers.size>=4000) offers.delete(offers.keys().next().value);
            offers.set(id,{...row,descriptor,query:q,categoryKey:category.key,owner:user.owner,until:Date.now()+600000});
            return {...row,id,library:services.librarySource?.(row) || null,incomplete:alternates.isListed(row)};
          }));
        } finally {searches--;}
      }
      if (route==='/api/jobs' && method==='GET') {
        audit.observe(req,user,'presence');
        const filter=url.searchParams.get('failed')==='hide'?" AND state<>'failed'":'';
        const jobs=stmt('SELECT '+fields+" FROM jobs WHERE owner=?"+filter+" ORDER BY (state IN ('collected','failed','expired','canceled')),created DESC LIMIT 100").all(user.owner);
        const visible=audit.blocksAdult()?jobs.filter(job=>!releaseIsAdult(job)):jobs;
        const positions=new Map((await queue.list(user.owner)).map(row=>[row.id,row]));
        for(const job of visible){decorate(job);if(positions.has(job.id))job.queue=positions.get(job.id);}
        visible.sort((a,b)=>(a.queue?.position ?? Infinity)-(b.queue?.position ?? Infinity));
        return json(res,visible);
      }
      if(route==='/api/jobs/failed' && method==='GET'){
        const before=url.searchParams.get('before');
        const anchor=before?stmt('SELECT rowid AS position FROM jobs WHERE id=? AND owner=?').get(before,user.owner):null;
        if(before && !anchor)throw problem(400,'Refresh the failed transfer list.');
        const rows=stmt('SELECT '+fields+" FROM jobs WHERE owner=? AND state='failed' AND rowid<? ORDER BY rowid DESC")
          .iterate(user.owner,anchor?.position ?? Number.MAX_SAFE_INTEGER);
        const jobs=[];
        let next=null;
        const filterAdult=audit.blocksAdult();
        for(const job of rows){
          if(filterAdult && releaseIsAdult(job))continue;
          if(jobs.length===25){next=jobs.at(-1).id;break;}
          decorate(job);jobs.push(job);
        }
        return json(res,{jobs,next});
      }
      if(route==='/api/admin' && method==='GET'){
        if(!admin)throw problem(403,'Administrator access required.');
        audit.observe(req,user,'presence');
        return json(res,audit.report(url.searchParams,decorate));
      }
      if(route==='/api/admin/content' && method==='POST'){
        if(!admin)throw problem(403,'Administrator access required.');
        const enabled=url.searchParams.get('blockAdult');
        if(!['on','off'].includes(enabled))throw problem(400,'Choose a content setting.');
        audit.setBlockAdult(enabled==='on');return json(res,{blockAdult:enabled==='on'});
      }
      if(route==='/api/admin/stalls' && method==='POST'){
        if(!admin)throw problem(403,'Administrator access required.');
        const value=url.searchParams.get('minutes');
        if(!/^\d{1,4}$/.test(value || '') || Number(value)>1440)throw problem(400,'Choose a whole number from 0 to 1440 minutes.');
        audit.setStallMinutes(Number(value));stallTimers.clear();
        return json(res,{minutes:Number(value)});
      }
      if(route==='/api/admin/retention' && method==='POST'){
        if(!admin)throw problem(403,'Administrator access required.');
        const days=Number(url.searchParams.get('days'));
        if(!Number.isInteger(days) || days<1 || days>30)throw problem(400,'Choose between 1 and 30 whole days.');
        audit.setRetention(days);return json(res,{days});
      }
      const control=route.match(/^\/api\/(admin\/)?jobs\/([0-9a-f-]{36})\/(cancel|move)$/);
      if(control && method==='POST'){
        const [,adminPath,id,operation]=control;
        if(adminPath && !admin)throw problem(403,'Administrator access required.');
        const job=adminPath?stmt('SELECT * FROM jobs WHERE id=?').get(id):stmt('SELECT * FROM jobs WHERE id=? AND owner=?').get(id,user.owner);
        if(!job)throw problem(404,'Transfer unavailable.');
        if(operation==='move'){
          if(adminPath || blocked(job))throw problem(404,'Transfer unavailable.');
          const direction=url.searchParams.get('direction');
          if(!['up','down'].includes(direction))throw problem(400,'Choose a queue direction.');
          if(job.state!=='tracking' || !services.queueSlots)throw problem(409,'Only waiting downloads can be moved.');
          await queue.move(user.owner,id,direction,url.searchParams.get('neighbor'));
          return json(res,{ok:true});
        }
        if(['canceling','canceled'].includes(job.state))return json(res,{ok:true});
        if(!cancellable.includes(job.state))throw problem(409,'This transfer has already finished.');
        const grace=job.remote?5000:120000;
        stmt("UPDATE jobs SET state='canceling',autoRetry=0,link=NULL,cleanupReason='cancel',retryAt=?,note='' WHERE id=?").run(Date.now()+grace,id);
        stmt('INSERT INTO job_events(job,at,step) VALUES(?,?,?)').run(id,Date.now(),adminPath?'Cancellation requested by administrator':'Cancellation requested by owner');
        streams.get(id)?.abort();
        void tick();
        return json(res,{ok:true},202);
      }
      const library=route.match(/^\/api\/library\/([\w-]{43})$/);
      if(library && method==='GET'){
        const offer=offers.get(library[1]);
        if(!offer || offer.owner!==user.owner || offer.until<Date.now() || blocked(offer))throw problem(404,'Search again for this posting.');
        return json(res,{status:await services.libraryStatus(offer)});
      }
      const grab = route.match(/^\/api\/queue\/([\w-]{43})$/);
      if (grab && method==='POST') {
        const offer=offers.get(grab[1]);
        if (!offer || offer.owner!==user.owner || offer.until<Date.now()) throw problem(410,'This result expired. Search again for a fresh copy.');
        if(blocked(offer))throw problem(403,'This release is blocked by the site content setting.');
        alternates.guard(offer);
        const active=stmt("SELECT count(*) n FROM jobs WHERE owner=? AND state NOT IN ('failed','collected','expired','canceled')").get(user.owner);
        if(active.n>=20) throw problem(429,'Collect an existing transfer before adding another.');
        offers.delete(grab[1]);
        const id=randomUUID();
        const ip=audit.observe(req,user,'queue');
        const autoRetry=url.searchParams.get('alternates')!=='off';
        stmt("INSERT INTO jobs(id,owner,title,source,size,created,state,requestIp,searchQuery,searchCategory,autoRetry,originalKey,releaseInfo) VALUES(?,?,?,?,?,?,'submitting',?,?,?,?,?,?)")
          .run(id,user.owner,offer.title,offer.indexer,offer.size,Date.now(),ip,offer.query,offer.categoryKey,Number(autoRetry),postingKey(offer),JSON.stringify({...offer.details,category:offer.category}));
        submitting.add(id);
        let sent=false,fingerprint=null;
        try {
          const remote=await services.submit(offer,id,()=>{
            if(stmt('SELECT state FROM jobs WHERE id=?').get(id).state!=='submitting')throw problem(409,'Transfer canceled.');
            if(blocked(offer))throw problem(403,'This release is blocked by the site content setting.');
            alternates.guard(offer,fingerprint);
            sent=true;
          },bytes=>{
            fingerprint=articleHash(bytes);
            alternates.record(id,offer,fingerprint);
            alternates.guard(offer,fingerprint);
          });
          stmt("UPDATE jobs SET state=CASE WHEN state='submitting' THEN 'tracking' ELSE state END,remote=? WHERE id=?").run(remote,id);
        } catch(err) {
          if(['POSTING_GONE','INVALID_NZB','BLOCKLISTED'].includes(err.code)){
            const job=stmt('SELECT * FROM jobs WHERE id=?').get(id);
            if(job.state==='submitting')alternates.fail(job,'bad_nzb',err.message);
          }else{
            const uncertain=sent && err.code!=='SAB_REJECTED';
            stmt("UPDATE jobs SET state=?,note=? WHERE id=? AND state='submitting'").run(uncertain?'tracking':'failed',uncertain?'Checking whether SABnzbd accepted the job.':err.message,id);
          }
        } finally {submitting.delete(id);}
        void tick();return json(res,{id},202);
      }
      const action=route.match(/^\/api\/jobs\/([0-9a-f-]{36})\/(link|share|confirm|retry|alternates|stop-alternates)$/);
      if (action && method==='POST') {
        const job=stmt('SELECT * FROM jobs WHERE owner=? AND id=?').get(user.owner,action[1]);
        if (!job || (blocked(job) && !['confirm','stop-alternates'].includes(action[2]))) throw problem(404,'Transfer unavailable.');
        if(action[2]==='alternates' && job.state==='failed' && ['missing_articles','bad_nzb','stalled'].includes(job.failureKind)){
          const count=stmt("SELECT COUNT(*) n FROM jobs WHERE owner=? AND state NOT IN ('failed','collected','expired','canceled')").get(user.owner).n;
          if(count>=20)throw problem(429,'Collect an existing transfer before starting another.');
          stmt("UPDATE jobs SET autoRetry=1,state='recovering',retryAt=?,lastFailure=COALESCE(lastFailure,note),note='Searching for an alternate posting.' WHERE id=?").run(Date.now(),job.id);
          void tick();return json(res,{ok:true});
        }
        if(action[2]==='stop-alternates' && job.autoRetry && ['submitting','tracking','recovering'].includes(job.state)){
          stmt("UPDATE jobs SET autoRetry=0,state=CASE WHEN state='recovering' THEN 'failed' ELSE state END,note=CASE WHEN state='recovering' THEN 'Automatic alternate search stopped.' ELSE note END WHERE id=?").run(job.id);
          return json(res,{ok:true});
        }
        if (action[2]==='confirm' && ['delivered','cleanup','collected'].includes(job.state)) {
          stmt("UPDATE jobs SET state='cleanup',note='' WHERE id=? AND state='delivered'").run(job.id);
          void tick();return json(res,{ok:true});
        }
        if (action[2]==='retry' && job.state==='delivered') {
          stmt("UPDATE jobs SET state='ready',link=NULL WHERE id=?").run(job.id);return json(res,{ok:true});
        }
        if (action[2]==='share' && job.state==='ready' && job.deleteAfter>Date.now()) {
          const value=token(),expires=Math.min(Date.now()+15*60000,job.deleteAfter);
          stmt('INSERT INTO shares(job,hash,expires) VALUES(?,?,?) ON CONFLICT(job) DO UPDATE SET hash=excluded.hash,expires=excluded.expires')
            .run(job.id,digest(value),expires);
          stmt("INSERT INTO job_events(job,at,step) VALUES(?,?,'Share link created')").run(job.id,Date.now());
          return json(res,{url:'/share#'+value,expires});
        }
        if (action[2]==='link' && job.state==='ready' && job.deleteAfter>Date.now()) {
          const value=token();
          stmt('UPDATE jobs SET link=?,expires=? WHERE id=?').run(digest(value),Date.now()+15*60000,job.id);
          return json(res,{url:'/receive/'+value,filename:job.filename});
        }
        throw problem(409,'Refresh your transfers to see the current state.');
      }
      if (link && (method==='GET' || (fileLink && ['HEAD','POST'].includes(method)))) {
        const hash=digest(link[1]);
        const job=stmt("SELECT * FROM jobs WHERE link=? AND owner=? AND state='ready' AND expires>? AND deleteAfter>?").get(hash,user.owner,Date.now(),Date.now());
        if (!job || blocked(job)) {
          if(fileLink && method==='GET' && openingPage){
            res.writeHead(303,{Location:landing});res.end();return;
          }
          throw problem(410,'This link has expired or was used. Open your transfers to get the current status.');
        }
        if (!link[2]) return json(res,{id:job.id,...releaseData(job)});
        if(method==='HEAD' || /prefetch|prerender/i.test([req.headers.purpose,req.headers['sec-purpose']].join(' '))){
          res.writeHead(204);res.end();return;
        }
        await sendFile(req,res,job,false);
        return;
      }
      throw problem(404,'Page unavailable.');
    } catch(err) {
      if (res.headersSent || res.destroyed) {res.destroy();return;}
      json(res,{error:err.status?err.message:'The request could not be completed. Check your connection and try again.'},err.status || 500);
    }
  });
  return {server,tick,db};
}

