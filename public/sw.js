const CACHE='ladygo-app-shell-v15';
const SHELL=['/','/index.html','/manifest.webmanifest','/favicon.svg','/icon.png','/download.html','/privacy.html'];
self.addEventListener('install',event=>{
  event.waitUntil(caches.open(CACHE).then(cache=>cache.addAll(SHELL)).catch(()=>undefined));
  self.skipWaiting();
});
self.addEventListener('activate',event=>{
  event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(key=>key!==CACHE).map(key=>caches.delete(key)))));
  self.clients.claim();
});
self.addEventListener('fetch',event=>{
  const request=event.request;
  if(request.method!=='GET')return;
  const url=new URL(request.url);
  if(url.origin!==self.location.origin)return;
  if(url.pathname.startsWith('/supabase/')||url.pathname.startsWith('/rest/')||url.pathname.startsWith('/functions/'))return;
  if(request.mode==='navigate'){
    event.respondWith(fetch(request).then(response=>{
      if(response.ok){const copy=response.clone();caches.open(CACHE).then(cache=>cache.put('/index.html',copy));}
      return response;
    }).catch(()=>caches.match('/index.html')));
    return;
  }
  if(['script','style','image','font'].includes(request.destination)){
    event.respondWith(caches.open(CACHE).then(async cache=>{
      try{
        const response=await fetch(request);
        if(response.ok)await cache.put(request,response.clone());
        return response;
      }catch(error){
        const cached=await cache.match(request);
        if(cached)return cached;
        throw error;
      }
    }));
  }
});
self.addEventListener('push',event=>{
  let payload={};try{payload=event.data?event.data.json():{};}catch(_){payload={body:event.data?.text?.()||''};}
  event.waitUntil(self.registration.showNotification(payload.title||'LadyGo',{body:payload.body||'Появилось обновление по вашей поездке.',icon:'/icon.png',badge:'/icon.png',data:payload.data||{}}));
});
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  event.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(windows=>{
    const existing=windows.find(client=>new URL(client.url).origin===self.location.origin);
    return existing?existing.focus():clients.openWindow('/');
  }));
});
