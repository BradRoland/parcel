import { createHash } from 'node:crypto';

export function problem(status, message) {
  return Object.assign(new Error(message), {status});
}

// Newznab parent categories cover their thousand-wide band of subcategories.
export const searchCategories = [
  {key:'all',label:'All categories',ids:[]},
  {key:'movies',label:'Movies',ids:[2000]},
  {key:'shows',label:'TV shows',ids:[5000]},
  {key:'pc-games',label:'PC games',ids:[4050]},
  {key:'consoles',label:'Console games',ids:[1000]},
  {key:'playstation',label:'PlayStation',ids:[1020,1080,1120,1180]},
  {key:'xbox',label:'Xbox',ids:[1040,1050,1070,1140]},
  {key:'nintendo',label:'Nintendo',ids:[1010,1030,1060,1110,1130]},
  {key:'music',label:'Music',ids:[3010,3020,3040,3060]},
  {key:'audiobooks',label:'Audiobooks',ids:[3030]},
  {key:'books',label:'Books',ids:[7000]},
  {key:'comics',label:'Comics',ids:[7030]},
  {key:'software',label:'Software',ids:[4010,4020,4030,4040,4060,4070]},
  {key:'other',label:'Other',ids:[8000]}
];
export function categoryMatches(ids,id) {
  return ids.some(n=>n===id || (n%1000===0 && id>=n && id<n+1000));
}

function numeric(value) {
  if (value == null || String(value).trim()==='') return null;
  const n=Number(value);
  return Number.isFinite(n) && n>=0 ? n : null;
}
export function releaseIsAdult(row){
  const details=row.details || (row.releaseInfo?JSON.parse(row.releaseInfo):{});
  if(details.categoryIds?.some(id=>Number(id)>=6000 && Number(id)<7000))return true;
  const normalize=value=>String(value || '').normalize('NFKC').toLowerCase().replace(/[._/\\-]+/g,' ');
  const labels=[details.category,row.category,...(details.categories || []),...(details.flags || [])].map(normalize).join(' ');
  if(/\b(?:xxx|adult|porn(?:ography)?|hentai|erotica|nsfw)\b/.test(labels))return true;
  const text=[row.title,row.filename,details.group,details.description,labels].map(normalize).join(' ');
  return /\b(?:xxx|porn(?:o|ography|ographic|hub)?|hentai|nsfw|erotica|brazzers|bangbros|onlyfans|xvideos|adult\s+(?:film|movie|video|content)s?)\b/.test(text);
}
export function listingUrl(value){
  try{
    const u=new URL(value);
    if(u.protocol!=='https:' || u.username || u.password || /(?:\/download(?:\/|$)|\/getnzb(?:\/|$)|\.nzb$)/i.test(u.pathname))return null;
    if([...u.searchParams.keys()].some(k=>!['id','guid','t','page','imdbid'].includes(k.toLowerCase())) || /^(?:get|download)$/i.test(u.searchParams.get('t')||''))return null;
    u.hash='';return u.href;
  }catch{return null;}
}
export function sabFailure(slot) {
  // Keep raw stage logs private. They can include URLs, filenames and archive passwords.
  const download=slot.stage_log?.find(stage=>stage.name==='Download');
  const missing=(download?.actions || []).join(' ').match(/([\d,]+)\s+articles?\s+(?:were|was)\s+missing/i);
  const reason=String(slot.fail_message || '');
  if(missing && /cannot be completed|missing articles|not enough (?:repair )?blocks/i.test(reason)){
    return {failureKind:'missing_articles',note:'The Usenet provider was missing '+missing[1]+' articles.'};
  }
  if(/cannot be completed|not on your server|not enough (?:repair )?blocks/i.test(reason))return {failureKind:'missing_articles',note:'The configured Usenet servers could not supply enough blocks to repair this posting.'};
  if(/password|encrypted/i.test(reason))return {failureKind:'bad_nzb',note:'SABnzbd could not unpack the password-protected release.'};
  if(/no space|not enough (?:disk )?space|disk full/i.test(reason))return {note:'SABnzbd ran out of disk space.'};
  if(/permission denied|read.only file system|disk error|out of memory|cannot create|cannot write|connection (?:failed|refused)|post.processing script|unrar.*(?:missing|not found)/i.test(reason))return {note:'SABnzbd reported a server or post-processing error. Check its history before retrying.'};
  if(slot.status==='Failed')return {failureKind:'bad_nzb',note:'SABnzbd failed this posting. Parcel has blocklisted it.'};
  return {note:slot.status==='Aborted'?'SABnzbd aborted this release.':'SABnzbd could not finish this release. Check its history for details.'};
}
export function sabActivity(slot,processing,paused) {
  const held=paused || slot.status==='Paused';
  const phase=held ? 'Paused' : String(slot.status || (processing?'Processing':'Queued'));
  const action=String(slot.action_line || '');
  const reported=numeric(processing ? action.match(/(\d+(?:\.\d+)?)\s*%/)?.[1] : slot.percentage);
  const mb=numeric(slot.mb), left=numeric(slot.mbleft);
  const total=!processing && mb>0 ? Math.round(mb*1048576) : null;
  const done=total!==null && left!==null ? Math.max(0,total-Math.round(left*1048576)) : null;
  const percent=reported!==null ? Math.min(100,reported) : done!==null ? Math.floor(100*done/total) : null;
  const time=String(slot.timeleft || '').match(/^(\d+):([0-5]\d):([0-5]\d)$/);
  const seconds=time ? Number(time[1])*3600+Number(time[2])*60+Number(time[3]) : 0;
  return {phase,percent,done,total,eta:!held && seconds>0 ? seconds : null};
}

async function limited(response, limit) {
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > limit) throw problem(502, 'The service response was too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export class MediaServices {
  constructor(config) { this.config = config; }

  async call(name, url, init = {}) {
    try {
      const response = await fetch(url, {signal: AbortSignal.timeout(90000), redirect:'error', ...init});
      if (!response.ok) throw new Error();
      const data = await limited(response, 32 * 1024 * 1024);
      return JSON.parse(data.toString('utf8'));
    } catch {
      throw problem(502, name + ' could not complete the request. Check the service connection and try again.');
    }
  }

  async search(query, category = searchCategories[0]) {
    const base = this.config.prowlarr;
    const url = new URL(base + '/api/v1/search');
    url.search = new URLSearchParams({query, type:'search', indexerIds:'-1', limit:'100'});
    for (const id of category.ids) url.searchParams.append('categories',String(id));
    const rows = await this.call('Prowlarr', url, {headers:{'X-Api-Key':this.config.prowlarrKey}});
    if (!Array.isArray(rows)) throw problem(502, 'Prowlarr returned an unreadable result list.');
    const now=Date.now();
    return rows.filter(row => row.protocol === 'usenet' && row.title && row.downloadUrl).flatMap(row => {
      const tags = Array.isArray(row.categories) ? row.categories : [];
      const matched = tags.find(tag=>categoryMatches(category.ids,tag.id));
      if (category.ids.length && !matched) return [];
      let descriptor;
      try { descriptor = new URL(row.downloadUrl, base); } catch { return []; }
      const path = new URL(base).pathname.replace(/\/$/, '');
      if (descriptor.origin !== new URL(base).origin || !Number.isSafeInteger(row.indexerId) ||
          ![path+'/'+row.indexerId+'/download',path+'/api/v1/indexer/'+row.indexerId+'/download'].includes(descriptor.pathname)) return [];
      const published=Date.parse(row.publishDate);
      const age=Number.isFinite(published) ? Math.max(0,(now-published)/86400000) : numeric(row.age);
      return [{title:String(row.title).slice(0,350), indexer:String(row.indexer || 'Indexer').slice(0,100),
        size:numeric(row.size), category:matched?.name || tags[0]?.name || 'Other', age,
        postingKey:row.guid?createHash('sha256').update(row.indexerId+'|'+row.guid).digest('hex'):undefined,
        details:{published:Number.isFinite(published)?published:null,files:numeric(row.files),grabs:numeric(row.grabs),
          group:typeof row.subGroup==='string'?row.subGroup.slice(0,180):null,
          categoryIds:tags.map(t=>Number(t.id)).filter(Number.isFinite),categories:tags.map(t=>String(t.name||'')).filter(Boolean),flags:Array.isArray(row.indexerFlags)?row.indexerFlags.map(f=>String(f.name || f)).slice(0,20):[],
          imdb:row.imdbId || null,tmdb:row.tmdbId || null,tvdb:row.tvdbId || null,tvmaze:row.tvMazeId || null,
          description:typeof row.description==='string'?row.description.replace(/<[^>]*>/g,' ').slice(0,4000):null,
          listing:listingUrl(row.infoUrl) || listingUrl(row.commentUrl),protocol:'Usenet'},
        descriptor:{url:descriptor.href,indexerId:row.indexerId}}];
    }).slice(0,100);
  }

  librarySource(row){
    if(this.config.sonarr && Number(row.details?.tvdb)>0 && /^TV|^Shows/i.test(row.category || ''))return 'Sonarr';
    if(this.config.radarr && Number(row.details?.tmdb)>0 && /^Movies/i.test(row.category || ''))return 'Radarr';
    return null;
  }

  async libraryStatus(row){
    const source=this.librarySource(row);
    if(!source)return null;
    const movie=source==='Radarr',service=source.toLowerCase();
    const field=movie?'tmdbId':'tvdbId',id=Number(movie?row.details.tmdb:row.details.tvdb);
    const url=new URL(this.config[service]+'/api/v3/'+(movie?'movie':'series'));
    url.searchParams.set(field,String(id));
    const records=await this.call(source,url,{headers:{'X-Api-Key':this.config[service+'Key']},signal:AbortSignal.timeout(5000)});
    if(!Array.isArray(records))throw problem(502,source+' returned an unreadable library response.');
    const record=records.find(r=>Number(r[field])===id);
    if(!record)return 'Absent from '+source+' library';
    if(movie && record.hasFile)return 'Movie available in Radarr';
    return (movie?'Movie':'Series')+' in '+source+' library';
  }

  async nzb(descriptor) {
    const origin = new URL(this.config.prowlarr).origin;
    const headers = {'X-Api-Key':this.config.prowlarrKey};
    let url = new URL(descriptor.url), allowed;
    if (url.origin !== origin) throw problem(502,'The release did not come through Prowlarr.');
    try {
      const signal = AbortSignal.timeout(90000);
      for (let hop = 0; hop < 5; hop++) {
        const response = await fetch(url,{signal,redirect:'manual',headers:url.origin === origin ? headers : {}});
        if (response.ok) return await limited(response,32*1024*1024);
        if([404,410].includes(response.status)){await response.body?.cancel();throw Object.assign(problem(410,'The indexer no longer has this posting.'),{code:'POSTING_GONE'});}
        await response.body?.cancel();
        const location = response.headers.get('location');
        if (![301,302,303,307,308].includes(response.status) || !location) break;
        const next = new URL(location,url);
        if (next.username || next.password) break;
        if (next.origin !== origin) {
          if (next.protocol !== 'https:') break;
          if (!allowed) {
            const indexer = await this.call('Prowlarr',this.config.prowlarr+'/api/v1/indexer/'+descriptor.indexerId,{headers});
            const bases = [...(indexer.indexerUrls || []),...(indexer.legacyUrls || []),
              ...(indexer.fields || []).filter(f=>['baseUrl','apiUrl'].includes(f.name)).map(f=>f.value)];
            allowed = new Set(bases.flatMap(v=>{try{return [new URL(v).origin];}catch{return [];}}));
          }
          if (!allowed.has(next.origin)) throw problem(502,'The indexer redirected to an unconfigured address. Disable Redirect for this indexer in Prowlarr and try again.');
        }
        url = next;
      }
    } catch(err) { if (err.status) throw err; }
    throw problem(502,'The indexer could not supply this NZB. Try another release.');
  }

  async sab(mode, params = {}, form) {
    const url = new URL(this.config.sab + '/api');
    const fields = {mode, output:'json', apikey:this.config.sabKey, ...params};
    const body = form || new URLSearchParams();
    for (const [key,value] of Object.entries(fields)) body.set(key,value);
    const data = await this.call('SABnzbd', url, {method:'POST', body});
    if(mode==='addfile' && (data.error || data.status===false)){
      if(/invalid nzb|empty nzb|unusable nzb|no (?:usable )?(?:articles|segments)|nzb.{0,24}(?:invalid|corrupt|empty)/i.test(String(data.error || '')))
        throw Object.assign(problem(422,'SABnzbd rejected an invalid NZB.'),{code:'INVALID_NZB'});
      throw Object.assign(problem(502,'SABnzbd declined the NZB. Check its queue and warnings.'),{code:'SAB_REJECTED'});
    }
    if (data.error || data.status === false) throw problem(502, 'SABnzbd declined the request. Check its API key, category and queue.');
    return data;
  }

  async submit(offer, id, sending, inspectBytes) {
    const cats = await this.sab('get_cats');
    if (!cats.categories?.includes(this.config.category)) throw problem(503,'Create the dedicated Parcel category in SABnzbd first.');
    const bytes = await this.nzb(offer.descriptor);
    inspectBytes?.(bytes);
    const form = new FormData();
    form.set('name', new Blob([bytes]), 'parcel-'+id+'.nzb');
    sending();
    let reply;
    try{reply=await this.sab('addfile',{nzbname:'parcel-'+id,cat:this.config.category,script:'None'},form);}
    catch(err){
      if(err.code==='SAB_REJECTED' && (!bytes.length || (/<nzb\b/i.test(bytes.toString('utf8',0,4096)) && !/<segment\b/i.test(bytes.toString('utf8')))))
        throw Object.assign(problem(422,'The rejected NZB contains no articles.'),{code:'INVALID_NZB'});
      throw err;
    }
    if (reply.nzo_ids?.length !== 1 || typeof reply.nzo_ids[0] !== 'string') throw problem(502,'Waiting for SABnzbd to confirm this transfer.');
    return reply.nzo_ids[0];
  }

  async queueSlots() {
    const reply=await this.sab('queue',{limit:'0'});
    if(!Array.isArray(reply.queue?.slots))throw problem(502,'SABnzbd did not return its queue.');
    return reply.queue.slots;
  }

  async stallHead(){
    // SAB can label multiple waiting slots Downloading, especially in filtered queries.
    const {queue}=await this.sab('queue',{start:'0',limit:'1'});
    const slot=queue?.slots?.[0];
    if(!slot || slot.cat!==this.config.category || queue.status==='Paused' ||
       [true,1,'True','true'].includes(queue.paused) || !['Downloading','Stalled'].includes(slot.status))return null;
    const remaining=numeric(slot.mbleft);
    if(remaining===null || remaining<=0)return null;
    return {remote:slot.nzo_id,remaining};
  }
  async removeStalled(remote){
    if(!/^[A-Za-z0-9_-]+$/.test(remote) || ['all','failed','completed'].includes(remote.toLowerCase()))throw problem(409,'Invalid downloader transfer ID.');
    const reply=await this.sab('queue',{name:'delete',value:remote,del_files:'1'});
    if(!reply.nzo_ids?.includes(remote))throw problem(502,'Waiting for SABnzbd to confirm stalled download removal.');
  }
  async moveSlot(source,anchor) {
    const reply=await this.sab('switch',{value:source,value2:anchor});
    if(Number((reply.result || reply).position)<0)throw problem(409,'The queue changed during the move.');
  }

  async stop(job) {
    const {queued,done}=await this.lookup(job);
    const remove=async(mode,slot)=>{
      if(!/^[A-Za-z0-9_-]+$/.test(slot.nzo_id) || ['all','failed','completed'].includes(slot.nzo_id.toLowerCase()))throw problem(409,'Invalid downloader transfer ID.');
      await this.sab(mode,{name:'delete',value:slot.nzo_id,del_files:'1'});
    };
    if(queued){await remove('queue',queued);return {pending:true};}
    if(done?.loaded){
      if(!['Queued','Downloading','Completed','Failed'].includes(done.status)){
        await this.sab('cancel_pp',{value:done.nzo_id});
      }else await remove('history',done);
      return {pending:true};
    }
    if(done && ['Failed','Aborted'].includes(done.status)){
      await remove('history',done);
      return {pending:false};
    }
    return {pending:false,storage:done?.storage,completed:done?.status==='Completed'};
  }

  async lookup(job) {
    const name = 'parcel-'+job.id;
    const params = job.remote ? {nzo_ids:job.remote,limit:'1'} : {search:name,cat:this.config.category,limit:'10'};
    const [queue,history] = await Promise.all(['queue','history'].map(mode=>this.sab(mode,params)));
    const matches = s => (s.cat || s.category) === this.config.category &&
      (job.remote ? s.nzo_id === job.remote : [s.name,s.filename,s.nzb_name].some(v=>v === name || v === name+'.nzb'));
    const done = history.history?.slots?.find(matches);
    if(!Array.isArray(queue.queue?.slots) || !Array.isArray(history.history?.slots))throw problem(502,'SABnzbd returned an incomplete transfer list.');
    return {queue,queued:queue.queue.slots.find(matches),done};
  }

  async status(job) {
    const {queue,queued,done}=await this.lookup(job);
    if (done && !done.loaded) {
      if (done.status === 'Completed') return {state:'packing',remote:done.nzo_id,storage:done.storage};
      if (done.status === 'Failed' || done.status === 'Aborted') return {state:'failed',...sabFailure(done)};
    }
    const slot = done?.loaded ? done : queued || done;
    if (!slot) return {state:'tracking',missing:true,note:'Waiting for SABnzbd to confirm the job. Check its queue if this persists.'};
    const paused=[true,1,'True','true'].includes(queue.queue?.paused) && slot!==done;
    const activity=sabActivity(slot,slot===done,paused);
    return {state:'tracking',remote:slot.nzo_id,progress:activity.percent ?? 0,note:activity.phase,activity};
  }
}

