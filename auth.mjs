import * as oidc from 'openid-client';
import { randomBytes, createHash } from 'node:crypto';
import { problem } from './services.mjs';

export const token = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('hex');
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(v=>v.trim().split('=')));
const redirect = (res,to) => {res.writeHead(303,{location:to});res.end();};
export function authentication(config, db) {
  const flows = new Map();
  const sid = '__Host-parcel';
  let provider;
  async function discovery() {
    provider ??= oidc.discovery(new URL(config.issuer),config.clientId,config.clientSecret,undefined,
      {execute:[oidc.enableNonRepudiationChecks]})
      .catch(()=>{provider=null;throw problem(503,'Authentik is unavailable. Check the issuer and client configuration.');});
    return provider;
  }
  const cookie = (name,value,age) => name+'='+value+'; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age='+age;
  return {
    user(req) {
      if (config.preview) return {owner:'local-preview',name:'Preview'};
      return db.prepare('SELECT owner,name FROM sessions WHERE hash=? AND expires>?').get(digest(cookies(req)[sid] || ''),Date.now());
    },
    async route(req,res,url) {
      if (url.pathname === '/login' && req.method === 'GET') {
        const next = url.searchParams.get('next') || '/';
        const returnPath = /^\/receive\/[A-Za-z0-9_-]{43}$/.test(next) ? next : '/';
        if (config.preview) {redirect(res,returnPath);return true;}
        const server = await discovery();
        const state = oidc.randomState(), nonce = oidc.randomNonce(), verifier = oidc.randomPKCECodeVerifier();
        for (const [k,v] of flows) if (v.until < Date.now()) flows.delete(k);
        if (flows.size >= 2000) throw problem(429,'Too many sign-in attempts. Try again shortly.');
        const key = token();
        flows.set(key,{state,nonce,verifier,returnPath,until:Date.now()+600000});
        const address = oidc.buildAuthorizationUrl(server,{redirect_uri:config.origin+'/auth/callback',scope:'openid profile',state,nonce,
          code_challenge_method:'S256',code_challenge:await oidc.calculatePKCECodeChallenge(verifier)});
        res.setHeader('Set-Cookie',cookie('__Host-parcel-flow',key,600));
        redirect(res,address.href);
        return true;
      }
      if (url.pathname === '/auth/callback' && req.method === 'GET' && !config.preview) {
        const key = cookies(req)['__Host-parcel-flow'], flow = flows.get(key);
        flows.delete(key);
        if (!flow || flow.until < Date.now()) throw problem(401,'Your sign-in expired. Return to Parcel and sign in again.');
        const server = await discovery();
        let claims;
        try {
          const reply = await oidc.authorizationCodeGrant(server,url,{expectedNonce:flow.nonce,expectedState:flow.state,pkceCodeVerifier:flow.verifier,idTokenExpected:true});
          claims = reply.claims();
          if (!claims?.sub) throw new Error();
        } catch {throw problem(401,'Authentik could not verify this sign-in. Return to Parcel to try again.');}
        const session = token();
        db.prepare('DELETE FROM sessions WHERE expires <= ? OR hash=?').run(Date.now(),digest(cookies(req)[sid]||''));
        db.prepare('INSERT INTO sessions VALUES(?,?,?,?)').run(digest(session),digest(claims.iss+'|'+claims.sub),String(claims.preferred_username || claims.name || 'Account'),Date.now()+8*3600000);
        res.setHeader('Set-Cookie',[cookie(sid,session,28800),cookie('__Host-parcel-flow','',0)]);
        redirect(res,flow.returnPath);
        return true;
      }
      if (url.pathname === '/logout' && req.method === 'POST') {
        db.prepare('DELETE FROM sessions WHERE hash=?').run(digest(cookies(req)[sid] || ''));
        res.setHeader('Set-Cookie',cookie(sid,'',0));redirect(res,'/');return true;
      }
      return false;
    }
  };
}

