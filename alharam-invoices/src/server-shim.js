/* Server build only: gives the app the same window.claude.use("db"|"user"|"downloads"|"assets") interface it had on
   claude.ai, backed by the self-hosted server's REST API. Reads come from a local cache that is filled once and
   kept current by polling /api/changes; writes go to the server first. AI, voice and connectors are not offered. */
(function(){
  window.__SERVER__ = true;
  const H = {"Content-Type":"application/json","X-Requested-With":"alharam"};
  async function api(method, url, body){
    let r; try{ r = await fetch(url,{method,headers:H,credentials:"same-origin",body:body===undefined?undefined:JSON.stringify(body)}); }
    catch(e){ const x=new Error("تعذر الاتصال بالسيرفر"); x.code="unavailable"; throw x; }
    let j=null; try{ j=await r.json(); }catch(e){}
    if(!r.ok){ const x=new Error((j&&j.message)||("HTTP "+r.status)); x.code=(j&&j.code)||(r.status===401?"unauthenticated":r.status>=500?"unavailable":"invalid_argument"); x.status=r.status; throw x; }
    return j;
  }
  window.SRV_API = api;
  const clone = v => v==null ? v : JSON.parse(JSON.stringify(v));
  const store = new Map();               // collection -> Map(id -> data)
  const listeners = new Set();           // {col, id?, fn, q?}
  let seq = 0, ready = null, timer = null;
  const colMap = c => { if(!store.has(c)) store.set(c,new Map()); return store.get(c); };
  function load(){
    if(!ready) ready = api("GET","/api/all").then(j=>{ for(const d of j.docs) colMap(d.c).set(d.id,d.d); seq=j.seq; poll(); }).catch(e=>{ ready=null; throw e; });
    return ready;
  }
  function poll(){
    clearTimeout(timer);
    timer = setTimeout(async()=>{
      try{ const j=await api("GET","/api/changes?since="+seq); const cols=new Set();
        for(const d of j.docs){ if(d.c!=="audit"){ const m=colMap(d.c); if(d.x) m.delete(d.id); else m.set(d.id,d.d); } cols.add(d.c); }
        seq=j.seq; cols.forEach(notify);
      }catch(e){ if(e.code==="unauthenticated"){ location.reload(); return; } }
      poll();
    }, document.hidden ? 20000 : 4000);
  }
  document.addEventListener("visibilitychange",()=>{ if(!document.hidden && ready) poll(); });
  const docSnap = (id, d) => ({id, exists:d!=null, data:()=>clone(d), metadata:{fromCache:false}});
  function querySnap(q){
    let rows=[...colMap(q.col).entries()].map(([id,d])=>({id,d}));
    for(const [f,op,v] of q.where) rows=rows.filter(r=>{ const x=r.d[f]; return op==="=="||op==="eq"?x===v:op==="!="?x!==v:op===">"?x>v:op===">="?x>=v:op==="<"?x<v:op==="<="?x<=v:op==="in"?(v||[]).includes(x):true; });
    if(q.order){ const [f,dir]=q.order, s=dir==="desc"?-1:1; rows.sort((a,b)=>{ const x=a.d[f]??"", y=b.d[f]??""; return (x<y?-1:x>y?1:0)*s; }); }
    if(q.limit) rows=rows.slice(0,q.limit);
    const docs=rows.map(r=>docSnap(r.id,r.d));
    return {docs, size:docs.length, empty:!docs.length, metadata:{fromCache:false}, forEach:f=>docs.forEach(f)};
  }
  function notify(col){ for(const l of listeners){ if(l.col!==col) continue; try{ l.fn(l.id!=null ? docSnap(l.id, colMap(col).get(l.id)) : querySnap(l.q)); }catch(e){ console.error(e); } } }
  function listen(entry, err){
    listeners.add(entry);
    load().then(()=>{ if(listeners.has(entry)) entry.fn(entry.id!=null ? docSnap(entry.id, colMap(entry.col).get(entry.id)) : querySnap(entry.q)); }).catch(e=>err&&err(e));
    return ()=>listeners.delete(entry);
  }
  const autoId = () => "x"+Date.now().toString(36)+Math.random().toString(36).slice(2,8);
  function docRef(col, id){
    return {
      id, path: col+"/"+id,
      async get(){ const j=await api("GET",`/api/doc/${col}/${encodeURIComponent(id)}`); if(j.exists) colMap(col).set(id,j.d); return docSnap(id, j.exists?j.d:null); },
      async set(data){ const j=await api("PUT",`/api/doc/${col}/${encodeURIComponent(id)}`,{data}); colMap(col).set(id,j.d); notify(col); },
      async update(patch){ const cur=colMap(col).get(id)||{}; return this.set({...cur,...patch}); },
      async delete(){ await api("DELETE",`/api/doc/${col}/${encodeURIComponent(id)}`); colMap(col).delete(id); notify(col); },
      onSnapshot(fn, err){ return listen({col,id,fn}, err); },
      async acquire(o){ const j=await api("POST",`/api/lease/${col}/${id}`,{holder:(o&&o.holder)||"",ttlMs:(o&&o.ttlMs)||6000}); return {acquired:!!j.acquired}; }
    };
  }
  function query(col, q){
    q = q || {col, where:[], order:null, limit:0};
    return {
      where:(f,op,v)=>query(col,{...q,where:[...q.where,[f,op,v]]}),
      orderBy:(f,dir)=>query(col,{...q,order:[f,dir||"asc"]}),
      limit:n=>query(col,{...q,limit:n}),
      onSnapshot(fn, err){ return listen({col,fn,q}, err); },
      async get(){
        if(col==="audit"){ const p=new URLSearchParams(); if(q.order){ p.set("order",q.order[0]); p.set("dir",q.order[1]); } if(q.limit) p.set("limit",q.limit);
          const j=await api("GET",`/api/q/${col}?`+p); const docs=j.docs.map(r=>docSnap(r.id,r.d)); return {docs,size:docs.length,empty:!docs.length,metadata:{fromCache:false}}; }
        await load(); return querySnap(q);
      },
      doc:(id)=>docRef(col, id==null?autoId():id),
      async add(data){ const j=await api("POST",`/api/doc/${col}`,{data}); if(col!=="audit"){ colMap(col).set(j.id,j.d); notify(col); } return docRef(col,j.id); }
    };
  }
  const db = { collection:c=>query(c), doc:p=>{ const [c,id]=String(p).split("/"); return docRef(c,id); } };
  let me = null;
  const user = {
    async id(){ return me&&me.u; }, async me(){ return {id:me&&me.u, name:me&&me.name}; },
    async can(){ return true; }, async canEdit(){ return !!me&&me.role==="admin"; }, isOwner(){ return !!me&&me.role==="admin"; },
    async profiles(ids){ const o={}; (ids||[]).forEach(i=>o[i]={name:String(i)}); return o; }, async search(){ return []; }
  };
  window.SRV_SET_ME = m => { me = m; };
  const downloads = { async save({filename,data}){ const blob=data instanceof Blob?data:new Blob([data]); const a=document.createElement("a"); a.href=URL.createObjectURL(blob); a.download=filename; document.body.appendChild(a); a.click(); setTimeout(()=>{ URL.revokeObjectURL(a.href); a.remove(); },3000); } };
  const assets = {
    async upload(blob, o){ const r=await fetch("/api/assets",{method:"POST",headers:{"Content-Type":(o&&o.type)||blob.type||"image/jpeg","X-Requested-With":"alharam"},credentials:"same-origin",body:blob}); const j=await r.json(); if(!r.ok){ const e=new Error(j.message); e.code=r.status===413?"too_large":j.code; throw e; } return j; },
    async list(){ return {assets:[],usage:{}}; }, async delete(){ }
  };
  const caps = {db, user, downloads, assets};
  window.claude = { use: async name => caps[name] || null };
  if("serviceWorker" in navigator) window.addEventListener("load",()=>navigator.serviceWorker.register("/sw.js").catch(()=>{}));
})();
