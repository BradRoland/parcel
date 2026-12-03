import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import yazl from 'yazl';
import { problem } from './services.mjs';

const unsafe = () => problem(409,'The completed folder does not match this transfer. Check the SABnzbd category path and folder settings.');
export function jobDir(root,id) {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) throw unsafe();
  return path.join(root, 'parcel-'+id);
}

export function matchesStorage(remoteRoot, id, storage) {
  if (typeof storage !== 'string') return false;
  const root = remoteRoot.replaceAll('\\','/').replace(/\/$/,'');
  const expected = root+'/parcel-'+id;
  const final = storage.replaceAll('\\','/').replace(/\/$/,'');
  return final === expected || (final.startsWith(expected+'/') && !final.split('/').some(s=>s==='.' || s==='..'));
}
async function real(p) {
  if (path.relative(p, await fs.realpath(p)) !== '') throw unsafe();
}
export async function inspect(root, job) {
  const dir = jobDir(root,job.id);
  await real(dir);
  const files = [];
  async function walk(sub) {
    const names = (await fs.readdir(sub)).sort();
    for (const name of names) {
      const full = path.join(sub,name);
      const stat = await fs.lstat(full);
      if (name.includes('\\') || stat.isSymbolicLink() || stat.nlink > 1 && stat.isFile()) throw unsafe();
      if (stat.isDirectory()) await walk(full);
      else if (stat.isFile()) {
        files.push({full,name:path.relative(dir,full).split(path.sep).join('/'),size:stat.size,ino:stat.ino,dev:stat.dev,mtime:stat.mtimeMs});
        if (files.length > 50000) throw problem(409,'This release contains too many files to deliver.');
      } else throw unsafe();
    }
  }
  await walk(dir);
  if (!files.length) throw problem(409,'The completed folder is empty. Check the SABnzbd category settings.');
  const signature = createHash('sha256').update(JSON.stringify(files)).digest('hex');
  const title = job.title.replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').slice(0,160).trim() || 'Release';
  return {files,signature,name:files.length === 1 ? path.basename(files[0].full) : title+'.zip'};
}
async function openFile(file) {
  await real(file.full);
  const handle = await fs.open(file.full, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size !== file.size || st.ino !== file.ino || st.dev !== file.dev || st.mtimeMs !== file.mtime || st.nlink !== 1) throw unsafe();
    return handle.createReadStream();
  } catch (err) { await handle.close(); throw err; }
}
export async function payload(snapshot) {
  const {files} = snapshot;
  if (files.length === 1) return {stream:await openFile(files[0]),length:files[0].size};
  const zip = new yazl.ZipFile();
  let current;
  zip.on('error',err=>zip.outputStream.destroy(err));
  zip.outputStream.on('close',()=>current?.destroy());
  for (const file of files) {
    zip.addReadStreamLazy(file.name,{compress:false,size:file.size,mtime:new Date(file.mtime)},cb=>{
      openFile(file).then(stream=>{
        if (zip.outputStream.destroyed) { stream.destroy(); return; }
        current = stream;
        stream.on('error',err=>zip.outputStream.destroy(err));
        cb(null,stream);
      },cb);
    });
  }
  const length = await new Promise(resolve=>zip.end({},resolve));
  return {stream:zip.outputStream,length};
}
export async function cleanup(root,job) {
  const dir = jobDir(root,job.id);
  const trash = path.join(root,'.collected-'+job.id);
  const pending = await fs.lstat(trash).catch(err=>{if (err.code !== 'ENOENT') throw err;});
  if (!pending) {
    const exists = await fs.lstat(dir).catch(err=>{if (err.code !== 'ENOENT') throw err;});
    if (!exists) return 'absent';
    if ((await inspect(root,job)).signature !== job.signature) throw unsafe();
    await fs.rename(dir,trash);
  }
  await real(trash);
  await fs.rm(trash,{recursive:true,force:true});
  return 'removed';
}

