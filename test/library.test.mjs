import test from 'node:test';
import assert from 'node:assert/strict';
import { MediaServices } from '../services.mjs';

test('library status uses the configured service and exposes only the matching title status',async()=>{
  const config={radarr:'http://movies.example/base',radarrKey:'movie-test',sonarr:'http://series.example',sonarrKey:'series-test'};
  const adapter=new MediaServices(config),requests=[];
  adapter.call=async(name,url,{headers})=>{
    requests.push([name,url.href,headers['X-Api-Key']]);
    return name==='Radarr'?[{tmdbId:123,hasFile:true}]:[{tvdbId:999}];
  };
  assert.equal(await adapter.libraryStatus({category:'Movies/HD',details:{tmdb:123}}),'Movie available in Radarr');
  assert.equal(await adapter.libraryStatus({category:'TV/HD',details:{tvdb:456}}),'Absent from Sonarr library');
  assert.deepEqual(requests,[['Radarr','http://movies.example/base/api/v3/movie?tmdbId=123','movie-test'],['Sonarr','http://series.example/api/v3/series?tvdbId=456','series-test']]);
  assert.equal(adapter.librarySource({category:'Books',details:{tmdb:123}}),null);
  assert.equal(new MediaServices({}).librarySource({category:'Movies',details:{tmdb:1}}),null);
});

