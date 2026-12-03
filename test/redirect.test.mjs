import test from 'node:test';
import assert from 'node:assert/strict';
import { MediaServices } from '../services.mjs';

test('Prowlarr redirects use the configured indexer origin without sending the internal API key',async t=>{
  const service=new MediaServices({prowlarr:'http://prowlarr.example',prowlarrKey:'internal'});
  const descriptor={url:'http://prowlarr.example/7/download',indexerId:7};
  let redirect='https://indexer.example/download/9', externalCalls=0;
  t.mock.method(globalThis,'fetch',async (url,init)=>{
    if(new URL(url).origin==='http://prowlarr.example'){
      assert.equal(init.headers['X-Api-Key'],'internal');
      if(String(url)===descriptor.url)return new Response(null,{status:301,headers:{location:redirect}});
      assert.equal(String(url),'http://prowlarr.example/api/v1/indexer/7');
      return Response.json({indexerUrls:['https://indexer.example/']});
    }
    assert.equal(String(url),'https://indexer.example/download/9');
    assert.deepEqual(init.headers,{});externalCalls++;
    return new Response('<nzb/>');
  });
  assert.equal((await service.nzb(descriptor)).toString(),'<nzb/>');
  redirect='https://another.example/download/9';
  await assert.rejects(service.nzb(descriptor),/unconfigured address/);
  assert.equal(externalCalls,1);
});
