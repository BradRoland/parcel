import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { makeApp } from './app.mjs';
import { jobDir } from './files.mjs';

const preview = process.argv.includes('--preview');
const env = process.env;
const port = Number(env.PORT || (preview ? 8797 : 8780));
function required(key) {
  if (!env[key]?.trim()) throw Error('Missing '+key+'. See .env.example.');
  return env[key].trim();
}
function serviceUrl(key) {
  const url = new URL(required(key));
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error('Invalid '+key);
  return url.href.replace(/\/$/,'');
}
let config, adapter;
if (preview) {
  const data = await fs.mkdtemp(path.join(os.tmpdir(),'parcel-preview-'));
  const root = path.join(data,'completed');
  await fs.mkdir(root);
  config={preview:true,adminOwner:'local-preview',root,remoteRoot:'/preview',data,origin:'http://127.0.0.1:'+port};
  const entries=[
    {title:'Field notes from the Pacific coast',file:'coastal-field-notes.txt',category:'Books',text:'Coastal field notes\n\nA small sample file from the Parcel local preview.\n'},
    {title:'Pacific coast observation log',file:'observations.csv',category:'Other',text:'site,observation\nNorth beach,Low tide\nSouth cove,Light swell\n'}
  ];
  adapter={
    async search(query, category) {
      return entries.filter(v=>v.title.toLowerCase().includes(query.toLowerCase()) &&
        (category.key==='all' || v.category.toLowerCase()===category.key))
        .map(v=>({title:v.title,indexer:'Sample catalogue',category:v.category,size:Buffer.byteLength(v.text),age:0,descriptor:v.file}));
    },
    async submit(offer,id,sending) {
      const entry=entries.find(v=>v.file===offer.descriptor);
      sending();const dir=jobDir(root,id);await fs.mkdir(dir);await fs.writeFile(path.join(dir,entry.file),entry.text);return id;
    },
    async status(job) {return {state:'packing',remote:job.id,storage:'/preview/parcel-'+job.id};}
  };
} else {
  const origin = new URL(required('PUBLIC_URL'));
  if (origin.protocol!=='https:' || origin.href!==origin.origin+'/') throw Error('PUBLIC_URL must be an HTTPS origin.');
  const category=required('SAB_CATEGORY');
  if (!/^[a-z0-9_-]+$/i.test(category) || ['tv','movies','sonarr','radarr','default'].includes(category.toLowerCase())) throw Error('Use a dedicated SAB_CATEGORY.');
  config={origin:origin.origin,issuer:required('AUTHENTIK_ISSUER'),clientId:required('AUTHENTIK_CLIENT_ID'),clientSecret:required('AUTHENTIK_CLIENT_SECRET'),
    prowlarr:serviceUrl('PROWLARR_URL'),prowlarrKey:required('PROWLARR_API_KEY'),sab:serviceUrl('SAB_URL'),sabKey:required('SAB_API_KEY'),
    category,root:path.resolve(required('PARCEL_ROOT')),remoteRoot:required('SAB_CATEGORY_PATH'),data:path.resolve(env.DATA_DIR || './state')};
  for(const service of ['radarr','sonarr']){
    const prefix=service.toUpperCase();
    if(env[prefix+'_URL']?.trim() || env[prefix+'_API_KEY']?.trim()){
      config[service]=serviceUrl(prefix+'_URL');
      config[service+'Key']=required(prefix+'_API_KEY');
    }
  }
  config.adminOwner=env.PARCEL_ADMIN_OWNER;
  config.proxyIps=(env.TRUSTED_PROXY_IPS || '').split(',').map(s=>s.trim()).filter(Boolean);
  config.tunnelHost=env.PARCEL_TUNNEL_HOST || '';
  if (new URL(config.issuer).protocol!=='https:') throw Error('AUTHENTIK_ISSUER must use HTTPS.');
}
const app=await makeApp(config,adapter);
app.server.listen(port,preview?'127.0.0.1':env.BIND_HOST||'127.0.0.1',()=>console.log('Parcel '+(preview?'local sample':'portal')+' listening at '+config.origin));
const timer=setInterval(()=>app.tick().catch(()=>console.error('Transfer check failed.')),5000);
void app.tick();
for (const signal of ['SIGTERM','SIGINT']) process.once(signal,()=>{
  clearInterval(timer);
  app.server.close(()=>process.exit(0));
});

