// Tiny static server for the bonfire page: node server.js [--port=4800]
const http = require('http'), fs = require('fs'), path = require('path');
// local only: KART_* settings for paid tournaments (api/_chain.js) come from .env; Vercel has its own env settings
try { for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) { const m = line.match(/^\s*(KART_[A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2]; } } catch {}
const port = +((process.argv.find(a => a.startsWith('--port=')) || '').split('=')[1] || 4800);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webm': 'video/webm' };
http.createServer((req, res) => {
  // same handler Vercel runs for /api/avatar, so local dev matches production
  if (req.url.split('?')[0] === '/api/avatar') return require('./api/avatar.js')(req, res);
  if (req.url.split('?')[0] === '/api/scores') return require('./api/scores.js')(req, res);
  if (req.url.split('?')[0] === '/api/ice') return require('./api/ice.js')(req, res);
  if (req.url.split('?')[0] === '/api/rooms') return require('./api/rooms.js')(req, res);
  if (req.url.split('?')[0] === '/api/portfolio') return require('./api/portfolio.js')(req, res);
  if (req.url.split('?')[0] === '/api/pfauth') return require('./api/pfauth.js')(req, res);
  if (req.url.split('?')[0] === '/api/gt') return require('./api/gt.js')(req, res);
  { const m = req.url.match(/^\/api\/nft\/(\d+)$/); if (m) { req.url = '/api/nft?id=' + m[1]; } }
  { const m = req.url.match(/^\/api\/kart\/(\d+)$/); if (m) { req.url = '/api/nft?kart=' + m[1]; } }
  if (req.url.split('?')[0] === '/api/nft') return require('./api/nft.js')(req, res);
  { const m = req.url.match(/^\/e\/([A-Za-z0-9]+)\/[\w.-]+\.png$/); if (m) req.url = '/api/events?card=' + m[1]; }
  { const m = req.url.match(/^\/e\/([A-Za-z0-9]+)$/); if (m) req.url = '/api/events?share=' + m[1]; }
  { const m = req.url.match(/^\/s\/([\w.]+)$/); if (m) req.url = '/api/events?ss=' + m[1]; }
  if (req.url.split('?')[0] === '/api/runner') return require('./api/runner.js')(req, res);
  if (req.url.split('?')[0] === '/api/events') return require('./api/events.js')(req, res);
  if (req.url.split('?')[0] === '/api/memewars') return require('./api/memewars.js')(req, res);
  // local only (Vercel never runs server.js): the kart-sim harness saves map + recorded-run fixtures from the browser
  const fx = req.method === 'POST' && req.url.match(/^\/__kartsim\/fixture\/([a-z0-9-]{1,40})$/);
  if (fx) { let b = ''; req.on('data', c => { b += c; if (b.length > 20e6) req.destroy(); }); req.on('end', () => { const dir = path.join(__dirname, 'tools', 'kartsim', 'fixtures'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, fx[1] + '.json'), b); res.writeHead(200); res.end('ok'); }); return; }
  if (req.url.split('?')[0] === '/wolves/list.json') {
    // which sticker files exist, so the page doesn't probe for missing numbers
    const files = fs.readdirSync(path.join(__dirname, 'wolves')).filter(f => /^\d+\.(webm|webp|png)$/.test(f));
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(files));
  }
  let u = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+$/, '/index.html');
  if (!path.extname(u)) u += '.html'; // clean URLs like Vercel: /bonfire -> bonfire.html
  const p = path.join(__dirname, u);
  if (!p.startsWith(__dirname)) { res.writeHead(403); return res.end(); }
  fs.readFile(p, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': types[path.extname(p)] || 'application/octet-stream' });
    res.end(buf);
  });
}).listen(port, '127.0.0.1', () => console.log(`bonfire on http://127.0.0.1:${port}`));
