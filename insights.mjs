import { isIP } from 'node:net';

const day=86400000;
const pageSize=25;
const phases={
  active:"j.state IN ('submitting','tracking','packing','sending','cleanup','recovering','canceling')",
  waiting:"j.state IN ('ready','delivered')",
  collected:"j.state='collected'",
  canceled:"j.state='canceled'", failed:"j.state='failed'", expired:"j.state='expired'", 
};
const normalized=ip=>String(ip || '').replace(/^::ffff:(?=\d+\.)/i,'');
export function requestAddress(req,config) {
  const peer=normalized(req.socket.remoteAddress);
  const forwarded=normalized(req.headers['cf-connecting-ip']);
  const verifiedHost=config.tunnelHost && req.headers.host===config.tunnelHost;
  if((verifiedHost || config.proxyIps?.includes(peer)) && isIP(forwarded))return {ip:forwarded,via:'Cloudflare'};
  return {ip:isIP(peer)?peer:'',via:'Connection'};
}

export function insights(db,config) {
  db.exec(`CREATE TABLE IF NOT EXISTS accounts(owner TEXT PRIMARY KEY,name TEXT NOT NULL);
    INSERT OR IGNORE INTO accounts SELECT owner,name FROM sessions ORDER BY expires DESC;
    CREATE TABLE IF NOT EXISTS visits(day INTEGER,owner TEXT,ip TEXT,via TEXT,seen INTEGER,
      views INTEGER DEFAULT 0,searches INTEGER DEFAULT 0,PRIMARY KEY(day,owner,ip,via));
    CREATE INDEX IF NOT EXISTS visits_seen ON visits(seen);
    CREATE TABLE IF NOT EXISTS job_events(id INTEGER PRIMARY KEY,job TEXT,at INTEGER,step TEXT);
    CREATE INDEX IF NOT EXISTS event_job ON job_events(job,id);
    CREATE TRIGGER IF NOT EXISTS job_steps AFTER UPDATE OF state,note ON jobs
      WHEN NEW.state!=OLD.state OR (NEW.state='tracking' AND NEW.note!=OLD.note)
      BEGIN INSERT INTO job_events(job,at,step) VALUES(NEW.id,CAST(unixepoch('subsec')*1000 AS INTEGER),
        CASE WHEN NEW.state='tracking' AND NEW.note!='' THEN NEW.note ELSE NEW.state END); END;`);
  const columns=new Set(db.prepare('PRAGMA table_info(jobs)').all().map(v=>v.name));
  for(const [name,type] of Object.entries({stallSentAt:'INTEGER',stallLimit:'INTEGER',requestIp:'TEXT',saveIp:'TEXT',payloadBytes:'INTEGER',removedAt:'INTEGER',cleanupResult:'TEXT',saveAt:'INTEGER',deleteAfter:'INTEGER',cleanupReason:'TEXT',failureKind:'TEXT',searchQuery:'TEXT',searchCategory:'TEXT',releaseInfo:'TEXT',originalKey:'TEXT',currentKey:'TEXT',lastFailure:'TEXT',attemptId:'TEXT',attemptNo:'INTEGER DEFAULT 1',autoRetry:'INTEGER DEFAULT 0',retryAt:'INTEGER DEFAULT 0'})){
    if(!columns.has(name))db.exec('ALTER TABLE jobs ADD COLUMN '+name+' '+type);
  }
  db.exec("CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1),retentionDays INTEGER NOT NULL); INSERT OR IGNORE INTO settings(id,retentionDays) VALUES(1,1)");
  if(!db.prepare('PRAGMA table_info(settings)').all().some(c=>c.name==='blockAdult'))db.exec('ALTER TABLE settings ADD COLUMN blockAdult INTEGER NOT NULL DEFAULT 1');
  if(!db.prepare('PRAGMA table_info(settings)').all().some(c=>c.name==='stallMinutes'))db.exec('ALTER TABLE settings ADD COLUMN stallMinutes INTEGER NOT NULL DEFAULT 30');
  const stallSetting=db.prepare('SELECT stallMinutes FROM settings WHERE id=1');
  const stallMinutes=()=>stallSetting.get().stallMinutes;
  const adultSetting=db.prepare('SELECT blockAdult FROM settings WHERE id=1');
  const blocksAdult=()=>Boolean(adultSetting.get().blockAdult);
  const retention=()=>db.prepare('SELECT retentionDays FROM settings WHERE id=1').get().retentionDays;
  const deadline=()=>Date.now()+retention()*day;
  db.prepare("UPDATE jobs SET deleteAfter=? WHERE deleteAfter IS NULL AND state IN ('ready','delivered','sending')").run(deadline());
  const account=db.prepare('INSERT INTO accounts VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET name=excluded.name WHERE name!=excluded.name');
  const visit=db.prepare(`INSERT INTO visits(day,owner,ip,via,seen,views,searches) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(day,owner,ip,via) DO UPDATE SET seen=excluded.seen,views=views+excluded.views,searches=searches+excluded.searches`);
  let pruneAt=0;
  function observe(req,user,kind){
    const now=Date.now(), address=requestAddress(req,config);
    if(user)account.run(user.owner,user.name);
    if(now>=pruneAt){
      pruneAt=now+3600000;
      db.prepare('DELETE FROM visits WHERE seen<?').run(now-30*day);
      db.prepare('UPDATE jobs SET requestIp=NULL WHERE requestIp IS NOT NULL AND created<?').run(now-30*day);
      db.prepare('UPDATE jobs SET saveIp=NULL WHERE saveIp IS NOT NULL AND saveAt<?').run(now-30*day);
    }
    visit.run(Math.floor(now/day),user?.owner || '',address.ip,address.via,now,Number(kind==='view'),Number(kind==='search'));
    return address.ip;
  }
  function report(params,decorate){
    const now=Date.now(), cutoff=now-30*day;
    const page=Math.max(0,Math.min(1000000,parseInt(params.get('page'),10)||0));
    const visitorPage=Math.max(0,Math.min(1000000,parseInt(params.get('visitors'),10)||0));
    const filter=phases[params.get('state')];
    const where=typeof filter==='string'?' WHERE '+filter:'';
    const total=db.prepare('SELECT count(*) n FROM jobs j'+where).get().n;
    const jobs=db.prepare(`SELECT j.id,j.title,j.source,j.created,j.state,j.size,j.note,j.progress,j.payloadBytes,j.requestIp,j.saveIp,
      j.deleteAfter,j.cleanupReason,j.saveAt,j.removedAt,j.cleanupResult,a.name FROM jobs j LEFT JOIN accounts a ON a.owner=j.owner`+where+
      ' ORDER BY j.created DESC,j.id LIMIT ? OFFSET ?').all(pageSize,pageSize*page);
    const history=db.prepare('SELECT at,step FROM job_events WHERE job=? ORDER BY id DESC LIMIT 16');
    for(const job of jobs){decorate(job);job.events=history.all(job.id);}
    const summary=db.prepare(`SELECT count(*) total,
      count(*) FILTER(WHERE state IN ('submitting','tracking','packing','sending','cleanup','recovering','canceling')) active,
      count(*) FILTER(WHERE state IN ('ready','delivered')) waiting,
      count(*) FILTER(WHERE state='canceled') canceled,count(*) FILTER(WHERE state='expired') expired,count(*) FILTER(WHERE state='failed') failed,count(*) FILTER(WHERE state='collected') collected,
      coalesce(sum(payloadBytes) FILTER(WHERE cleanupResult='removed'),0) removedBytes FROM jobs`).get();
    const traffic=db.prepare(`SELECT count(DISTINCT nullif(owner,'')) users,count(DISTINCT nullif(ip,'')) ips,
      count(DISTINCT CASE WHEN seen>=? THEN nullif(owner,'') END) online,
      coalesce(sum(searches),0) searches FROM visits WHERE seen>=?`).get(now-300000,cutoff);
    const groups=' FROM visits v LEFT JOIN accounts a ON a.owner=v.owner WHERE v.seen>=? GROUP BY v.owner,v.ip,v.via';
    const visitors=db.prepare('SELECT a.name,v.owner=\'\' guest,v.ip,v.via,max(v.seen) seen,sum(v.views) views,sum(v.searches) searches'+groups+
      ' ORDER BY seen DESC,v.ip,v.owner LIMIT ? OFFSET ?').all(cutoff,pageSize+1,visitorPage*pageSize);
    return {stallMinutes:stallMinutes(),retentionDays:retention(),blockAdult:blocksAdult(),summary:{...summary,...traffic},jobs,total,page,pageSize,visitors:visitors.slice(0,pageSize),moreVisitors:visitors.length>pageSize,visitorPage};
  }
  return {observe,report,deadline,blocksAdult,stallMinutes,setStallMinutes(minutes){db.prepare('UPDATE settings SET stallMinutes=? WHERE id=1').run(minutes);},setBlockAdult(value){db.prepare('UPDATE settings SET blockAdult=? WHERE id=1').run(Number(value));},setRetention(days){db.prepare('UPDATE settings SET retentionDays=? WHERE id=1').run(days);}};
}
