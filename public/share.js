import { renderRelease } from './release.js';
const message=document.getElementById('message');
const download=document.getElementById('download');
const token=location.hash.slice(1);
window.addEventListener('hashchange',()=>location.reload());

async function start(){
  if(!/^[\w-]{43}$/.test(token)){
    message.textContent='This link is incomplete. Ask the sender to copy the full share link.';
    return;
  }
  const url='/api/shared/'+token;
  try{
    const response=await fetch(url+'/info',{method:'GET',cache:'no-store',credentials:'omit'});
    if(response.status===410){
      message.textContent='This link expired or was already used. Ask the sender for a new link.';
      return;
    }
    if(!response.ok)throw Error();
    const release=await response.json();
    const title=document.getElementById('shared-title');title.textContent=release.title;title.hidden=false;
    renderRelease(document.getElementById('shared-details'),release);
    download.href=url;
    download.hidden=false;
    message.textContent='Your download is starting. If your browser asks, choose where to save the file.';
    download.click();
  }catch{
    message.textContent='Parcel could not reach the download. Refresh this page to try again.';
  }
}

// Wait for a visible tab so browser prerenders and ordinary link previews leave the file available.
function whenVisible(){
  if(document.visibilityState!=='visible')return;
  document.removeEventListener('visibilitychange',whenVisible);
  void start();
}
document.addEventListener('visibilitychange',whenVisible);
whenVisible();
