/* ---------- TCGdex card data (https://tcgdex.dev) ----------
   The app was built on Scryfall (Magic). Instead of rewriting every lookup, this file answers the Scryfall-style
   requests the app makes (api.scryfall.com/…) with Pokemon card data from TCGdex, shaped like Scryfall's JSON.
   scryFetchNet (index.html) calls tcgFetch for every api.scryfall.com address, so the app's queue, on-device lookup
   cache and offline fallbacks keep working unchanged.

   Supported requests:
     /cards/named?exact=NAME | fuzzy=NAME     → one card (newest English paper printing of that name)
     /cards/autocomplete?q=TEXT               → {object:'catalog', data:[names]}
     /cards/search?q=…                        → !"Name" = every printing of that name (full cards, newest first)
                                                (e:set or e:… ) = the cards in those sets (names only)
                                                o:word… (rules-text search) = not available, empty list
                                                anything else = name search, one card per name
     /cards/<id>                              → that card (TCGdex id, e.g. sv08-057)
     POST /cards/collection {identifiers}     → {object:'list', data, not_found}; identifiers {name} | {id} | {set, collector_number}
     /sets                                    → {object:'list', data:[sets]}
     anything else (e.g. /bulk-data)          → 404 (the offline card database isn't available for Pokemon yet)

   Card shape (Scryfall field ← TCGdex):
     id ← id · name ← name · set/set_name/collector_number ← set.id/set.name/localId · released_at ← set releaseDate
     image_uris ← image + /low.webp, /high.webp, /high.png · artist ← illustrator · rarity ← rarity
     finishes ← variants: normal → nonfoil, holo → foil, reverse → etched (shown as Normal / Holo / Reverse Holo)
     prices ← TCGplayer market price: usd (normal), usd_foil (holofoil), usd_etched (reverse-holofoil)
     legalities ← legal.standard / legal.expanded ('legal' or 'not_legal')
     type_line ← "Pokémon — Stage 1 · Fire", "Trainer — Item", "Energy — Basic"
     oracle_text ← abilities, attacks (cost, damage, effect), weakness/resistance/retreat; trainer/energy effect
     Pokemon fields kept as-is under ptcg: {category, hp, types, stage, evolveFrom, suffix, trainerType, energyType,
       regulationMark, dexId, attacks, abilities, weaknesses, resistances, retreat, legal}
   Pokémon TCG Pocket (digital) cards are left out everywhere. */
const TCG_API='https://api.tcgdex.net/v2/en/';
const TCG_SETS_KEY='ptcg_tcgsets_v2',TCG_SETS_TTL=7*864e5;
/* ---------- lookup limits (owner request: be a polite user of the free TCGdex service) ----------
   TCGdex publishes no hard rate limit and sends no rate-limit headers, so the app sets its own:
   • TCG_MAX_PAR requests at a time and at least TCG_GAP ms between request starts (≈8 per second at most), for the whole app;
   • a 429 (too many requests) or 5xx pauses EVERY TCGdex request (Retry-After when given, else 5 s, doubling up to 60 s),
     then retries the same request, up to TCG_TRIES times; a toast says so once per pause;
   • a network error while the device says it's online is retried twice after 2 s (often a dropped connection);
   • every answer is saved on the device in the same lookup cache as before (IndexedDB ptcg_scry, 200 MB, least-recently-used dropped):
     card records for TCG_TTL_CARD (1 day, so prices stay fresh), everything else (name lists, sets) for TCG_TTL_LIST (7 days);
     a saved copy is reused before going online, and an expired copy is still used when TCGdex can't be reached;
   • identical requests made at the same time share one network call (tcgMem). */
const TCG_MAX_PAR=4,TCG_GAP=125,TCG_TRIES=6,TCG_TTL_CARD=864e5,TCG_TTL_LIST=7*864e5;
const tcgMem=new Map(); // request → Promise of JSON (this session)
let tcgActive=0,tcgLastStart=0,tcgPauseTo=0,tcgPauseMs=5000,tcgToastAt=0;const tcgWait=[];
const tcgSleep=ms=>new Promise(r=>setTimeout(r,ms));
async function tcgSlot(){for(;;){const w=Math.max(tcgPauseTo-Date.now(),TCG_GAP-(Date.now()-tcgLastStart));
    if(tcgActive<TCG_MAX_PAR&&w<=0){tcgActive++;tcgLastStart=Date.now();return}
    if(tcgActive>=TCG_MAX_PAR)await new Promise(r=>tcgWait.push(r));else await tcgSleep(w)}}
function tcgDone(){tcgActive--;const n=tcgWait.shift();if(n)n()}
function tcgPause(retryAfter){const ms=retryAfter?Math.min(60000,retryAfter*1000):tcgPauseMs;tcgPauseTo=Math.max(tcgPauseTo,Date.now()+ms);tcgPauseMs=Math.min(60000,tcgPauseMs*2);
  if(Date.now()-tcgToastAt>15000&&typeof toast==='function'){tcgToastAt=Date.now();toast(`The card database asked the app to slow down — pausing ${Math.round(ms/1000)} seconds, then carrying on…`)}}
async function tcgNet(url){for(let t=0;;t++){await tcgSlot();let r=null,err=null;try{r=await fetch(url,{headers:{Accept:'application/json'}})}catch(e){err=e}finally{tcgDone()}
    if(err){if(navigator.onLine&&t<2){await tcgSleep(2000);continue}throw err}
    if((r.status===429||r.status>=500)&&t<TCG_TRIES-1){tcgPause(+r.headers.get('retry-after')||0);continue}
    if(r.ok)tcgPauseMs=5000;return r}}
const tcgTtl=path=>/^cards\/[^?]+$/.test(path)?TCG_TTL_CARD:TCG_TTL_LIST;
const tcgCacheOK=()=>typeof scryCGet==='function'&&typeof scryCPut==='function'; // defined in index.html (loaded after this file)
async function tcgGet(path){if(tcgMem.has(path))return tcgMem.get(path);
  const p=(async()=>{const url=TCG_API+path,rec=tcgCacheOK()?await scryCGet(url):null;
    if(rec&&Date.now()-rec.t<tcgTtl(path)){if(typeof scryTouch==='function')scryTouch(rec);return JSON.parse(rec.j)}
    let r;try{r=await tcgNet(url)}catch(e){if(rec)return JSON.parse(rec.j);throw e}
    if(r.status===404)return null;
    if(!r.ok){if(rec)return JSON.parse(rec.j);const e=new Error('TCGdex '+r.status);e.status=r.status;throw e}
    const j=await r.json();if(tcgCacheOK())try{scryCPut(url,JSON.stringify(j))}catch(e){}return j})();
  tcgMem.set(path,p);p.catch(()=>tcgMem.delete(path));if(tcgMem.size>800)tcgMem.delete(tcgMem.keys().next().value);return p}
/* run f over items, at most n at a time */
async function tcgPool(items,n,f){const out=new Array(items.length);let i=0;await Promise.all(Array.from({length:Math.min(n,items.length)},async()=>{while(i<items.length){const k=i++;out[k]=await f(items[k],k)}}));return out}

/* ---------- sets: list order = release order; release dates loaded per set when needed; Pocket sets excluded ---------- */
let tcgSetsP=null;
function tcgSetsLoad(){if(tcgSetsP)return tcgSetsP;tcgSetsP=(async()=>{
  let c=null;try{c=JSON.parse(localStorage.getItem(TCG_SETS_KEY)||'null')}catch(e){}
  if(c&&Date.now()-c.t<TCG_SETS_TTL)return c;
  try{const [list,pocket]=await Promise.all([tcgGet('sets'),tcgGet('series/tcgp')]);
    const skip=new Set(((pocket&&pocket.sets)||[]).map(s=>s.id)),o={t:Date.now(),order:{},name:{},size:{},total:{},rel:(c&&c.rel)||{},skip:[...skip]};
    (list||[]).forEach((s,i)=>{o.order[s.id]=i;o.name[s.id]=s.name;const n=s.cardCount||{};if(n.official)o.size[s.id]=n.official;if(n.total)o.total[s.id]=n.total});try{localStorage.setItem(TCG_SETS_KEY,JSON.stringify(o))}catch(e){}return o}
  catch(e){tcgSetsP=null;if(c)return c;throw e}})();return tcgSetsP}
const tcgSetOf=id=>{const m=String(id).match(/^(.+)-[^-]+$/);return m?m[1]:''};
async function tcgSkip(id){const S=await tcgSetsLoad().catch(()=>null);return !!(S&&S.skip.includes(tcgSetOf(id)))}
async function tcgOrder(id){const S=await tcgSetsLoad().catch(()=>null);const v=S&&S.order[tcgSetOf(id)];return v==null?-1:v}
async function tcgRelease(setId){const S=await tcgSetsLoad().catch(()=>null);if(S&&S.rel[setId])return S.rel[setId];
  const s=await tcgGet('sets/'+encodeURIComponent(setId)).catch(()=>null),d=(s&&s.releaseDate)||'';
  if(S&&d){S.rel[setId]=d;try{localStorage.setItem(TCG_SETS_KEY,JSON.stringify(S))}catch(e){}}return d}

/* ---------- card shape ---------- */
const TCG_SYM={Grass:'G',Fire:'R',Water:'W',Lightning:'L',Psychic:'P',Fighting:'F',Darkness:'D',Metal:'M',Fairy:'Y',Dragon:'N',Colorless:'C'};
/* a card's Pokémon types (basic Energy: the type in its name) */
const tcgTypes=c=>{if((c.types||[]).length)return c.types;if(c.category==='Energy'){const m=String(c.name||'').match(/\b(Grass|Fire|Water|Lightning|Psychic|Fighting|Darkness|Metal|Fairy|Dragon)\b/i);if(m)return [m[1][0].toUpperCase()+m[1].slice(1).toLowerCase()]}return []};
const tcgCost=a=>(a||[]).map(t=>'{'+(TCG_SYM[t]||t)+'}').join('');
function tcgText(c){const L=[];
  (c.abilities||[]).forEach(a=>L.push(`[${a.type||'Ability'}] ${a.name}: ${a.effect||''}`.trim()));
  (c.attacks||[]).forEach(a=>L.push(`${tcgCost(a.cost)} ${a.name}${a.damage!=null&&a.damage!==''?' '+a.damage:''}${a.effect?': '+a.effect:''}`.trim()));
  if(c.effect)L.push(c.effect);
  const w=(c.weaknesses||[]).map(x=>x.type+' '+(x.value||'')).join(', '),r=(c.resistances||[]).map(x=>x.type+' '+(x.value||'')).join(', ');
  if(c.category==='Pokemon'){const t=[w&&'Weakness: '+w,r&&'Resistance: '+r,c.retreat!=null&&'Retreat: '+c.retreat].filter(Boolean).join(' · ');if(t)L.push(t)}
  return L.join('\n')}
function tcgType(c){if(c.category==='Pokemon'){const st={Basic:'Basic',Stage1:'Stage 1',Stage2:'Stage 2'}[c.stage]||c.stage||'';return `Pokémon — ${[st,c.suffix].filter(Boolean).join(' ')}${(c.types||[]).length?' · '+c.types.join('/'):''}`.trim()}
  if(c.category==='Trainer')return 'Trainer'+(c.trainerType?' — '+c.trainerType:'');
  if(c.category==='Energy')return 'Energy'+(c.energyType?' — '+(c.energyType==='Normal'?'Basic':c.energyType):'');return c.category||''}
const tcgImgs=img=>img?{small:img+'/low.webp',normal:img+'/high.webp',large:img+'/high.webp',png:img+'/high.png'}:null;
function tcgPrices(c){const t=(c.pricing&&c.pricing.tcgplayer)||{},m=k=>t[k]&&t[k].marketPrice!=null?String(t[k].marketPrice):(t[k]&&t[k].midPrice!=null?String(t[k].midPrice):null);
  return {usd:m('normal')||m('unlimited')||m('1st-edition'),usd_foil:m('holofoil')||m('unlimited-holofoil')||m('1st-edition-holofoil'),usd_etched:m('reverse-holofoil'),eur:null}}
function tcgFinishes(v){v=v||{};const f=[];if(v.normal||v.firstEdition)f.push('nonfoil');if(v.holo)f.push('foil');if(v.reverse)f.push('etched');return f.length?f:['nonfoil']}
const tcgLeg=b=>b?'legal':'not_legal';
const tcgPrintsUrl=n=>'https://api.scryfall.com/cards/search?order=released&unique=prints&include_extras=true&q='+encodeURIComponent('!"'+n+'"');
async function tcgCard(c){const setId=(c.set&&c.set.id)||tcgSetOf(c.id),S=await tcgSetsLoad().catch(()=>null);
  return {object:'card',id:c.id,oracle_id:'ptcg:'+c.name,name:c.name,lang:'en',layout:'normal',games:['paper'],digital:false,
    set:setId,set_name:(c.set&&c.set.name)||(S&&S.name[setId])||setId,set_type:/p$|promo/i.test(setId)?'promo':'expansion',collector_number:String(c.localId??''),
    released_at:await tcgRelease(setId),image_uris:tcgImgs(c.image),artist:c.illustrator||'',rarity:c.rarity||'',
    finishes:tcgFinishes(c.variants),prices:tcgPrices(c),legalities:{standard:tcgLeg(c.legal&&c.legal.standard),expanded:tcgLeg(c.legal&&c.legal.expanded)},
    type_line:tcgType(c),oracle_text:tcgText(c),mana_cost:'',cmc:0,colors:tcgTypes(c).map(t=>TCG_SYM[t]||t),color_identity:tcgTypes(c).map(t=>TCG_SYM[t]||t),keywords:c.suffix?[c.suffix]:[],
    booster:true,promo:false,full_art:false,frame_effects:[],promo_types:[],border_color:'black',
    prints_search_uri:tcgPrintsUrl(c.name),
    ptcg:{category:c.category,hp:c.hp??null,types:tcgTypes(c),stage:c.stage||'',evolveFrom:c.evolveFrom||'',suffix:c.suffix||'',trainerType:c.trainerType||'',energyType:c.energyType||'',
      setSize:(c.set&&c.set.cardCount&&c.set.cardCount.official)||(S&&S.size&&S.size[setId])||null,regulationMark:c.regulationMark||'',dexId:c.dexId||[],attacks:c.attacks||[],abilities:c.abilities||[],weaknesses:c.weaknesses||[],resistances:c.resistances||[],retreat:c.retreat??null,legal:c.legal||{},rarity:c.rarity||''}}}
/* a card from a list (brief: id, localId, name, image) when the full record isn't needed */
async function tcgBrief(b){const setId=tcgSetOf(b.id),S=await tcgSetsLoad().catch(()=>null);
  return {object:'card',id:b.id,oracle_id:'ptcg:'+b.name,name:b.name,lang:'en',set:setId,set_name:(S&&S.name[setId])||setId,collector_number:String(b.localId??''),
    image_uris:tcgImgs(b.image),games:['paper'],digital:false,finishes:['nonfoil'],type_line:'',oracle_text:'',mana_cost:'',cmc:0,colors:[],color_identity:[],keywords:[],prints_search_uri:tcgPrintsUrl(b.name)}}
const tcgFull=async id=>{const c=await tcgGet('cards/'+encodeURIComponent(id));return c?tcgCard(c):null};

/* ---------- names ---------- */
const tcgNorm=s=>String(s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[’']/g,"'").replace(/\s+/g,' ').trim();
const tcgQ=s=>encodeURIComponent(String(s).replace(/\|/g,' ')); // | means OR in TCGdex filters
/* every paper printing (brief) whose name matches exactly (accents/case ignored), newest set last */
async function tcgPrintings(name){const want=tcgNorm(name);
  let L=await tcgGet('cards?name=eq:'+tcgQ(name)).catch(()=>null);
  if(!L||!L.length)L=await tcgGet('cards?name='+tcgQ(name)).catch(()=>null);
  L=(L||[]).filter(b=>tcgNorm(b.name)===want);
  const S=await tcgSetsLoad().catch(()=>null);if(S){const sk=new Set(S.skip);L=L.filter(b=>!sk.has(tcgSetOf(b.id)))}
  const ord=b=>S&&S.order[tcgSetOf(b.id)]!=null?S.order[tcgSetOf(b.id)]:-1;
  return L.sort((a,b)=>ord(a)-ord(b)||String(a.localId).localeCompare(String(b.localId),undefined,{numeric:true}))}
/* the newest printing that has a picture (else the newest) */
const tcgPickNewest=L=>{for(let i=L.length-1;i>=0;i--)if(L[i].image)return L[i];return L[L.length-1]};
async function tcgNamed(name){const L=await tcgPrintings(name);if(!L.length)return null;return tcgFull(tcgPickNewest(L).id)}
/* names that contain the text (paper only), best matches first */
async function tcgNames(q,max){const S=await tcgSetsLoad().catch(()=>null),sk=new Set(S?S.skip:[]);
  const L=((await tcgGet('cards?name='+tcgQ(q)).catch(()=>null))||[]).filter(b=>!sk.has(tcgSetOf(b.id)));
  const n=tcgNorm(q),seen=new Map();L.forEach(b=>{const k=tcgNorm(b.name);if(!seen.has(k))seen.set(k,b.name)});
  const rank=x=>{const k=tcgNorm(x);return k===n?0:k.startsWith(n)?1:k.split(' ').some(w=>w.startsWith(n))?2:3};
  return [...seen.values()].sort((a,b)=>rank(a)-rank(b)||a.length-b.length||a.localeCompare(b)).slice(0,max||20)}
/* fuzzy: exact → contains → each longer word on its own, closest name wins */
async function tcgFuzzy(q){let c=await tcgNamed(q);if(c)return c;
  let N=await tcgNames(q,5);
  /* nothing contains the text: try each longer word, then shorter starts of it ("pikachuu" → "pikachu"), at most 6 lookups */
  if(!N.length){const words=tcgNorm(q).split(' ').filter(w=>w.length>=4).sort((a,b)=>b.length-a.length),tries=[];
    words.forEach(w=>{tries.push(w);for(let k=w.length-1;k>=Math.max(4,Math.ceil(w.length*0.6));k--)tries.push(w.slice(0,k))});
    for(const w of [...new Set(tries)].slice(0,6)){N=await tcgNames(w,30);if(N.length)break}
    if(N.length){const qq=tcgNorm(q);N=N.map(x=>[x,tcgDist(tcgNorm(x),qq)]).sort((a,b)=>a[1]-b[1]).map(x=>x[0])}}
  return N.length?tcgNamed(N[0]):null}
function tcgDist(a,b){const m=a.length,n=b.length;if(!m)return n;if(!n)return m;let p=Array.from({length:n+1},(_,j)=>j);for(let i=1;i<=m;i++){const c=[i];for(let j=1;j<=n;j++)c[j]=Math.min(p[j]+1,c[j-1]+1,p[j-1]+(a[i-1]===b[j-1]?0:1));p=c}return p[n]}

/* ---------- requests ---------- */
const tcgJson=(o,status)=>new Response(JSON.stringify(o),{status:status||200,headers:{'Content-Type':'application/json'}});
const tcgNotFound=()=>tcgJson({object:'error',code:'not_found',status:404,details:'No card found'},404);
async function tcgSearch(q){q=String(q||'').trim();
  let m=q.match(/^!"(.+)"$/);
  if(m){const L=await tcgPrintings(m[1]);if(!L.length)return tcgNotFound();const data=(await tcgPool(L,6,b=>tcgFull(b.id).catch(()=>null))).filter(Boolean).reverse();return tcgJson({object:'list',total_cards:data.length,has_more:false,data})}
  const sets=[...q.matchAll(/\be:([^\s)]+)/g)].map(x=>x[1]);
  if(sets.length){const out=[];for(const id of [...new Set(sets)]){const s=await tcgGet('sets/'+encodeURIComponent(id)).catch(()=>null);
      if(s&&s.cards)for(const b of s.cards)out.push(await tcgBrief(b))}return out.length?tcgJson({object:'list',total_cards:out.length,has_more:false,data:out}):tcgNotFound()}
  if(/\bo:/.test(q))return tcgNotFound(); // rules-text search isn't offered by TCGdex
  const N=await tcgNames(q.replace(/[!"]/g,''),40);if(!N.length)return tcgNotFound();
  const data=(await tcgPool(N,6,n=>tcgPrintings(n).then(L=>L.length?tcgBrief(tcgPickNewest(L)):null).catch(()=>null))).filter(Boolean);
  return tcgJson({object:'list',total_cards:data.length,has_more:false,data})}
async function tcgCollection(ids){const not_found=[];
  const data=(await tcgPool(ids||[],6,async x=>{let c=null;
    try{if(x.id)c=await tcgFull(x.id);else if(x.set&&x.collector_number!=null)c=await tcgFull(x.set+'-'+x.collector_number);else if(x.name)c=await tcgNamed(x.name)}catch(e){if(e&&e.status)throw e}
    if(!c&&x.name&&(x.id||x.set))c=await tcgNamed(x.name).catch(()=>null);
    if(!c)not_found.push(x);return c})).filter(Boolean);
  return tcgJson({object:'list',not_found,data})}
async function tcgSetsList(){const S=await tcgSetsLoad(),sk=new Set(S.skip);
  return tcgJson({object:'list',has_more:false,data:Object.keys(S.order).filter(id=>!sk.has(id)).sort((a,b)=>S.order[a]-S.order[b]).map(id=>({object:'set',code:id,name:S.name[id],set_type:/p$|promo/i.test(id)?'promo':'expansion',released_at:S.rel[id]||'',digital:false,parent_set_code:''}))})}
/* answers one Scryfall-style request; returns a Response (like fetch) or throws on a network error */
async function tcgFetch(url,opt){const u=new URL(url,'https://api.scryfall.com'),p=u.pathname,qs=u.searchParams;
  try{
    if(p==='/cards/named'){const ex=qs.get('exact'),fz=qs.get('fuzzy');const c=ex!=null?await tcgNamed(ex):fz!=null?await tcgFuzzy(fz):null;return c?tcgJson(c):tcgNotFound()}
    if(p==='/cards/autocomplete'){const q=qs.get('q')||'';return tcgJson({object:'catalog',total_values:0,data:q.length<2?[]:await tcgNames(q,20)})}
    if(p==='/cards/search')return await tcgSearch(qs.get('q'));
    if(p==='/cards/collection'){let ids=[];try{ids=JSON.parse((opt&&opt.body)||'{}').identifiers||[]}catch(e){}return await tcgCollection(ids)}
    if(p==='/sets')return await tcgSetsList();
    const m=p.match(/^\/cards\/([^/]+)$/);if(m&&!['random','search','named','autocomplete'].includes(m[1])){const c=await tcgFull(decodeURIComponent(m[1]));return c?tcgJson(c):tcgNotFound()}
    return tcgNotFound();
  }catch(e){if(e&&e.status)return tcgJson({object:'error',status:e.status},e.status);throw e}}
