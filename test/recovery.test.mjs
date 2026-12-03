import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { makeApp } from '../app.mjs';
import { compatible, articleHash } from '../recovery.mjs';
import { listingUrl } from '../services.mjs';

test('alternate matching preserves identity, episode, resolution and edition',()=>{
  const movie=title=>({title,category:'Movies/HD'});
  const original=movie('Sample.Film.2020.1080p.WEB-DL-GROUP');
  assert.ok(compatible(original,movie('Sample Film 2020 1080p BluRay-ALTERNATE')));
  for(const title of ['Other Film 2020 1080p BluRay-ALT','Sample Film 2021 1080p BluRay-ALT','Sample Film 2020 720p BluRay-ALT','Sample Film 2020 Extended 1080p BluRay-ALT','Sample Film 2020 German 1080p BluRay-ALT'])
    assert.ok(!compatible(original,movie(title)),title);
  assert.ok(!compatible(movie('Example S02E01 1080p-G'),movie('Example S02E02 1080p-H')));
  const consoleGame=title=>({title,category:'Console/PS4'});
  const game=consoleGame('Example.Game.USA.PS4-GROUP');
  assert.ok(compatible(game,consoleGame('Example Game USA PS4-OTHER')));
  for(const title of ['Example Game USA PS4-DLC','Example Game EUR PS4-OTHER','Example Game USA PS5-OTHER','Example Game 2 USA PS4-OTHER','Example Game USA PS4 v1.02-OTHER'])
    assert.ok(!compatible(game,consoleGame(title)),title);
  assert.ok(!compatible({title:'Tool 2',category:'PC'},{title:'Tool 3',category:'PC'}));
  assert.ok(!compatible({title:'Café',category:'Books'},{title:'Café',category:'Movies'}));
  assert.equal(articleHash(Buffer.from('<segment number="1">a@b</segment>')),articleHash(Buffer.from('<segment bytes="12">a@b</segment>')));
  assert.equal(listingUrl('https://site.example/details/123'),'https://site.example/details/123');
  for(const u of ['javascript:alert(1)','https://name:password@site.example/details/1','https://site.example/details?apikey=secret','https://site.example/download/1'])
    assert.equal(listingUrl(u),null);
});
test('automatic recovery survives restart, skips duplicate articles, tries two alternatives and serves the successful payload',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'parcel-alternates-'));
  const root=path.join(dir,'files');await fs.mkdir(root);
  const config={root,data:dir,preview:true,remoteRoot:'/remote',origin:'http://localhost'};
  const rows=['first','duplicate','second','working','unrelated'].map((indexer,i)=>({
    title:i===4?'Another title':'Sample Book',indexer,category:'Books',age:4,size:12,
    postingKey:indexer,details:{files:1,listing:'https://example.org/details/'+indexer},descriptor:{i}
  }));
  const submitted=[],statusById=new Map();
  const adapter={
    search:async()=>rows,
    async submit(row,id,sending,check){
      const value=row.indexer==='duplicate'?'first':row.indexer;
      check(Buffer.from('<segment>'+value+'@test</segment>'));sending();
      submitted.push(value);statusById.set(id,value);
      if(value==='working'){
        const d=path.join(root,'parcel-'+id);await fs.mkdir(d);await fs.writeFile(path.join(d,'book.txt'),'complete');
      }
      return id;
    },
    async status(j){return statusById.get(j.id)==='working'?{state:'packing',storage:'/remote/parcel-'+j.id,remote:j.id}:
      {state:'failed',failureKind:'missing_articles',note:'Articles missing.'};}
  };
  let app,base;
  async function start(){app=await makeApp(config,adapter);await new Promise(ok=>app.server.listen(0,'127.0.0.1',ok));base='http://127.0.0.1:'+app.server.address().port;}
  async function close(){await new Promise(ok=>app.server.close(ok));app.db.close();}
  t.after(async()=>{await close();await fs.rm(dir,{recursive:true,force:true});});
  await start();
  const api=(p,method='GET')=>fetch(base+p,{method,headers:{origin:config.origin}});
  const [result]=await (await api('/api/search?q=sample')).json();
  const {id}=await (await api('/api/queue/'+result.id,'POST')).json();
  await app.tick();
  await close();await start();
  for(let i=0;i<12;i++)await app.tick();
  const [job]=await (await api('/api/jobs')).json();
  assert.equal(job.id,id);assert.equal(job.state,'ready');assert.equal(job.attemptNo,3);
  assert.deepEqual(submitted,['first','second','working']);
  assert.equal(job.details.listing,'https://example.org/details/working');
  const rerun=await (await api('/api/search?q=sample')).json();
  assert.deepEqual(rerun.filter(r=>r.incomplete).map(r=>r.indexer),['first','duplicate','second']);
  assert.equal((await api('/api/queue/'+rerun[0].id,'POST')).status,409);
  rows.push({...rows[0],postingKey:'new-mirror',indexer:'duplicate'});
  const mirror=(await (await api('/api/search?q=sample')).json()).at(-1);
  assert.equal(mirror.incomplete,false);
  await api('/api/queue/'+mirror.id+'?alternates=off','POST');
  assert.deepEqual(submitted,['first','second','working']);
  assert.equal((await (await api('/api/search?q=sample')).json()).at(-1).incomplete,true);
  const {url}=await (await api('/api/jobs/'+id+'/share','POST')).json();
  const file='/api/shared/'+url.split('#')[1];
  const info=await (await api(file+'/info')).json();assert.equal(info.details.files,1);
  assert.equal((await api(file+'/info')).status,200);assert.equal(await (await api(file)).text(),'complete');
  for(let i=0;i<100;i++){await app.tick();if(app.db.prepare('SELECT state FROM jobs WHERE id=?').get(id).state==='collected')break;await new Promise(ok=>setTimeout(ok,10));}
  assert.equal((await (await api('/api/jobs')).json()).find(j=>j.id===id).state,'collected');
  assert.equal((await api(file+'/info')).status,410);assert.deepEqual(await fs.readdir(root),[]);
});

