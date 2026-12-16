/**
 * Standalone Web Dashboard Server for Expired Products & Warranty Reports
 * Built with pure Node.js (Zero external dependencies required!)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { extractAllExpiredProducts, toCSV, mergeReportRecords } = require('./generate_report');

// Load environment variables
function loadEnv() {
  try {
    const envPath = path.join(__dirname, '.env');
    if (fs.existsSync(envPath)) {
      const envLines = fs.readFileSync(envPath, 'utf8').split('\n');
      for (const line of envLines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const idx = trimmed.indexOf('=');
        if (idx > 0) {
          const key = trimmed.slice(0, idx).trim();
          const val = trimmed.slice(idx + 1).trim();
          process.env[key] = val;
        }
      }
    }
  } catch (_) {}
}
loadEnv();

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const TOKENS_PATH = path.join(__dirname, 'tokens.json');
const SESSION_COOKIE_NAME = 'plexuss_session';
const MAX_BODY_BYTES = 16 * 1024; // 16 KB limit for JSON POST bodies
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_LOGIN_ATTEMPTS = 5;
const loginAttempts = new Map(); // key -> { count, resetAt }

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function checkLoginRateLimit(key) {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || entry.resetAt <= now) {
    loginAttempts.delete(key);
    return { allowed: true };
  }
  if (entry.count >= MAX_LOGIN_ATTEMPTS) {
    const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
    return { allowed: false, retryAfterSec };
  }
  return { allowed: true };
}

function recordFailedLogin(key) {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || entry.resetAt <= now) {
    loginAttempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function clearLoginAttempts(key) {
  loginAttempts.delete(key);
}

function passwordFingerprint(password) {
  return crypto.createHash('sha256').update(`pv::${password}`).digest('base64url').slice(0, 16);
}

function cleanInput(val) {
  return String(val || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
}

function cleanEnvPass(val) {
  if (!val) return null;
  const cleaned = cleanInput(val).replace(/^["']|["']$/g, '');
  return cleaned || null;
}

function getAuthorizedUsers() {
  return {
    'shehan.m@plexuss.biz': {
      name: 'Shehan M.',
      password: cleanEnvPass(process.env.USER_PASS_SHEHAN)
    },
    'eng01@plexuss.biz': {
      name: 'Engineering 01',
      password: cleanEnvPass(process.env.USER_PASS_ENG01)
    },
    'dasath.s@plexuss.biz': {
      name: 'Dasath S.',
      password: cleanEnvPass(process.env.USER_PASS_DASATH)
    },
    'thilina.a@plexuss.biz': {
      name: 'Thilina A.',
      password: cleanEnvPass(process.env.USER_PASS_THILINA)
    },
    'tilanka.k@plexuss.biz': {
      name: 'Tilanka K.',
      password: cleanEnvPass(process.env.USER_PASS_TILANKA)
    }
  };
}

function getSessionSecret() {
  return process.env.SESSION_SECRET ||
    crypto.createHash('sha256')
      .update(`plexuss-global-session::${process.env.ZOHO_CLIENT_SECRET || 'ec379df0a288f63c59546f33cb821676e78407c5f3'}`)
      .digest('hex');
}

function safeCompare(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a)).digest();
  const hashB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function signSession(payload) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifySession(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', getSessionSecret()).update(data).digest('base64url');
  if (!safeCompare(sig, expectedSig)) return null;
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!payload || !payload.email || !payload.exp || payload.exp < Date.now()) {
      return null;
    }
    const users = getAuthorizedUsers();
    const userRecord = users[payload.email.toLowerCase()];
    if (!userRecord || !userRecord.password) return null;
    // Invalidate existing sessions immediately if the user's password was changed
    if (!payload.pv || !safeCompare(payload.pv, passwordFingerprint(userRecord.password))) {
      return null;
    }
    return { email: payload.email.toLowerCase(), name: userRecord.name };
  } catch (_) {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const key = part.slice(0, idx).trim();
      const rawVal = part.slice(idx + 1).trim();
      try {
        cookies[key] = decodeURIComponent(rawVal);
      } catch (_) {
        cookies[key] = rawVal;
      }
    }
  }
  return cookies;
}

function getAuthenticatedUser(req) {
  const cookies = parseCookies(req);
  return verifySession(cookies[SESSION_COOKIE_NAME]);
}

function isHttpsRequest(req) {
  const proto = req.headers['x-forwarded-proto'] || (req.connection?.encrypted ? 'https' : 'http');
  return String(proto).startsWith('https');
}

function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // Non-browser or same-origin navigation without Origin header
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (!host) return false;
  try {
    const originHost = new URL(origin).host;
    return originHost.toLowerCase() === String(host).toLowerCase();
  } catch (_) {
    return false;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let body = '';
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch (_) {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

function setSessionCookie(req, res, token, maxAgeSeconds) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isHttpsRequest(req)) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

let cachedReport = null;
let lastExtractedTime = null;
let extractionPromise = null; // Promise-based lock to prevent duplicate parallel extractions

/**
 * Recalculates all time-sensitive fields (status, days_remaining, days_expired)
 * against TODAY's date for every record in the report.
 *
 * This is CRITICAL because records are cached to disk (latest_report.json) and
 * can become stale — a product that was ACTIVE when the cache was written may
 * now be EXPIRED. Without this, the dashboard will undercount expired products.
 */
function recalculateStatus(records) {
  if (!Array.isArray(records)) return records;
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  return records.map(r => {
    if (!r.expire_date || r.expire_date === 'N/A') return r;
    const expDateObj = new Date(r.expire_date);
    if (isNaN(expDateObj.getTime())) return r;
    expDateObj.setHours(0, 0, 0, 0);
    const daysRemaining = Math.floor((expDateObj - today) / (1000 * 60 * 60 * 24));
    const isExpired = daysRemaining < 0;
    const status = isExpired ? 'EXPIRED' : (daysRemaining <= 30 ? 'EXPIRING_SOON' : 'ACTIVE');
    return {
      ...r,
      days_remaining: daysRemaining,
      days_expired: isExpired ? Math.abs(daysRemaining) : 0,
      status
    };
  });
}

// Try to load cached report on startup
try {
  let raw = null;
  try {
    raw = require('./latest_report.json');
  } catch (_) {
    const jsonPath = path.join(__dirname, 'latest_report.json');
    if (fs.existsSync(jsonPath)) {
      raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    }
  }
  if (raw && Array.isArray(raw)) {
    // Recalculate status immediately on load against today's date
    cachedReport = recalculateStatus(raw);
    lastExtractedTime = new Date();
  }
} catch (_) {}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
};

function getRedirectUri(req) {
  const host = req.headers['x-forwarded-host'] || req.headers['host'] || `localhost:${PORT}`;
  const proto = req.headers['x-forwarded-proto'] || (req.connection?.encrypted ? 'https' : 'http');

  // When running locally, use localhost redirect URI
  if (host.includes('localhost') || host.includes('127.0.0.1')) {
    return `http://${host}/auth/callback`;
  }

  if (process.env.APP_URL) {
    return `${process.env.APP_URL.replace(/\/$/, '')}/auth/callback`;
  }

  return `${proto}://${host}/auth/callback`;
}

const os = require('os');

async function exchangeAuthCode(code, redirectUri = '') {
  loadEnv();
  const clientId = process.env.ZOHO_CLIENT_ID || "1000.60T24PKMTMV3TC2HOEMXDB3PNJZX9F";
  const clientSecret = process.env.ZOHO_CLIENT_SECRET || "ec379df0a288f63c59546f33cb821676e78407c5f3";
  
  let url = `https://accounts.zoho.com/oauth/v2/token?code=${encodeURIComponent(code.trim())}&client_id=${clientId}&client_secret=${clientSecret}&grant_type=authorization_code`;
  if (redirectUri) {
    url += `&redirect_uri=${encodeURIComponent(redirectUri)}`;
  }

  const res = await fetch(url, { method: 'POST' });
  const data = await res.json();
  if (data.access_token) {
    const tokens = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || process.env.ZOHO_REFRESH_TOKEN || (fs.existsSync(TOKENS_PATH) ? JSON.parse(fs.readFileSync(TOKENS_PATH, 'utf8')).refresh_token : ''),
      api_domain: data.api_domain || "https://www.zohoapis.com",
      token_type: "Bearer",
      expires_in: data.expires_in || 3600,
      expires_at: Date.now() + (data.expires_in || 3600) * 1000
    };
    try {
      fs.writeFileSync(TOKENS_PATH, JSON.stringify(tokens, null, 2), 'utf8');
    } catch (_) {
      try {
        fs.writeFileSync(path.join(os.tmpdir(), 'tokens.json'), JSON.stringify(tokens, null, 2), 'utf8');
      } catch (_) {}
    }
    return { success: true, tokens };
  }
  return { success: false, error: data };
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = parsedUrl.pathname;

  // Apply strict security & anti-caching headers to every response
  applySecurityHeaders(res);

  // Block cross-origin POST requests (CSRF protection)
  if (req.method === 'POST' && !isSameOrigin(req)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Cross-origin requests are not allowed.' }));
  }

  // 0. Public Auth Routes (ONLY routes accessible without a valid session)
  if (pathname === '/login' || pathname === '/login.html') {
    if (getAuthenticatedUser(req)) {
      res.writeHead(302, { Location: '/' });
      return res.end();
    }
    const loginPath = path.join(PUBLIC_DIR, 'login.html');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(loginPath).pipe(res);
  }

  if (pathname === '/logout') {
    clearSessionCookie(req, res);
    res.writeHead(302, { Location: '/login' });
    return res.end();
  }

  if (pathname === '/api/auth/login' && req.method === 'POST') {
    try {
      const json = await readJsonBody(req);
      const email = cleanInput(json.email).toLowerCase();
      const password = cleanInput(json.password);
      const remember = Boolean(json.remember);

      if (!email || !password) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Email and password are required.' }));
      }

      const rateKey = `${getClientIp(req)}::${email}`;
      const limit = checkLoginRateLimit(rateKey);
      if (!limit.allowed) {
        res.setHeader('Retry-After', String(limit.retryAfterSec));
        res.writeHead(429, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          error: `Too many failed login attempts. Please try again in ${Math.ceil(limit.retryAfterSec / 60)} minute(s).`
        }));
      }

      const users = getAuthorizedUsers();
      const userRecord = users[email];
      if (!userRecord || !userRecord.password || !safeCompare(password, userRecord.password)) {
        recordFailedLogin(rateKey);
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Invalid email or password. Access is restricted to authorized Plexuss accounts.' }));
      }

      clearLoginAttempts(rateKey);
      const maxAgeSeconds = remember ? 7 * 24 * 60 * 60 : 24 * 60 * 60;
      const token = signSession({
        email,
        name: userRecord.name,
        pv: passwordFingerprint(userRecord.password),
        exp: Date.now() + maxAgeSeconds * 1000
      });
      setSessionCookie(req, res, token, maxAgeSeconds);

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        success: true,
        user: { email, name: userRecord.name }
      }));
    } catch (err) {
      const status = err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: status === 413 ? 'Request payload too large.' : 'Invalid request body.' }));
    }
  }

  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    clearSessionCookie(req, res);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ success: true }));
  }

  if (pathname === '/api/auth/me') {
    const user = getAuthenticatedUser(req);
    if (!user) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ authenticated: false }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ authenticated: true, user }));
  }

  // =========================================================================
  // GLOBAL DEFAULT-DENY AUTHENTICATION GATE
  // Every route below this line (dashboard, APIs, CSV export, Zoho OAuth,
  // static files) is STRICTLY blocked unless the user is logged in.
  // =========================================================================
  const authenticatedUser = getAuthenticatedUser(req);
  if (!authenticatedUser) {
    if (pathname.startsWith('/api/')) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Authentication required' }));
    }
    res.writeHead(302, { Location: '/login' });
    return res.end();
  }

  // 1. OAuth Initiate / Login Link
  if (pathname === '/auth/login') {
    loadEnv();
    const clientId = process.env.ZOHO_CLIENT_ID || "1000.60T24PKMTMV3TC2HOEMXDB3PNJZX9F";
    const redirectUri = getRedirectUri(req);
    const scope = 'ZohoBooks.fullaccess.all';
    const authUrl = `https://accounts.zoho.com/oauth/v2/auth?scope=${scope}&client_id=${clientId}&response_type=code&access_type=offline&prompt=consent&redirect_uri=${encodeURIComponent(redirectUri)}`;
    res.writeHead(302, { Location: authUrl });
    return res.end();
  }

  // 2. OAuth Callback
  if (pathname === '/auth/callback' || pathname === '/oauth/callback' || pathname === '/oauthCallback' || (pathname === '/' && parsedUrl.searchParams.has('code'))) {
    const code = parsedUrl.searchParams.get('code');
    if (code) {
      const detectedUri = getRedirectUri(req);
      let result = await exchangeAuthCode(code, detectedUri);

      if (!result.success) {
        result = await exchangeAuthCode(code, 'https://plexuss-global.vercel.app/auth/callback');
      }
      if (!result.success) {
        result = await exchangeAuthCode(code, 'https://plexuss-global-2q88g2gsh-plexuss.vercel.app/auth/callback');
      }
      if (!result.success) {
        result = await exchangeAuthCode(code, 'https://plexuss-39jpszq5r-plexuss.vercel.app/auth/callback');
      }
      if (!result.success) {
        result = await exchangeAuthCode(code, `http://localhost:${PORT}`);
      }
      if (!result.success) {
        result = await exchangeAuthCode(code, '');
      }

      if (result.success) {
        res.writeHead(302, { Location: '/?auth_success=true' });
        return res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(`<h2>Zoho Authorization Error</h2><pre>${JSON.stringify(result.error, null, 2)}</pre><br><a href="/">Back to Dashboard</a>`);
      }
    } else {
      // If someone visits /auth/callback directly without a code, redirect to home
      res.writeHead(302, { Location: '/' });
      return res.end();
    }
  }

  // 3. API: Save Code manually (from UI input)
  if (pathname === '/api/save-code' && req.method === 'POST') {
    try {
      const json = await readJsonBody(req);
      const code = json.code;
      if (!code) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Code is required' }));
      }
      const result = await exchangeAuthCode(code);
      if (result.success) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: true, message: 'Connected successfully!' }));
      } else {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: result.error }));
      }
    } catch (e) {
      const status = e.message === 'PAYLOAD_TOO_LARGE' ? 413 : 500;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: e.message }));
    }
  }

  // 4. API: Get Report Data
  if (pathname === '/api/report') {
    if (!getAuthenticatedUser(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Authentication required' }));
    }
    const refresh = parsedUrl.searchParams.get('refresh') === 'true';
    const warrantyMonths = parseInt(parsedUrl.searchParams.get('warranty_months') || '12', 10);
    const fromDate = parsedUrl.searchParams.get('from_date') || process.env.REPORT_FROM_DATE || '2023-01-01';

    if (refresh || !cachedReport) {
      // If an extraction is already in progress, wait for it (don't spawn a new one)
      if (extractionPromise) {
        try { await extractionPromise; } catch (_) {}
      } else {
        // Start a new extraction and store the promise so concurrent requests share it
        extractionPromise = (async () => {
          const records = await extractAllExpiredProducts({
            onlyExpired: false,
            warrantyMonths: warrantyMonths,
            fromDate: fromDate
          });
          if (records && records.length > 0) {
            // Merge with existing cachedReport or latest_report.json so historical expired items are never lost!
            let baseRecords = cachedReport || [];
            if (!baseRecords.length) {
              try {
                const jsonPath = path.join(__dirname, 'latest_report.json');
                if (fs.existsSync(jsonPath)) {
                  baseRecords = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
                }
              } catch (_) {}
            }
            const mergedRecords = mergeReportRecords(baseRecords, records);

            // Recalculate status before caching so fresh data also gets correct values
            cachedReport = recalculateStatus(mergedRecords);
            lastExtractedTime = new Date();
            try {
              fs.writeFileSync(path.join(__dirname, 'latest_report.json'), JSON.stringify(mergedRecords, null, 2), 'utf8');
            } catch (_) {
              try {
                fs.writeFileSync(path.join(os.tmpdir(), 'latest_report.json'), JSON.stringify(mergedRecords, null, 2), 'utf8');
              } catch (_) {}
            }
          }
        })();
        try {
          await extractionPromise;
        } catch (err) {
          extractionPromise = null;
          if (!cachedReport || cachedReport.length === 0) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: err.message }));
          }
        } finally {
          extractionPromise = null;
        }
      }
    }

    // Always return ALL records — client-side JS handles status filtering (Expired/Active/Expiring Soon)
    // Recalculate status live every request — status fields in cache can be stale (days_remaining changes daily)
    const liveReport = recalculateStatus(cachedReport || []);
    let filtered = liveReport;

    const search = (parsedUrl.searchParams.get('search') || '').toLowerCase().trim();
    if (search) {
      filtered = filtered.filter(r => 
        (r.item_name || '').toLowerCase().includes(search) ||
        (r.sku || '').toLowerCase().includes(search) ||
        (r.serial_number || '').toLowerCase().includes(search) ||
        (r.invoice_number || '').toLowerCase().includes(search) ||
        (r.customer_name || '').toLowerCase().includes(search)
      );
    }

    const expiredList = liveReport.filter(r => r.status === 'EXPIRED');
    const currencyTotals = {};
    for (const r of expiredList) {
      const c = r.currency || 'USD';
      currencyTotals[c] = (currencyTotals[c] || 0) + Number(r.sub_total || 0);
    }
    const formattedValueStr = Object.entries(currencyTotals)
      .map(([c, val]) => `${c} ${val.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
      .join(' + ') || 'USD 0.00';

    const stats = {
      total_items: liveReport.length,
      expired_items: expiredList.length,
      expiring_soon_items: liveReport.filter(r => r.status === 'EXPIRING_SOON').length,
      active_items: liveReport.filter(r => r.status === 'ACTIVE').length,
      total_expired_value: expiredList.reduce((sum, r) => sum + Number(r.sub_total || 0), 0).toFixed(2),
      total_expired_by_currency: currencyTotals,
      total_expired_value_formatted: formattedValueStr,
      last_updated: lastExtractedTime ? lastExtractedTime.toISOString() : null,
      is_extracting: extractionPromise !== null
    };

    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      stats,
      records: filtered,
      count: filtered.length
    }));
  }

  // 5. API: Download CSV
  if (pathname === '/api/download-csv') {
    if (!getAuthenticatedUser(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Authentication required' }));
    }
    const onlyExpired = parsedUrl.searchParams.get('only_expired') !== 'false';
    let data = cachedReport || [];
    if (onlyExpired) {
      data = data.filter(r => r.status === 'EXPIRED');
    }
    const csvString = toCSV(data);
    const dateStr = new Date().toISOString().split('T')[0];
    const filename = `expired_products_report_${dateStr}.csv`;

    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`
    });
    return res.end(csvString);
  }

  // 6. Static Files (strictly confined to PUBLIC_DIR — prevents path traversal)
  const publicRoot = path.resolve(PUBLIC_DIR);
  let reqFile = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  let fullPath = path.resolve(publicRoot, reqFile);

  if (!fullPath.startsWith(publicRoot + path.sep) && fullPath !== publicRoot) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Forbidden');
  }

  if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    fullPath = path.join(publicRoot, 'index.html');
  }

  if (fs.existsSync(fullPath)) {
    const ext = path.extname(fullPath);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'text/plain' });
    fs.createReadStream(fullPath).pipe(res);
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  }
});

server.listen(PORT, () => {
  console.log(`\n======================================================`);
  console.log(`🚀 Dashboard Running at http://localhost:${PORT}`);
  console.log(`🔑 Direct Zoho Login: http://localhost:${PORT}/auth/login`);
  console.log(`======================================================\n`);
});
