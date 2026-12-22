// LastMile Dock v2 : fonctionnement hors réseau
const C='lmd-v2-8';
const CORE=['./','./index.html','../tuto-video-pda.mp4','https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(C).then(c=>Promise.all(CORE.map(u=>c.add(new Request(u,{mode:u.startsWith('http')?'no-cors':'same-origin'})).catch(()=>{}))))) ;self.skipWaiting()});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x.startsWith('lmd-v2-')&&x!==C).map(x=>caches.delete(x)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{const r=e.request;if(r.method!=='GET')return;const u=new URL(r.url);
  // adresses et itinéraires : toujours le réseau (l'appli a déjà un repli si ça échoue)
  if(/geopf\.fr|project-osrm\.org|supabase\.co/.test(u.host))return;
  // réglages et synchro : le réseau d'abord, la copie si hors réseau
  if(u.origin===location.origin&&/\/(config|sync)\.js$|\/lib\//.test(u.pathname)){e.respondWith(fetch(r).then(res=>{const cp=res.clone();caches.open(C).then(c=>c.put(r,cp));return res}).catch(()=>caches.match(r)));return}
  if(r.mode==='navigate'||u.pathname.endsWith('/v2/')||u.pathname.endsWith('/v2/index.html')){
    e.respondWith(Promise.race([fetch(r),new Promise((_,ko)=>setTimeout(()=>ko(new Error('lent')),4000))]).then(res=>{const cp=res.clone();caches.open(C).then(c=>c.put('./index.html',cp));return res}).catch(()=>caches.match('./index.html')));return}
  if(r.headers.has('range'))return;
  e.respondWith(caches.match(r).then(m=>m||fetch(r).then(res=>{if(res.ok||res.type==='opaque'){const cp=res.clone();caches.open(C).then(c=>c.put(r,cp))}return res})));
});
