// Bundled in the APK only. The window owns the server session and encrypted
// cache. This worker only passes WebView's range requests and media streams.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

async function streamVideo(event, path) {
  const client = event.clientId && await self.clients.get(event.clientId);
  if (!client || client.type !== 'window' || new URL(client.url).origin !== self.location.origin) {
    return Response.error();
  }
  const range = event.request.headers.get('range');
  const { port1, port2 } = new MessageChannel();
  return new Promise(resolve => {
    const finish = result => {
      clearTimeout(timer);
      port1.close();
      resolve(result);
    };
    const failed = () => finish(Response.error());
    const timer = setTimeout(failed, 60000);
    port1.onmessageerror = failed;
    port1.onmessage = ({ data }) => {
      if (!data?.body || (data.status !== 200 && data.status !== 206)) return failed();
      try {
        finish(new Response(data.body, { status: data.status, headers: data.headers }));
      } catch {
        failed();
      }
    };
    client.postMessage({ type: 'edgechat:video-range', path, range }, [port2]);
  });
}

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/__edgechat_video__/')) return;
  // Never handle shell navigation, scripts, API requests or remote URLs.
  const media = event.request.method === 'GET' && event.request.destination === 'video'
    && !url.search && /^\/__edgechat_video__\/[a-f0-9]{32}$/.test(url.pathname);
  event.respondWith(media ? streamVideo(event, url.pathname) : Response.error());
});
