// Read-it server: fetches an article, pulls out the readable part with Mozilla's
// Readability (the engine behind Firefox Reader View), cleans it, and relays its
// pictures so they show even on sites that block hot-linking.
import express from 'express';
import { JSDOM, VirtualConsole } from 'jsdom';
import { Readability } from '@mozilla/readability';
import createDOMPurify from 'dompurify';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const ACCESS_KEY = process.env.READIT_KEY || '';          // optional: set to keep strangers from using your server
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const MAX_PAGE = 8 * 1024 * 1024, MAX_IMG = 15 * 1024 * 1024;
const ALLOW_PRIVATE = process.env.READIT_ALLOW_PRIVATE === '1'; // only for local testing

const app = express();
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

/* ---------- safety: only fetch public web addresses ---------- */
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
           (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return privateIp(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb');
}
async function checkUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('That doesn\u2019t look like a link.'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only web links (http or https) can be read.');
  if (ALLOW_PRIVATE) return u;
  const addrs = net.isIP(u.hostname) ? [{ address: u.hostname }] : await dns.lookup(u.hostname, { all: true }).catch(() => { throw new Error('Couldn\u2019t find that website.'); });
  if (!addrs.length || addrs.some(a => privateIp(a.address))) throw new Error('That address isn\u2019t a public website.');
  return u;
}
// follow redirects ourselves so every hop gets the same check
async function safeFetch(raw, opts = {}, hops = 0) {
  const u = await checkUrl(raw);
  const res = await fetch(u, { ...opts, redirect: 'manual', signal: AbortSignal.timeout(opts.timeout || 20000) });
  if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
    if (hops > 6) throw new Error('That link redirects too many times.');
    return safeFetch(new URL(res.headers.get('location'), u).href, opts, hops + 1);
  }
  return { res, url: u.href };
}
async function readCapped(res, cap) {
  const reader = res.body.getReader(); const chunks = []; let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length; if (n > cap) { reader.cancel(); throw new Error('That page is too large to read.'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
function keyOk(req, res) {
  if (!ACCESS_KEY || req.get('x-readit-key') === ACCESS_KEY || req.query.k === ACCESS_KEY) return true;
  res.status(401).json({ error: 'key', message: 'This Read-it needs its access key.' });
  return false;
}

/* ---------- article extraction ---------- */
function decode(buf, contentType) {
  let cs = /charset=([\w-]+)/i.exec(contentType || '')?.[1];
  if (!cs) cs = /<meta[^>]+charset=["']?([\w-]+)/i.exec(buf.subarray(0, 4096).toString('latin1'))?.[1];
  try { return new TextDecoder(cs || 'utf-8').decode(buf); } catch { return new TextDecoder('utf-8').decode(buf); }
}
const pickSrcset = s => {
  if (!s) return '';
  let best = '', bw = -1;
  for (const part of s.split(/,\s+(?=\S)/)) {
    const [u, d] = part.trim().split(/\s+/);
    const w = d ? parseFloat(d) * (d.endsWith('x') ? 1000 : 1) : 1;
    if (u && w > bw && w <= 2400) { best = u; bw = w; }
  }
  return best;
};
function fixLazyImages(doc) {
  // pictures hidden in <noscript> (common on news sites and Medium)
  for (const ns of doc.querySelectorAll('noscript')) {
    const inner = ns.querySelector('img');          // parsed as real elements when scripts are off
    if (inner) {
      const prev = ns.previousElementSibling;
      if (!(prev && prev.tagName === 'IMG' && prev.getAttribute('src') && !/^data:/.test(prev.getAttribute('src')))) ns.replaceWith(inner);
      else ns.remove();
      continue;
    }
    if (/<img/i.test(ns.textContent)) {
      const tmp = doc.createElement('div'); tmp.innerHTML = ns.textContent;
      const img = tmp.querySelector('img');
      const prev = ns.previousElementSibling;
      if (img && !(prev && prev.tagName === 'IMG' && prev.getAttribute('src') && !/^data:/.test(prev.getAttribute('src')))) ns.replaceWith(img);
    }
  }
  for (const img of doc.querySelectorAll('img')) {
    const src = img.getAttribute('src') || '';
    const lazy = img.getAttribute('data-src') || img.getAttribute('data-lazy-src') || img.getAttribute('data-original') || img.getAttribute('data-url') || img.getAttribute('data-hi-res-src') ||
                 pickSrcset(img.getAttribute('data-srcset') || img.getAttribute('data-lazy-srcset'));
    if (lazy && (!src || /^data:|blank|placeholder|spacer|1x1|pixel/i.test(src))) img.setAttribute('src', lazy);
    const best = pickSrcset(img.getAttribute('srcset'));
    if (best && (!img.getAttribute('src') || /^data:/.test(img.getAttribute('src')))) img.setAttribute('src', best);
    else if (best) img.setAttribute('data-best', best);
  }
  for (const pic of doc.querySelectorAll('picture')) {
    const img = pic.querySelector('img');
    const s = [...pic.querySelectorAll('source')].map(x => pickSrcset(x.getAttribute('srcset') || x.getAttribute('data-srcset'))).find(Boolean);
    if (img && s && (!img.getAttribute('src') || /^data:/.test(img.getAttribute('src')))) img.setAttribute('src', s);
  }
}
function meta(doc, ...names) {
  for (const n of names) {
    const el = doc.querySelector(`meta[property="${n}"],meta[name="${n}"]`);
    if (el?.content) return el.content.trim();
  }
  return '';
}

app.get('/api/article', async (req, res) => {
  if (!keyOk(req, res)) return;
  const target = String(req.query.url || '').trim();
  try {
    const { res: page, url } = await safeFetch(target, {
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8', 'accept-language': 'en-US,en;q=0.9' }
    });
    if (page.status === 401 || page.status === 403 || page.status === 429)
      throw new Error('That website wouldn\u2019t let Read-it in. Some sites block reading apps or need a subscription.');
    if (!page.ok) throw new Error(`The website answered with an error (${page.status}).`);
    const type = page.headers.get('content-type') || '';
    if (!/html|xml/i.test(type)) throw new Error('That link isn\u2019t a web page Read-it can format (it may be a PDF or a file).');
    const html = decode(await readCapped(page, MAX_PAGE), type);

    const vc = new VirtualConsole();           // keep the site's broken CSS from filling the logs
    const dom = new JSDOM(html, { url, virtualConsole: vc });
    const doc = dom.window.document;
    fixLazyImages(doc);
    const leadImage = meta(doc, 'og:image', 'twitter:image', 'twitter:image:src');
    const published = meta(doc, 'article:published_time', 'og:published_time', 'date', 'pubdate', 'parsely-pub-date');
    const site = meta(doc, 'og:site_name', 'application-name') || new URL(url).hostname.replace(/^www\./, '');
    const art = new Readability(doc, { charThreshold: 300, keepClasses: false }).parse();
    if (!art || !art.content || (art.textContent || '').trim().length < 200)
      throw new Error('Read-it couldn\u2019t find an article on that page.');

    // clean the article and send every picture through our relay
    const clean = new JSDOM('').window;
    const purify = createDOMPurify(clean);
    purify.addHook('afterSanitizeAttributes', node => {
      if (node.tagName === 'A') { node.setAttribute('target', '_blank'); node.setAttribute('rel', 'noopener noreferrer'); const h = node.getAttribute('href') || ''; if (!/^https?:/i.test(h)) node.removeAttribute('href'); }
      if (node.tagName === 'IMG') {
        const s = node.getAttribute('data-best') || node.getAttribute('src') || '';
        node.removeAttribute('data-best'); node.removeAttribute('srcset'); node.removeAttribute('width'); node.removeAttribute('height');
        if (/^https?:/i.test(s)) { node.setAttribute('src', '/img?u=' + encodeURIComponent(s) + '&r=' + encodeURIComponent(url)); node.setAttribute('loading', 'lazy'); node.setAttribute('decoding', 'async'); }
        else node.remove();
      }
    });
    // drop a leftover "By so-and-so" line at the top, since the byline is shown above
    { const byl = (art.byline || '').replace(/^by\s+/i, '').trim().toLowerCase();
      if (byl) { const tmp = new JSDOM('<div>' + art.content + '</div>').window.document;
        const el = [...tmp.querySelectorAll('p,div,span,address')].find(e => e.textContent.trim() && e.textContent.trim().length < 200 && !e.querySelector('p,div'));
        const txt = (el?.textContent || '').trim().toLowerCase().replace(/^by\s+/, '');
        if (el && txt.length < 120 && txt.startsWith(byl)) { el.remove(); art.content = tmp.body.firstChild.innerHTML; } } }
    let content = purify.sanitize(art.content, {
      ALLOWED_TAGS: ['p','br','hr','h1','h2','h3','h4','h5','h6','ul','ol','li','blockquote','pre','code','em','strong','i','b','u','s','sub','sup','small','mark','a','img','figure','figcaption','table','thead','tbody','tr','th','td','caption','dl','dt','dd','abbr','cite','q','time','span','div','section','article','aside','details','summary'],
      ALLOWED_ATTR: ['href','src','alt','title','target','rel','loading','decoding','data-best','colspan','rowspan','datetime'],
      ALLOW_DATA_ATTR: false,
    });
    // drop a duplicate of the lead picture at the very top of the article
    const leadSrc = leadImage ? new URL(leadImage, url).href : '';
    const leadKey = leadSrc.split('?')[0].replace(/^https?:/, '');
    const imgs = [...content.matchAll(/<img[^>]+src="\/img\?u=([^&"]+)/g)].map(m => decodeURIComponent(m[1]).split('?')[0].replace(/^https?:/, ''));
    const sameName = u => u.split('/').pop().replace(/[-_]\d+x\d+|[-_](small|medium|large|\d+w)/gi, '') === leadKey.split('/').pop().replace(/[-_]\d+x\d+|[-_](small|medium|large|\d+w)/gi, '');
    const showLead = leadSrc && !imgs.some(u => u === leadKey || sameName(u));

    const words = (art.textContent.match(/\S+/g) || []).length;
    res.set('cache-control', 'private, max-age=600').json({
      url, site: art.siteName || site, title: art.title || meta(doc, 'og:title') || 'Untitled',
      byline: art.byline || meta(doc, 'author', 'article:author'), excerpt: art.excerpt || '',
      published, words, minutes: Math.max(1, Math.round(words / 230)),
      lead: showLead && /^https?:/.test(leadSrc) ? '/img?u=' + encodeURIComponent(leadSrc) + '&r=' + encodeURIComponent(url) : '',
      lang: art.lang || doc.documentElement.lang || '', dir: art.dir || '',
      content,
    });
  } catch (e) {
    const msg = e.name === 'TimeoutError' || e.name === 'AbortError' ? 'That website took too long to answer.' :
                e.cause?.code === 'ENOTFOUND' ? 'Couldn\u2019t find that website.' : (e.message || 'Something went wrong.');
    res.status(400).json({ error: 'fetch', message: msg });
  }
});

/* ---------- picture relay ---------- */
app.get('/img', async (req, res) => {
  if (!keyOk(req, res)) return;
  try {
    const src = String(req.query.u || ''), ref = String(req.query.r || '');
    let origin = ''; try { origin = new URL(ref).origin + '/'; } catch {}
    const { res: img } = await safeFetch(src, { headers: { 'user-agent': UA, accept: 'image/avif,image/webp,image/*,*/*;q=0.8', ...(origin ? { referer: origin } : {}) }, timeout: 15000 });
    const type = img.headers.get('content-type') || '';
    if (!img.ok || !/^image\//i.test(type)) return res.status(404).end();
    const buf = await readCapped(img, MAX_IMG);
    res.set({ 'content-type': type, 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" }).send(buf);
  } catch { res.status(404).end(); }
});

app.get('/healthz', (req, res) => res.send('ok'));
app.listen(PORT, () => console.log(`Read-it is running on port ${PORT}`));
