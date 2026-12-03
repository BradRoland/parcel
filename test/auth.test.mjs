import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { authentication } from '../auth.mjs';

test('OIDC callback checks PKCE, browser state and signed identity before issuing a session',async t=>{
  const issuer='https://id.example/application/o/parcel/';
  const origin='https://parcel.example';
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE sessions(hash TEXT PRIMARY KEY, owner TEXT, name TEXT, expires INTEGER)');
  t.after(()=>db.close());
  const keys=generateKeyPairSync('rsa',{modulusLength:2048});
  let authRequest, corrupt=false;
  const metadata={issuer,authorization_endpoint:issuer+'authorize',token_endpoint:issuer+'token',jwks_uri:issuer+'keys',
    response_types_supported:['code'],id_token_signing_alg_values_supported:['RS256'],subject_types_supported:['public']};
  t.mock.method(globalThis,'fetch',async (address,options)=>{
    const u=String(address);
    if(u.endsWith('/.well-known/openid-configuration'))return Response.json(metadata);
    if(u===metadata.jwks_uri)return Response.json({keys:[{...keys.publicKey.export({format:'jwk'}),kid:'main',alg:'RS256',use:'sig'}]});
    assert.equal(u,metadata.token_endpoint);
    const form=new URLSearchParams(options.body);
    assert.equal(form.get('redirect_uri'),origin+'/auth/callback');
    assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'),authRequest.get('code_challenge'));
    const now=Math.floor(Date.now()/1000);
    const claims={iss:issuer,sub:'subject',preferred_username:'Alex',aud:'client',iat:now,exp:now+300,nonce:authRequest.get('nonce')};
    const body=[{alg:'RS256',kid:'main'},claims].map(v=>Buffer.from(JSON.stringify(v)).toString('base64url')).join('.');
    const signature=sign('sha256',Buffer.from(body),keys.privateKey);
    if(corrupt)signature[0]^=1;
    return Response.json({access_token:'fixture',token_type:'Bearer',id_token:body+'.'+signature.toString('base64url')});
  });
  const auth=authentication({issuer,origin,clientId:'client',clientSecret:'test-secret'},db);
  const response=()=>({headers:{},setHeader(k,v){this.headers[k]=v;},writeHead(code,headers){this.status=code;Object.assign(this.headers,headers);},end(){}});
  async function start(){
    const res=response();await auth.route({method:'GET',headers:{}},res,new URL('/login',origin));
    authRequest=new URL(res.headers.location).searchParams;
    assert.equal(authRequest.get('code_challenge_method'),'S256');
    const callback=new URL('/auth/callback',origin);callback.search=new URLSearchParams({code:'test-code',state:authRequest.get('state')});
    return {callback,req:{method:'GET',headers:{cookie:res.headers['Set-Cookie'].split(';')[0]}}};
  }
  let {req,callback}=await start();
  await assert.rejects(auth.route({method:'GET',headers:{}},response(),callback),/expired/);
  const res=response();await auth.route(req,res,callback);
  const cookie=res.headers['Set-Cookie'][0];
  assert.match(cookie,/HttpOnly; Secure; SameSite=Lax/);
  assert.equal(auth.user({headers:{cookie:cookie.split(';')[0]}}).name,'Alex');
  await assert.rejects(auth.route(req,response(),callback),/expired/);
  ({req,callback}=await start());callback.searchParams.set('state','wrong');
  await assert.rejects(auth.route(req,response(),callback),/verify/);
  ({req,callback}=await start());corrupt=true;
  await assert.rejects(auth.route(req,response(),callback),/verify/);
  assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n,1);
});
