// Vercel Routing Middleware: Degenz Kart (and its Sepolia test page) sits behind a password while paid
// tournaments are tested. Browsers show their own sign-in box (HTTP Basic auth) and remember it for the session.
// Only a SHA-256 of "user:password" is kept here.
export const config = { matcher: ['/race', '/race.html', '/memewars', '/memewars.html', '/kart-sepolia', '/kart-sepolia.html', '/e/:id'] };

const LOCK = 'f5fff5d3bec2a4e533d2e1f253b5656d833e5bd1c1c9bff325bea2966c51e735';

export default async function middleware(request) {
  const h = request.headers.get('authorization') || '';
  if (h.startsWith('Basic ')) {
    let pair = ''; try { pair = atob(h.slice(6)); } catch {}
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pair));
    const hex = [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
    if (hex === LOCK) return new Response(null, { headers: { 'x-middleware-next': '1' } }); // carry on to the page
  }
  return new Response('Degenz Kart is locked for testing.', { status: 401, headers: { 'www-authenticate': 'Basic realm="Degenz Kart", charset="UTF-8"', 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
}
