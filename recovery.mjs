import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { problem, searchCategories } from './services.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
export const postingKey=row=>row.postingKey || hash(JSON.stringify([row.indexer || row.source,row.title,row.size]));
const exact=title=>title.normalize('NFKC').toLowerCase().replace(/\b(?:repost|reupload)(?:[ ._-]*\d+)?\b/gi,'').replace(/[^\p{L}\p{N}]+/gu,' ').trim();
const family=cat=>String(cat || '').split('/')[0].toLowerCase();
function videoIdentity(title,category){
  const text=exact(title);
  const episode=text.match(/\bs\d{1,2}e\d{1,3}(?:(?:\s*e|[- ]+s\d{1,2}e)\d{1,3})*\b/);
  const year=text.match(/\b(?:19\d{2}|20\d{2})\b/);
  const resolution=text.match(/\b(?:2160p|1080[pi]|720p|576[pi]|480[pi])\b/);
  const marker=episode || year;
  if(!marker || !marker.index || !resolution || !['movies','tv','shows',''].includes(family(category)))return null;
  // Do not infer a match from a year alone, or collapse episode ranges or distinct editions.
  if(/s\d+e\d+\s*[-+]\s*(?:s?\d|e\d)/i.test(title) || /[^\x00-\x7f]/.test(title))return null;
  const qualifiers=text.slice(marker.index+marker[0].length).trim().split(/\s+/)
    .filter(word=>word && !/^(?:2160p|1080[pi]|720p|576[pi]|480[pi]|bluray|bdrip|brrip|web|dl|webdl|webrip|hdtv|x26[45]|h26[45]|avc|hevc|aac|dts|ddp?|ddp5|atmos|truehd|10bit|8bit|amzn|nf|proper|repack|repost|remux|5|1|2|0|7)$/.test(word));
  return JSON.stringify([text.slice(0,marker.index).trim(),marker[0],resolution[0],qualifiers.join(' ')]);
}
function consoleIdentity(row){
  const platform=/\b(?:ps[345p]|ps vita|xbox (?:one|360|series [xs])|nintendo switch|switch)\b/;
  const plain=exact(row.title),tag=plain.match(platform);
  if(!tag)return null;
  const suffix=row.title.match(/-([a-z][a-z0-9]{1,20})$/i)?.[1];
  const reserved=/^(?:dlc|update|patch|full|demo|beta|remaster(?:ed)?|deluxe|complete|gold|goty|ultimate|special|edition|retail|repack|eur(?:ope)?|usa?|jpn?|asia|multi\d*|eng(?:lish)?|german|french|spanish|italian|v\d.*|[a-z]{4}\d+)$/i;
  const withoutGroup=suffix && !reserved.test(suffix) && row.title.lastIndexOf('-')>tag.index?
    row.title.slice(0,row.title.lastIndexOf('-')):row.title;
  return exact(withoutGroup).replace(/\bnintendo switch\b/g,'switch');
}
export function compatible(original,next){
  const a=family(original.category),b=family(next.category);
  if(a && b && a!==b)return false;
  if(exact(original.title) && exact(original.title)===exact(next.title))return true;
  const game=consoleIdentity(original);
  if(game && game===consoleIdentity(next))return true;
  // Scene group names follow a final dash. Preserve the rest of the title, including edition and language.
  const identity=row=>videoIdentity(row.title.replace(/-([a-z][a-z0-9]{1,20})$/i,(whole,group)=>/^(?:DL|RIP|HDR|SDR|REMUX|DUBBED|SUBBED|MULTI|ENGLISH|GERMAN|FRENCH|SPANISH|ITALIAN|EXTENDED|UNCUT|UNRATED|DIRECTORS|THEATRICAL|REMASTERED|COMMENTARY)$/i.test(group)?whole:''),row.category);
  const left=identity(original);
  return left!==null && left===identity(next);
}
export function articleHash(bytes){
  let xml=bytes;
  if(bytes[0]===31 && bytes[1]===139){try{xml=gunzipSync(bytes,{maxOutputLength:32*1024*1024});}catch{return hash(bytes);}}
  const ids=Array.from(xml.toString('utf8').matchAll(/<segment\b[^>]*>\s*([^<\s]+)\s*<\/segment>/gi),m=>m[1]);
  return ids.length?hash(ids.sort().join('\n')):hash(bytes);
}
export function recovery(db,services,blocked){
  db.exec('CREATE TABLE IF NOT EXISTS attempts(job TEXT,posting TEXT,title TEXT,source TEXT,size INTEGER,category TEXT,fingerprint TEXT,failedAt INTEGER,PRIMARY KEY(job,posting))');
  // Keys refer to the indexer posting and the NZB's article set, never the transfer owner.
  db.exec(`CREATE TABLE IF NOT EXISTS failed_nzbs(kind TEXT,identity TEXT,PRIMARY KEY(kind,identity));
    INSERT OR IGNORE INTO failed_nzbs SELECT 'posting',posting FROM attempts WHERE failedAt IS NOT NULL;
    INSERT OR IGNORE INTO failed_nzbs SELECT 'articles',fingerprint FROM attempts WHERE failedAt IS NOT NULL AND fingerprint IS NOT NULL;`);
  const q=sql=>db.prepare(sql);
  const insert=q('INSERT OR IGNORE INTO failed_nzbs(kind,identity) VALUES(?,?)');
  const listed=q('SELECT 1 FROM failed_nzbs WHERE kind=? AND identity=?');
  const isListed=row=>!!listed.get('posting',postingKey(row));
  function guard(row,fingerprint){
    if(fingerprint && listed.get('articles',fingerprint))insert.run('posting',postingKey(row));
    if(isListed(row))throw Object.assign(problem(409,'This NZB is blocklisted after a failed download. Choose another posting.'),{code:'BLOCKLISTED'});
  }
  function mark(job,key,fingerprint){
    insert.run('posting',key);
    if(fingerprint)insert.run('articles',fingerprint);
    q('UPDATE attempts SET failedAt=COALESCE(failedAt,?) WHERE job=? AND posting=?').run(Date.now(),job,key);
  }
  function fail(job,kind,note){
    const key=job.currentKey || job.originalKey || postingKey(job);
    const attempt=q('SELECT fingerprint FROM attempts WHERE job=? AND posting=?').get(job.id,key);
    db.exec('BEGIN IMMEDIATE');
    try{
      mark(job.id,key,attempt?.fingerprint);
      q("UPDATE jobs SET state=CASE WHEN autoRetry=1 THEN 'recovering' ELSE 'failed' END,stallSentAt=NULL,stallLimit=NULL,failureKind=?,note=?,lastFailure=?,retryAt=? WHERE id=? AND state IN ('submitting','tracking','packing')").run(kind,note,note,Date.now(),job.id);
      q('INSERT INTO job_events(job,at,step) VALUES(?,?,?)').run(job.id,Date.now(),job.source+' - '+note);
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  // Older versions also recorded some failures before attempt fingerprints existed.
  for(const job of q("SELECT * FROM jobs WHERE state IN ('failed','recovering') AND (failureKind='missing_articles' OR note IN ('SABnzbd could not unpack the password-protected release.','The indexer no longer has this posting.'))").all()){
    const key=job.currentKey || job.originalKey || postingKey(job);
    const attempt=q('SELECT fingerprint,failedAt FROM attempts WHERE job=? AND posting=?').get(job.id,key);
    // A recovering job may still carry the diagnosis from its previous posting.
    if(!job.currentKey || attempt?.failedAt || job.note==='SABnzbd could not unpack the password-protected release.')mark(job.id,key,attempt?.fingerprint);
  }
  const remember=q('INSERT OR IGNORE INTO attempts(job,posting,title,source,size,category,fingerprint) VALUES(?,?,?,?,?,?,?)');
  const events=q('INSERT INTO job_events(job,at,step) VALUES(?,?,?)');
  function record(job,row,fingerprint=null){
    remember.run(job,postingKey(row),row.title,row.indexer || row.source,row.size ?? null,row.category || '',fingerprint);
  }
  function active(id){return !!q("SELECT 1 FROM jobs WHERE id=? AND state='recovering' AND autoRetry=1").get(id);}
  const postpone=(id,message)=>q("UPDATE jobs SET note=?,retryAt=? WHERE id=? AND state='recovering'").run(message,Date.now()+60000,id);
  async function advance(job){
    if(blocked(job)){
      q("UPDATE jobs SET state='failed',autoRetry=0,note='Blocked by the site content setting.' WHERE id=?").run(job.id);
      return;
    }
    if(!q('SELECT 1 FROM attempts WHERE job=? LIMIT 1').get(job.id))record(job.id,{...job,category:JSON.parse(job.releaseInfo || '{}').category,postingKey:job.originalKey || undefined});
    const tried=q('SELECT * FROM attempts WHERE job=? ORDER BY rowid').all(job.id);
    const original=tried[0];
    const category=searchCategories.find(x=>x.key===job.searchCategory) || searchCategories[0];
    const compact=original.title.replace(/[._]/g,' ').split(/\s+/).slice(0,6).join(' ');
    let results;
    try{results=await services.search(job.searchQuery || compact.slice(0,180),category);}
    catch{postpone(job.id,'Indexer search unavailable. Trying again in a minute.');return;}
    if(!active(job.id))return;
    const used=new Set(tried.map(x=>x.posting));
    const candidates=results.filter(r=>!blocked(r) && !isListed(r) && compatible(original,r) && !used.has(postingKey(r)) &&
      !(r.title===original.title && r.indexer===original.source && r.size===original.size && !job.originalKey));
    const attemptedHashes=new Set(tried.map(x=>x.fingerprint).filter(Boolean));
    let unavailable=false;
    for(const row of candidates){
      if(!active(job.id))return;
      const id=randomUUID();
      let sent=false,duplicate=false,fingerprint=null;
      try{
        const remote=await services.submit(row,id,()=>{
          if(!active(job.id) || blocked(row) || blocked(job))throw Error('Stopped');
          guard(row,fingerprint);
          db.exec('BEGIN IMMEDIATE');
          try{
            record(job.id,row,fingerprint);
            q("UPDATE jobs SET state='submitting',failureKind=NULL,attemptId=?,currentKey=?,remote=NULL,progress=0,note='',title=?,source=?,size=?,releaseInfo=?,attemptNo=attemptNo+1 WHERE id=?")
              .run(id,postingKey(row),row.title,row.indexer,row.size,JSON.stringify({...row.details,category:row.category}),job.id);
            events.run(job.id,Date.now(),'Trying alternative from '+row.indexer);
            db.exec('COMMIT');
          }catch(err){db.exec('ROLLBACK');throw err;}
          sent=true;
        },bytes=>{
          fingerprint=articleHash(bytes);
          guard(row,fingerprint);
          if(attemptedHashes.has(fingerprint)){
            if(active(job.id))record(job.id,row,fingerprint);
            duplicate=true;throw Error('Duplicate articles');
          }
        });
        q("UPDATE jobs SET state=CASE WHEN state='submitting' THEN 'tracking' ELSE state END,remote=? WHERE id=?").run(remote,job.id);
        return;
      }catch(err){
        if(err.code==='BLOCKLISTED')continue;
        if(['POSTING_GONE','INVALID_NZB'].includes(err.code)){
          if(sent){
            const current=q('SELECT * FROM jobs WHERE id=?').get(job.id);
            fail(current,'bad_nzb',err.message);
            return;
          }
          record(job.id,row,fingerprint);
          mark(job.id,postingKey(row),fingerprint);
          continue;
        }
        if(sent && err.code==='SAB_REJECTED'){
          q("UPDATE jobs SET state='failed',failureKind=NULL,note=? WHERE id=? AND state='submitting'").run(err.message,job.id);
          return;
        }
        if(sent){q("UPDATE jobs SET state='tracking',note='Checking whether SABnzbd accepted the alternate.' WHERE id=? AND state='submitting'").run(job.id);return;}
        if(!active(job.id))return;
        if(duplicate)continue;
        unavailable=true;
      }
    }
    if(unavailable){postpone(job.id,'An indexer or downloader is unavailable. Trying again in a minute.');return;}
    q("UPDATE jobs SET state='failed',note=trim(coalesce(lastFailure,'') || ' No untried matching postings were found. You can search manually or check again later.') WHERE id=? AND state='recovering'").run(job.id);
  }
  let busy=null;
  async function tick(){
    if(busy)return;
    const job=q("SELECT * FROM jobs WHERE state='recovering' AND autoRetry=1 AND retryAt<=? ORDER BY retryAt,created LIMIT 1").get(Date.now());
    if(!job)return;
    busy=job.id;
    try{await advance(job);}catch{postpone(job.id,'Alternate search interrupted. Trying again in a minute.');}finally{busy=null;}
  }
  return {record,tick,isListed,guard,fail,isBusy:id=>busy===id};
}

