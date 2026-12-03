export function renderRelease(container,release) {
  const details=release.details || {};
  const list=document.createElement('dl');
  list.className='release-facts';
  const add=(label,value)=>{
    if(value==null || value==='')return;
    const term=document.createElement('dt'),field=document.createElement('dd');
    term.textContent=label;field.textContent=String(value);list.append(term,field);
  };
  const date=details.published?new Date(details.published):null;
  add('Indexer',release.indexer || release.source);
  add('Categories',details.categories?.join(', ') || details.category || release.category);
  add('Published',date && Number.isFinite(date.getTime())?date.toLocaleString():null);
  if(!date && Number.isFinite(release.age))add('Age',Math.floor(release.age)+' days');
  if(Number.isFinite(release.size))add('Release size',release.size.toLocaleString()+' bytes');
  add('Files',details.files);add('Grabs',details.grabs);add('Usenet group',details.group);
  add('Protocol',details.protocol);add('Flags',details.flags?.join(', '));
  add('IMDb',details.imdb);add('TMDB',details.tmdb);add('TVDB',details.tvdb);add('TVmaze',details.tvmaze);
  add('Filename',release.filename);add('Description',details.description);
  container.replaceChildren(list);
  if(details.listing){
    const a=document.createElement('a');a.href=details.listing;a.target='_blank';a.rel='noopener noreferrer';
    a.textContent='View original indexer listing';container.append(a);
  }
}

