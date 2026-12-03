import { access,writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { createHash } from 'node:crypto';

try{
  await access('.env');
  console.log('Parcel already has a .env file. Edit it to change connections, then run docker compose up -d.');
  process.exit(0);
}catch(error){if(error.code!=='ENOENT')throw error;}
if(!process.stdin.isTTY){console.error('Run setup in a terminal, or copy .env.example to .env.');process.exit(1);}

let muted=false;
const output=new Writable({write(chunk,encoding,done){
  if(!muted)process.stdout.write(chunk,encoding);
  done();
}});
const input=createInterface({input:process.stdin,output,terminal:true});
const values=new Map();
async function ask(key,label,{fallback='',optional=false,secret=false,validate=()=>true}={}){
  for(;;){
    const prompt=label+(fallback?' ['+fallback+']':optional?' (optional)':'')+': ';
    process.stdout.write(prompt);muted=secret;
    let value;
    try{value=(await input.question('')).trim() || fallback;}
    finally{muted=false;if(secret)process.stdout.write('\n');}
    if((value || optional) && (!value || validate(value)) && !/[\r\n\x00]/.test(value)){
      values.set(key,value);return value;
    }
    console.log('Enter a valid value to continue.');
  }
}
function web(value,https=false){
  try{const u=new URL(value);return (https?u.protocol==='https:':['http:','https:'].includes(u.protocol)) && !u.username && !u.password && !u.search && !u.hash;}
  catch{return false;}
}
const absolute=value=>value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value);
function quote(value){
  // Compose single-quoted values are literal, including dollar signs and spaces.
  return "'"+value.replaceAll("'","\\'")+"'";
}
try{
  console.log('Parcel setup\nPress Enter to accept a suggested value. API keys are hidden as you type.\n');
  await ask('PUBLIC_URL','Public HTTPS origin',{validate:v=>web(v,true) && new URL(v).pathname==='/'});
  const issuer=await ask('AUTHENTIK_ISSUER','Authentik provider issuer',{validate:v=>web(v,true)});
  await ask('AUTHENTIK_CLIENT_ID','Authentik client ID');
  await ask('AUTHENTIK_CLIENT_SECRET','Authentik client secret',{secret:true});
  const subject=await ask('subject','Admin OIDC subject',{optional:true});values.delete('subject');
  values.set('PARCEL_ADMIN_OWNER',subject?createHash('sha256').update(issuer+'|'+subject).digest('hex'):'');
  for(const [prefix,label,optional] of [['PROWLARR','Prowlarr',false],['SAB','SABnzbd',false],['RADARR','Radarr',true],['SONARR','Sonarr',true]]){
    const url=await ask(prefix+'_URL',label+' URL as seen from the Parcel container',{optional,validate:web});
    if(url)await ask(prefix+'_API_KEY',label+' API key',{secret:true});
  }
  await ask('SAB_CATEGORY','Dedicated SABnzbd category',{fallback:'parcel',validate:v=>/^[a-z0-9_-]+$/i.test(v) && !['default','movies','tv','sonarr','radarr'].includes(v.toLowerCase())});
  await ask('SAB_CATEGORY_PATH','Completed category folder inside SABnzbd',{validate:absolute});
  await ask('HOST_CATEGORY_PATH','Same category folder on Docker host',{validate:absolute});
  await ask('HOST_STATE_PATH','Private Parcel state folder on Docker host',{validate:absolute});
  for(const key of ['UID','GID'])await ask('PARCEL_'+key,'Container '+key,{fallback:'1000',validate:v=>/^\d+$/.test(v)});
  await writeFile('.env',[...values].map(([key,value])=>key+'='+quote(value)).join('\n')+'\n',{flag:'wx',mode:0o600});
  console.log('Saved .env. Create the two host directories with the chosen permissions, then run docker compose up -d --build.');
}finally{input.close();}

