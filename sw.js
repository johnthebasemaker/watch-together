// Lets the <video> player read the friend's movie as if it were a normal web address.
// The player asks for stream/..., the page fetches those bytes from the friend, this hands them back.
addEventListener('install', () => skipWaiting());
addEventListener('activate', e => e.waitUntil(clients.claim()));
addEventListener('message', e => { if (e.data === 'claim') e.waitUntil(clients.claim()); });

addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  // Only for the video player: bytes from another person must never open as a web page.
  if (u.origin !== location.origin || !u.pathname.includes('/stream/') || e.request.destination !== 'video') return;
  e.respondWith(read(e));
});

async function read(e) {
  const page = await clients.get(e.clientId);
  if (!page) return new Response(null, { status: 404 });
  const [, from = 0, to] = /^bytes=(\d+)-(\d*)/.exec(e.request.headers.get('range') || '') || [], start = +from;
  const { port1, port2 } = new MessageChannel();
  const r = await new Promise(done => { port1.onmessage = m => done(m.data); page.postMessage({ start }, [port2]); });
  if (!r) return new Response(null, { status: 404 });
  if (to) r.bytes = r.bytes.slice(0, +to - start + 1); // Safari first asks for 2 bytes and refuses to play when it gets more
  return new Response(r.bytes, { status: 206, headers: {
    'Content-Type': r.type,
    'Content-Length': r.bytes.byteLength,
    'Content-Range': `bytes ${start}-${start + r.bytes.byteLength - 1}/${r.size}`,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  } });
}
