import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { makeApp } from '../app.mjs';
import { sabActivity } from '../services.mjs';
import { digest } from '../auth.mjs';
import { inspect, cleanup, matchesStorage, jobDir } from '../files.mjs';

async function listen(server) {
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return 'http://127.0.0.1:'+server.address().port;
}
async function close(server) {
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
}
async function eventually(fn) {
  for(let n=0;n<100;n++){if(await fn())return;await pause(10);}
  assert.fail('Expected state did not arrive.');
}
async function setup(t,{multi=false,large=false,searchFixture,failure,queue=[],switchHook,monotonic,descriptorStatus=200,rejectUpload=false}={}) {
  const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'parcel-test-'));
  const root=path.join(tmp,'completed');
  await fs.mkdir(root);
  const samples=new Map();
  let service;
  const media=http.createServer(async(req,res)=>{
    try {
      const u=new URL(req.url,service);
      if(u.pathname==='/api/v1/search'){
        assert.equal(req.headers['x-api-key'],'index-key');assert.equal(u.searchParams.get('indexerIds'),'-1');
        assert.equal(u.searchParams.get('query'),'sample');
        if(searchFixture){
          const rows=searchFixture(u.searchParams.getAll('categories')).map(categories=>({
            title:'Tagged release',protocol:'usenet',indexerId:4,categories,downloadUrl:service+'/4/download'
          }));
          return res.end(JSON.stringify(rows));
        }
        return res.end(JSON.stringify([{title:'Sample release',indexer:'Example',protocol:'usenet',indexerId:4,
          categories:[{name:'Books'}],size:14,downloadUrl:service+'/4/download?apikey=index-key'}]));
      }
      if(u.pathname==='/4/download'){res.statusCode=descriptorStatus;return res.end('<nzb/>');}
      const body=Buffer.concat(await Array.fromAsync(req));
      const form=await new Response(body,{headers:{'content-type':req.headers['content-type']}}).formData();
      assert.equal(form.get('apikey'),'sab-key');
      let result;
      switch(form.get('mode')){
        case 'get_cats':result={categories:['parcel','tv']};break;
        case 'addfile':{
          if(rejectUpload){result={status:false,nzo_ids:[]};break;}
          assert.equal(await form.get('name').text(),'<nzb/>');assert.equal(form.get('cat'),'parcel');
          const name=form.get('nzbname'), dir=path.join(root,name), remote=randomUUID();
          await fs.mkdir(dir);
          await fs.writeFile(path.join(dir,'sample.txt'),'sample payload');
          if(multi)await fs.writeFile(path.join(dir,'notes.txt'),'ZIP member');
          if(large)await fs.truncate(path.join(dir,'sample.txt'),32*1024*1024);
          samples.set(remote,{nzo_id:remote,name,storage:'/remote/'+name,category:'parcel',status:'Completed',loaded:false,...failure});
          result={status:true,nzo_ids:[remote]};break;
        }
        case 'switch':{
          switchHook?.();
          const source=queue.findIndex(s=>s.nzo_id===form.get('value')),anchor=queue.findIndex(s=>s.nzo_id===form.get('value2'));
          assert.ok(source>=0 && anchor>=0);
          queue.splice(anchor,0,queue.splice(source,1)[0]);
          result={result:{position:anchor}};break;
        }
        case 'queue':{
          if(form.get('name')==='delete'){
            const i=queue.findIndex(s=>s.nzo_id===form.get('value'));
            assert.ok(i>=0);assert.equal(form.get('del_files'),'1');queue.splice(i,1);
            result={status:true,nzo_ids:[form.get('value')]};
          }else result={queue:{slots:queue}};
          break;
        }
        case 'history':result={history:{slots:[...samples.values()]}};break;
        default:throw Error('Unexpected mode');
      }
      res.end(JSON.stringify(result));
    }catch(err){res.statusCode=500;res.end(err.message);}
  });
  service=await listen(media);
  const config={adminOwner:'alex',root,data:path.join(tmp,'state'),origin:'https://parcel.example',remoteRoot:'/remote',category:'parcel',
    prowlarr:service,prowlarrKey:'index-key',sab:service,sabKey:'sab-key'};
  const app=await makeApp(config,undefined,monotonic);
  const base=await listen(app.server);
  const call=(url,method='GET',who='alex',options={})=>fetch(base+url,{method,...options,headers:{...(method==='POST' ? {Origin:config.origin}:{}),Cookie:'__Host-parcel='+who,...options.headers}});
  for (const who of ['alex','sam']) app.db.prepare('INSERT INTO sessions VALUES(?,?,?,?)').run(digest(who),who,who,Date.now()+60000);
  t.after(async()=>{await close(app.server);await close(media);app.db.close();await fs.rm(tmp,{recursive:true,force:true});});
  async function ready(){
    const [offer]=await (await call('/api/search?q=sample')).json();
    assert.ok(!JSON.stringify(offer).includes('index-key'));
    assert.equal((await call('/api/queue/'+offer.id,'POST','sam')).status,410);
    const {id}=await (await call('/api/queue/'+offer.id,'POST')).json();
    await eventually(async()=>{await app.tick();return (await (await call('/api/jobs')).json())[0]?.state==='ready';});
    return id;
  }
  async function link(id){const {url}=await (await call('/api/jobs/'+id+'/link','POST')).json();return '/api'+url;}
  return {app,call,root,ready,link};
}
test('admin stall settings remove only the continuously stalled queue head and block its posting',async t=>{
  let now=0;
  const queue=[];
  const {app,call}=await setup(t,{queue,monotonic:()=>now});
  const set=(value,owner)=>call('/api/admin/stalls?minutes='+value,'POST',owner);
  assert.equal((await (await call('/api/admin')).json()).stallMinutes,30);
  assert.equal((await set(1,'sam')).status,403);
  for(const value of ['','-1','1441','0.1'])assert.equal((await set(value)).status,400);
  assert.equal((await set(1)).status,200);
  const add=(title,cat)=>{
    const id=randomUUID();
    queue.push({cat,nzo_id:id,filename:'parcel-'+id,mb:'100',mbleft:'90',status:'Downloading'});
    if(cat==='parcel')app.db.prepare("INSERT INTO jobs(id,title,owner,source,created,state,remote,originalKey) VALUES(?,?,'sam','Index',0,'tracking',?,?)").run(id,title,id,title);
    return id;
  };
  add('outside','tv');const a=add('first','parcel'),b=add('second','parcel');
  const step=async ms=>{now+=ms;await app.tick();};
  await step(0);await step(60000);assert.equal(queue.length,3);
  queue.shift();
  await step(0);await step(45000);queue[0].mbleft='89.99';await step(15000);
  assert.equal(queue.length,2);
  queue[0].status='Paused';await step(60000);queue[0].status='Downloading';
  await step(1000);await step(61000);assert.equal(queue.length,2);
  await set(0);await step(60000);assert.equal(queue.length,2);await set(1);
  await step(0);await step(30000);await step(30000);
  assert.deepEqual(queue.map(q=>q.nzo_id),[b]);
  const job=app.db.prepare('SELECT * FROM jobs WHERE id=?').get(a);
  assert.equal(job.failureKind,'stalled');assert.equal(job.state,'failed');
  assert.ok(app.db.prepare("SELECT 1 FROM failed_nzbs WHERE kind='posting' AND identity='first'").get());
  assert.equal(app.db.prepare("SELECT 1 FROM failed_nzbs WHERE identity='second'").get(),undefined);
});
test('transfers hide failures before the result limit and page through all visible failures for one owner',async t=>{
  const {app,call}=await setup(t);
  const add=app.db.prepare("INSERT INTO jobs(id,owner,title,source,created,state) VALUES(?,?,?,'Index',?,?)");
  const insert=(owner,title,state)=>{const id=randomUUID();add.run(id,owner,title,Date.now(),state);return id;};
  const good=insert('sam','Collected download','collected');
  const retry=insert('sam','Searching for alternate','recovering');
  const expected=Array.from({length:115},(_,i)=>insert('sam','Failure '+i,'failed')).reverse();
  insert('sam','XXX content','failed');
  const foreign=insert('alex','Private history','failed');
  const get=async url=>(await call(url,'GET','sam')).json();
  assert.deepEqual((await get('/api/jobs?failed=hide')).map(j=>j.id),[retry,good]);
  let cursor=null;const seen=[];
  do{
    const page=await get('/api/jobs/failed'+(cursor?'?before='+cursor:''));
    assert.ok(page.jobs.length<=25);
    seen.push(...page.jobs.map(j=>j.id));cursor=page.next;
  }while(cursor);
  assert.deepEqual(seen,expected);
  assert.equal((await call('/api/jobs/failed?before='+foreign,'GET','sam')).status,400);
  assert.equal((await call('/api/jobs/failed','GET','nobody')).status,401);
});
test('users exchange only their own waiting slots and an interrupted exchange resumes',async t=>{
  const queue=[];
  let moves=0;
  const {app,call}=await setup(t,{queue,switchHook:()=>{if(++moves===2)throw Error('Disconnected');}});
  function add(owner,remote,status='Queued',cat='parcel'){
    const id=randomUUID();
    if(owner)app.db.prepare("INSERT INTO jobs(id,title,owner,source,created,state,remote) VALUES(?,?,?,'Index',?,'tracking',?)").run(id,remote,owner,Date.now(),remote);
    queue.push({nzo_id:remote,cat,filename:'parcel-'+id,status,priority:'Normal'});return id;
  }
  const active=add('sam','active','Downloading'),first=add('sam','first'),foreign=add('alex','foreign');
  add(null,'arr','Queued','tv');const last=add('sam','last');
  const order=()=>queue.map(s=>s.nzo_id);
  const request=(id,direction,neighbor,who='sam')=>call('/api/jobs/'+id+'/move?direction='+direction+'&neighbor='+neighbor,'POST',who);
  const list=await (await call('/api/jobs','GET','sam')).json();
  assert.deepEqual(list.filter(j=>j.queue).map(j=>j.id),[first,last]);
  assert.equal(list[0].queue.down,last);
  assert.equal((await request(foreign,'up',first)).status,404);
  assert.equal((await request(last,'up',foreign)).status,409);
  assert.equal((await request(active,'down',first)).status,409);
  assert.equal((await request(last,'up',first)).status,502);
  await app.tick();
  assert.deepEqual(order(),['active','last','foreign','arr','first']);
  assert.equal((await request(last,'up',first)).status,409);
  assert.equal((await request(last,'down',first)).status,200);
  assert.deepEqual(order(),['active','first','foreign','arr','last']);
  assert.equal((await call('/api/jobs/'+foreign+'/cancel','POST','sam')).status,404);
  assert.equal((await call('/api/admin/jobs/'+foreign+'/cancel','POST','sam')).status,403);
  assert.equal((await call('/api/admin/jobs/'+first+'/cancel','POST')).status,202);
  await eventually(async()=>{await app.tick();return !order().includes('first');});
  app.db.prepare('UPDATE jobs SET retryAt=0 WHERE id=?').run(first);
  await eventually(async()=>{await app.tick();return app.db.prepare('SELECT state FROM jobs WHERE id=?').get(first).state==='canceled';});
  assert.deepEqual(order(),['active','foreign','arr','last']);
  assert.equal(app.db.prepare('SELECT count(*) n FROM failed_nzbs').get().n,0);
  const report=await (await call('/api/admin?state=canceled')).json();
  assert.ok(report.jobs[0].events.some(e=>e.step.includes('by administrator')));
});

test('owner cancellation revokes issued links, stops a device stream and removes only its file',async t=>{
  const {app,call,ready,link,root}=await setup(t,{large:true});
  const keep=await ready(),id=await ready();
  const {url}=await (await call('/api/jobs/'+id+'/share','POST')).json();
  const file=(await link(id))+'/file';
  const stream=await call(file);
  assert.equal(stream.status,200);
  assert.equal((await call('/api/jobs/'+id+'/cancel','POST','sam')).status,404);
  assert.equal((await call('/api/jobs/'+id+'/cancel','POST')).status,202);
  await stream.body.cancel().catch(()=>{});
  await eventually(async()=>{await app.tick();return app.db.prepare('SELECT state FROM jobs WHERE id=?').get(id).state==='canceled';});
  assert.equal((await call('/api/shared/'+url.split('#')[1])).status,410);
  assert.equal((await call(file)).status,410);
  assert.equal((await call('/api/jobs/'+id+'/cancel','POST')).status,200);
  await assert.rejects(fs.stat(jobDir(root,id)),{code:'ENOENT'});
  assert.ok((await fs.stat(jobDir(root,keep))).isDirectory());
});

test('a single category limits the indexer request and filters mixed results',async t=>{
  const requests=[];
  const {call}=await setup(t,{searchFixture:ids=>{
    requests.push(ids);
    return [[{id:2040,name:'Movies/HD'}],[{id:5040,name:'TV/HD'}],
      [{id:1000,name:'Console'},{id:1180,name:'Console/PS4'}],[{id:4050,name:'PC/Games'}],[]];
  }});
  const results=async query=>(await (await call('/api/search?q=sample'+query)).json()).map(r=>r.category);
  assert.deepEqual(await results('&category=movies'),['Movies/HD']);
  assert.deepEqual(await results('&category=playstation'),['Console/PS4']);
  assert.deepEqual(await results('&category=pc-games'),['PC/Games']);
  assert.equal((await results('')).length,5);
  for(const c of ['invalid','movies&category=shows'])
    assert.equal((await call('/api/search?q=sample&category='+c)).status,400);
  assert.deepEqual(requests,[['2000'],['1020','1080','1120','1180'],['4050'],[]]);
});
test('failed postings persist site-wide and block previously issued offers',async t=>{
  const {call,app}=await setup(t,{failure:{status:'Failed',fail_message:'Aborted, cannot be completed - https://example.invalid/private',stage_log:[{name:'Download',actions:['1,054 articles were missing']}]}});
  const query='/api/search?q=sample', [offer]=await (await call(query)).json();
  const [cached]=await (await call(query,'GET','sam')).json();
  const {id}=await (await call('/api/queue/'+offer.id,'POST')).json();
  await eventually(async()=>{await app.tick();return app.db.prepare('SELECT state FROM jobs WHERE id=?').get(id).state==='failed';});
  const [job]=await (await call('/api/jobs')).json();
  assert.match(job.note,/1,054 articles/);assert.ok(!job.note.includes('private'));
  assert.equal(job.searchQuery,'sample');assert.equal(job.searchCategory,'all');
  assert.equal((await (await call(query)).json())[0].incomplete,true);
  assert.equal((await (await call(query,'GET','sam')).json())[0].incomplete,true);
  assert.equal((await call('/api/queue/'+cached.id,'POST','sam')).status,409);
  app.db.prepare('UPDATE jobs SET created=0 WHERE id=?').run(id);
  assert.equal((await (await call(query)).json())[0].incomplete,true);
});
test('gone postings and rejected empty NZBs are blocked while indexer outages can be retried',async t=>{
  for(const [label,options,shouldBlock] of [
    ['gone',{descriptorStatus:410},true],['empty',{rejectUpload:true},true],['outage',{descriptorStatus:503},false]
  ])await t.test(label,async t=>{
    const {call,app}=await setup(t,options);
    const search=async()=>(await (await call('/api/search?q=sample')).json())[0];
    const offer=await search();
    const {id}=await (await call('/api/queue/'+offer.id+'?alternates=off','POST')).json();
    assert.equal(app.db.prepare('SELECT state FROM jobs WHERE id=?').get(id).state,'failed');
    assert.equal((await search()).incomplete,shouldBlock);
  });
});
test('server storage failures leave postings available',async t=>{
  const {call,app}=await setup(t,{failure:{status:'Failed',fail_message:'No space left on device'}});
  const query='/api/search?q=sample';
  const [offer]=await (await call(query)).json();
  const {id}=await (await call('/api/queue/'+offer.id,'POST')).json();
  await eventually(async()=>{await app.tick();return app.db.prepare('SELECT state FROM jobs WHERE id=?').get(id).state==='failed';});
  assert.equal((await (await call(query)).json())[0].incomplete,false);
  assert.equal(app.db.prepare('SELECT COUNT(*) n FROM failed_nzbs').get().n,0);
});
test('admin content policy filters mixed categories, invalidates cached offers and protects existing file links',async t=>{
  let categories=[[{id:7020,name:'Books'}],[{id:2040,name:'Movies/HD'},{id:6060,name:'Foreign'}]];
  const {call,ready,link,app}=await setup(t,{searchFixture:()=>categories});
  const url='/api/admin/content?blockAdult=';
  assert.equal((await (await call('/api/admin')).json()).blockAdult,true);
  assert.equal((await call(url+'off','POST','sam')).status,403);
  assert.equal((await (await call('/api/search?q=sample')).json()).length,1);
  assert.equal((await call(url+'off','POST')).status,200);
  const rows=await (await call('/api/search?q=sample')).json();assert.equal(rows.length,2);
  await call(url+'on','POST');
  assert.equal((await call('/api/queue/'+rows[1].id,'POST')).status,403);
  const id=await ready(),personal=await link(id);
  const shared=await (await call('/api/jobs/'+id+'/share','POST')).json();
  const file='/api/shared/'+shared.url.split('#')[1];
  app.db.prepare("UPDATE jobs SET releaseInfo=? WHERE id=?").run(JSON.stringify({categoryIds:[6010]}),id);
  assert.equal((await call(file+'/info','GET','signed-out')).status,410);
  assert.equal((await call(file,'GET','signed-out')).status,410);
  assert.equal((await call(personal+'/file','HEAD')).status,410);
  assert.deepEqual(await (await call('/api/jobs')).json(),[]);
  await call(url+'off','POST');assert.equal((await call(file+'/info','GET','signed-out')).status,200);
});
test('real HTTP adapters, session isolation, concurrent redemption and acknowledged cleanup',async t=>{
  const {call,root,ready,link}=await setup(t);
  assert.equal((await call('/api/search?q=sample','GET','missing')).status,401);
  const id=await ready(), dir=jobDir(root,id), url=await link(id);
  assert.deepEqual(await (await call('/api/jobs','GET','sam')).json(),[]);
  assert.equal((await call(url,'GET','sam')).status,410);
  assert.equal((await call('/api/jobs/'+id+'/confirm','POST')).status,409);
  assert.equal((await call(url+'/file','POST','alex',{headers:{Origin:'https://elsewhere.example'}})).status,403);
  assert.equal((await call(url)).status,200);
  const responses=await Promise.all([call(url+'/file','POST'),call(url+'/file','POST')]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,410]);
  assert.equal(await responses.find(r=>r.ok).text(),'sample payload');
  assert.equal(await fs.readFile(path.join(dir,'sample.txt'),'utf8'),'sample payload');
  await eventually(async()=>(await (await call('/api/jobs')).json())[0].state==='delivered');
  const neighbor=path.join(root,'library');await fs.mkdir(neighbor);
  assert.equal((await call('/api/jobs/'+id+'/confirm','POST')).status,200);
  await eventually(async()=>(await (await call('/api/jobs')).json())[0].state==='collected');
  assert.deepEqual(await fs.readdir(root),['library']);
});
test('multi-file archives stream with a known length and both files',async t=>{
  const {call,ready,link}=await setup(t,{multi:true});
  const id=await ready(), url=await link(id), res=await call(url+'/file','POST');
  assert.equal(res.status,200);assert.match(res.headers.get('content-disposition'),/\.zip$/);
  const bytes=Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.length,Number(res.headers.get('content-length')));
  assert.equal(bytes.readUInt32LE(0),0x04034b50);
  assert.ok(bytes.includes('sample payload'));assert.ok(bytes.includes('ZIP member'));
  assert.equal(bytes.readUInt16LE(bytes.length-12),2);
});
test('opening a file URL downloads once without an Origin header; probes preserve it',async t=>{
  const {call,ready,link}=await setup(t);
  const id=await ready(), url=await link(id), file=url+'/file';
  const anonymous=await call(file,'GET','signed-out',{redirect:'manual',headers:{Accept:'text/html'}});
  assert.equal(anonymous.status,303);assert.equal(anonymous.headers.get('location'),url.slice(4));
  assert.equal((await call(file,'GET','sam')).status,410);
  assert.equal((await call(file,'HEAD')).status,204);
  assert.equal((await call(file,'GET','alex',{headers:{'Sec-Purpose':'prefetch'}})).status,204);
  const res=await call(file);assert.equal(res.status,200);assert.match(res.headers.get('content-disposition'),/^attachment/);
  assert.equal(await res.text(),'sample payload');assert.equal((await call(file)).status,410);
});
test('only a same-origin legacy file form can use an opaque Origin',async t=>{
  const {call,ready,link}=await setup(t);
  const id=await ready(), file=(await link(id))+'/file';
  const form={headers:{Origin:'null','Sec-Fetch-Site':'same-origin'}};
  assert.equal((await call('/api/jobs/'+id+'/confirm','POST','alex',form)).status,403);
  assert.equal((await call(file,'POST','alex',{headers:{Origin:'null','Sec-Fetch-Site':'cross-site'}})).status,403);
  assert.equal(await (await call(file,'POST','alex',form)).text(),'sample payload');
});
test('a share is owner-issued, usable signed out once, and cleaned up after sending',async t=>{
  const {call,app,root,ready}=await setup(t);
  const id=await ready(),issue='/api/jobs/'+id+'/share';
  assert.equal((await call(issue,'POST','nobody')).status,401);
  assert.equal((await call(issue,'POST','sam')).status,404);
  const before=Date.now(),shared=await (await call(issue,'POST')).json();
  assert.ok(shared.expires>=before+900000 && shared.expires<=Date.now()+900000);
  const url=new URL(shared.url,'https://parcel.example'),file='/api/shared/'+url.hash.slice(1);
  assert.equal(url.pathname,'/share');
  assert.equal((await call(url.pathname,'GET','nobody')).status,200);
  assert.equal((await call(file,'HEAD','nobody')).status,204);
  assert.equal((await call(file,'GET','nobody',{headers:{'Sec-Purpose':'prefetch'}})).status,204);
  const responses=await Promise.all([call(file,'GET','nobody'),call(file,'GET','nobody')]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,410]);
  const ok=responses.find(r=>r.ok);
  assert.match(ok.headers.get('content-disposition'),/^attachment/);assert.equal(await ok.text(),'sample payload');
  await eventually(()=>app.db.prepare('SELECT state FROM jobs WHERE id=?').get(id).state==='collected');
  assert.deepEqual(await fs.readdir(root),[]);
  assert.equal(app.db.prepare('SELECT cleanupReason FROM jobs WHERE id=?').get(id).cleanupReason,'share');
  assert.equal((await call('/api/jobs','GET','nobody')).status,401);
});
test('share rotation, expiry and file retention are enforced independently of personal links',async t=>{
  const {call,app,ready,link}=await setup(t);
  const id=await ready(),personal=await link(id),issue=async()=>(await (await call('/api/jobs/'+id+'/share','POST')).json());
  const file=s=>'/api/shared/'+s.url.split('#')[1];
  const old=await issue(),fresh=await issue();
  assert.equal((await call(file(old),'GET','nobody')).status,410);
  assert.equal((await call(file(fresh),'HEAD','nobody')).status,204);
  assert.equal((await call(personal)).status,200);
  assert.equal((await call(personal+'/file','HEAD','nobody')).status,401);
  app.db.prepare('UPDATE shares SET expires=0 WHERE job=?').run(id);
  assert.equal((await call(file(fresh),'GET','nobody')).status,410);
  const deadline=Date.now()+45000;
  app.db.prepare('UPDATE jobs SET deleteAfter=? WHERE id=?').run(deadline,id);
  const last=await issue();assert.equal(last.expires,deadline);
  app.db.prepare('UPDATE jobs SET deleteAfter=0 WHERE id=?').run(id);
  assert.equal((await call(file(last),'GET','nobody')).status,410);
});
test('each SAB phase uses its own measurements and ETA',()=>{
  const slot={status:'Downloading',mb:'16',mbleft:'12',percentage:'25',timeleft:'0:01:05'};
  assert.deepEqual(sabActivity(slot,false,false),{phase:'Downloading',percent:25,done:4*1048576,total:16*1048576,eta:65});
  assert.equal(sabActivity(slot,false,true).eta,null);
  assert.equal(sabActivity({...slot,percentage:'0'},false,false).percent,0);
  assert.equal(sabActivity({status:'Extracting',action_line:'Unpacking 36%'},true,false).percent,36);
  assert.equal(sabActivity({status:'Verifying',percentage:'100'},true,false).percent,null);
});
test('an interrupted download preserves the file and allows a fresh link',async t=>{
  const {call,ready,link,root}=await setup(t,{large:true});
  const id=await ready(), url=await link(id), cancel=new AbortController();
  const res=await call(url+'/file','POST','alex',{signal:cancel.signal});
  const reader=res.body.getReader();await reader.read();cancel.abort();
  await eventually(async()=>(await (await call('/api/jobs')).json())[0].state==='ready');
  assert.equal((await call(url)).status,410);
  assert.equal((await fs.stat(path.join(jobDir(root,id),'sample.txt'))).size,32*1024*1024);
  assert.equal((await call(await link(id))).status,200);
});
test('changed files and unrelated category paths are held',async t=>{
  const {call,ready,link,root,app}=await setup(t);
  const id=await ready(), job=app.db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
  assert.equal(matchesStorage('/remote',id,'/remote/parcel-'+id+'/../someone/file'),false);
  assert.equal(matchesStorage('/remote',id,'/library/file'),false);
  const f=path.join(jobDir(root,id),'sample.txt');
  await fs.appendFile(f,' changed');
  assert.notEqual((await inspect(root,job)).signature,job.signature);
  await assert.rejects(cleanup(root,job));
  assert.equal((await call((await link(id))+'/file','POST')).status,409);
  assert.equal(await fs.readFile(f,'utf8'),'sample payload changed');
});
test('expired links and replaced links cannot claim a transfer',async t=>{
  const {call,ready,link,app}=await setup(t);
  const id=await ready(), first=await link(id), second=await link(id);
  assert.equal((await call(first+'/file','POST')).status,410);
  app.db.prepare('UPDATE jobs SET expires=0 WHERE id=?').run(id);
  assert.equal((await call(second+'/file','POST')).status,410);
  assert.equal((await call(await link(id))).status,200);
});

test('only the pinned identity sees cross-account transfers, IPs and deletion records',async t=>{
  const {call,app,ready,link}=await setup(t);
  app.db.prepare("UPDATE sessions SET name='alex' WHERE owner='sam'").run();
  assert.equal((await call('/api/admin','GET','missing')).status,401);
  assert.equal((await call('/api/admin','GET','sam')).status,403);
  assert.equal((await (await call('/api/me','GET','sam')).json()).admin,false);
  const id=await ready();
  const url=await link(id);
  await (await call(url+'/file')).text();
  await eventually(async()=>(await (await call('/api/jobs')).json())[0].state==='delivered');
  await call('/api/jobs/'+id+'/confirm','POST');
  await eventually(async()=>(await (await call('/api/jobs')).json())[0].state==='collected');
  app.db.prepare("UPDATE jobs SET owner='sam' WHERE id=?").run(id);
  await call('/api/jobs','GET','sam',{headers:{'cf-connecting-ip':'192.0.2.123'}});
  assert.deepEqual(await (await call('/api/jobs')).json(),[]);
  const data=await (await call('/api/admin')).json();
  assert.equal(data.summary.removedBytes,14);assert.equal(data.jobs[0].cleanupResult,'removed');
  assert.ok(data.jobs[0].removedAt);assert.equal(data.jobs[0].requestIp,'127.0.0.1');
  assert.equal(data.jobs[0].saveIp,'127.0.0.1');assert.ok(data.jobs[0].events.length>=4);
  assert.ok(data.visitors.every(v=>v.ip==='127.0.0.1'));
});
test('one day from readiness, persistent settings, expiry of unsaved and unconfirmed files, safe retries',async t=>{
  const {call,app,ready,link,root}=await setup(t);
  const before=Date.now(),id=await ready(),get=id=>app.db.prepare('SELECT * FROM jobs WHERE id=?').get(id);
  assert.ok(get(id).deleteAfter>=before+86400000 && get(id).deleteAfter<=Date.now()+86400000);
  assert.equal((await call('/api/admin/retention?days=2','POST','sam')).status,403);
  assert.equal((await call('/api/admin/retention?days=0','POST')).status,400);
  assert.equal((await call('/api/admin/retention?days=2','POST')).status,200);
  const old=get(id).deleteAfter,id2=await ready();
  assert.equal(old,get(id).deleteAfter);assert.ok(get(id2).deleteAfter>=before+2*86400000);
  const file=await link(id);
  const file2=await link(id2);
  await (await call(file2+'/file')).text();
  await eventually(()=>get(id2).state==='delivered');
  app.db.prepare('UPDATE jobs SET deleteAfter=1').run();
  assert.equal((await call(file+'/file')).status,410);
  app.db.prepare("UPDATE jobs SET state='sending' WHERE id=?").run(id);
  await app.tick();assert.equal(get(id).state,'sending');assert.equal(get(id2).state,'expired');
  app.db.prepare("UPDATE jobs SET state='ready' WHERE id=?").run(id);
  const payload=path.join(jobDir(root,id),'sample.txt');
  await fs.appendFile(payload,'changed');await app.tick();
  assert.equal(get(id).state,'cleanup');assert.equal(get(id).removedAt,null);assert.ok(await fs.stat(payload));
  await fs.rm(jobDir(root,id),{recursive:true});await app.tick();
  assert.equal(get(id).cleanupResult,'absent');assert.equal(get(id2).cleanupResult,'removed');
  assert.equal(get(id2).cleanupReason,'expiry');assert.deepEqual(await fs.readdir(root),[]);
  assert.equal((await (await call('/api/admin')).json()).summary.expired,2);
});
