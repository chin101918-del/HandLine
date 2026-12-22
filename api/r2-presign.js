// Vercel Serverless Function: issues short-lived Cloudflare R2 presigned URLs.
// Zero dependencies (Node built-in crypto only). Keys are built on the server and locked to the caller's user id.
//
// POST /api/r2-presign   Authorization: Bearer <Supabase access token>
//   { op: 'put' | 'get' | 'delete', kind: 'glyphs'|'ttf'|'thumb'|'pdf', id: '<project or document id>', ext?: 'webp'|'png'|'jpg' }
//   { op: 'get_batch', items: [{ kind, id, ext? }, ...] }          (max 100)
// -> put/get/delete: { url, key, expires }      get_batch: { items: [{ kind, id, url|null, key }] }
const crypto = require('crypto');

const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://mnapprclxzbnylwjyrns.supabase.co').replace(/\/+$/, '');
const SUPABASE_ANON = process.env.SUPABASE_ANON_KEY || 'sb_publishable_PQ7f3J0CCFm5MGyiP-F5sQ_pZkMmqBM'; // public key, same as in index.html

const TTL = { put: 300, get: 900, delete: 300 };
const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const UID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BYTES = { glyphs: 5e6, ttf: 3e6, thumb: 1e6, pdf: 26214400 };
const ALLOWED_ORIGINS = (process.env.R2_ALLOWED_ORIGINS || 'https://linelux.app,https://www.linelux.app,https://linelux.vercel.app').split(',').map(s => s.trim()).filter(Boolean);

function sha256hex(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function hmac(key, s) { return crypto.createHmac('sha256', key).update(s).digest(); }
function rfc3986(s) { return encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()); }

function buildKey(userId, kind, id, ext) {
  if (!UID_RE.test(userId)) return null;
  if (!ID_RE.test(String(id || ''))) return null;
  switch (kind) {
    case 'glyphs': return `projects/${userId}/${id}/glyphs.json.gz`;
    case 'ttf': return `projects/${userId}/${id}/font.ttf`;
    case 'thumb': {
      const e = ['webp', 'png', 'jpg'].includes(ext) ? ext : 'webp';
      return `documents/${userId}/${id}/thumb.${e}`;
    }
    case 'pdf': return `documents/${userId}/${id}/source.pdf`;
    default: return null;
  }
}

// size (uploads): signed into the URL, so R2 refuses a body of any other length
function presign(method, key, expires, size) {
  const accountId = process.env.R2_ACCOUNT_ID;
  const bucket = process.env.R2_BUCKET_NAME;
  const accessKey = process.env.R2_ACCESS_KEY_ID;
  const secretKey = process.env.R2_SECRET_ACCESS_KEY;
  if (!bucket || !accessKey || !secretKey || (!accountId && !process.env.R2_ENDPOINT)) throw new Error('R2 env vars missing');
  const endpoint = new URL(process.env.R2_ENDPOINT || `https://${accountId}.r2.cloudflarestorage.com`).origin; // drops a trailing /bucket if it was pasted
  const host = new URL(endpoint).host;

  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, ''); // 20260101T000000Z
  const date = amzDate.slice(0, 8);
  const scope = `${date}/auto/s3/aws4_request`;
  const path = '/' + [bucket, ...key.split('/')].map(rfc3986).join('/');
  const query = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKey}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': size ? 'content-length;host' : 'host'
  };
  const canonicalQuery = Object.keys(query).sort().map(k => `${rfc3986(k)}=${rfc3986(query[k])}`).join('&');
  const canonicalRequest = [method, path, canonicalQuery, `${size ? `content-length:${size}\n` : ''}host:${host}\n`, size ? 'content-length;host' : 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  const kDate = hmac('AWS4' + secretKey, date);
  const kRegion = hmac(kDate, 'auto');
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return `${endpoint}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

async function verifyUser(req) {
  const h = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (!m) return null;
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SUPABASE_ANON, Authorization: `Bearer ${m[1]}` } });
    if (!r.ok) return null;
    const u = await r.json();
    return u && u.id && UID_RE.test(u.id) ? { id: u.id, token: m[1] } : null;
  } catch (_) { return null; }
}

// per-account limits live in the database (r2_allow_put). true / false, or null when it cannot be checked right now
async function allowPut(user, kind, id) {
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/r2_allow_put`, {
      method: 'POST', headers: { apikey: SUPABASE_ANON, Authorization: `Bearer ${user.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_kind: kind, p_id: String(id) })
    });
    if (r.status === 404) return true;   // SQL not installed yet
    return r.ok ? (await r.json()) === true : null;
  } catch (_) { return null; }
}

function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  }
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch (_) { return {}; } }
  const chunks = [];
  for await (const c of req) { chunks.push(c); if (chunks.reduce((n, b) => n + b.length, 0) > 65536) break; }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (_) { return {}; }
}

module.exports = async function handler(req, res) {
  setCors(req, res);
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  if (req.method !== 'POST') { res.statusCode = 405; return res.end(JSON.stringify({ error: 'method_not_allowed' })); }
  const send = (code, obj) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); };

  const user = await verifyUser(req);
  if (!user) return send(401, { error: 'unauthorized' });

  const body = await readBody(req);
  const op = body.op;
  try {
    if (op === 'get_batch') {
      const list = Array.isArray(body.items) ? body.items.slice(0, 100) : [];
      const items = list.map(it => {
        const key = buildKey(user.id, it && it.kind, it && it.id, it && it.ext);
        return { kind: it && it.kind, id: it && it.id, key, url: key ? presign('GET', key, TTL.get) : null };
      });
      return send(200, { items, expires: TTL.get });
    }
    if (op !== 'put' && op !== 'get' && op !== 'delete') return send(400, { error: 'bad_op' });
    const key = buildKey(user.id, body.kind, body.id, body.ext);
    if (!key) return send(400, { error: 'bad_key' });
    let size;
    if (op === 'put') {
      if (body.size !== undefined) {
        size = Number(body.size);
        if (!Number.isInteger(size) || size < 1 || size > MAX_BYTES[body.kind]) return send(413, { error: 'too_large' });
      }
      const ok = await allowPut(user, body.kind, body.id);
      if (ok === null) return send(503, { error: 'try_again' });
      if (!ok) return send(403, { error: 'quota' });
    }
    const method = op === 'put' ? 'PUT' : op === 'delete' ? 'DELETE' : 'GET';
    return send(200, { url: presign(method, key, TTL[op], size), key, expires: TTL[op] });
  } catch (e) {
    return send(500, { error: 'presign_failed' });
  }
};
