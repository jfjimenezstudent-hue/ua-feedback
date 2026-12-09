'use strict';
/*
 * UA Office Feedback and Satisfaction System - server
 * ---------------------------------------------------
 * Node.js (22.13+). No npm packages needed.
 *
 *  - Students sign in with their UA Google account (verified on the server);
 *    administrators use a username and password (hashed with scrypt)
 *  - Feedback is encrypted with AES-256-GCM before it is stored
 *  - Average rating and classification are calculated on the server
 *  - Administrators see summarized feedback and can download a CSV backup
 *  - Storage: Turso (free hosted database, survives restarts) when TURSO_* is set,
 *    otherwise a local SQLite file in DATA_DIR
 *
 * Environment variables:
 *   PORT                 port to listen on (Render sets this)
 *   FEEDBACK_KEY         secret text used to derive the AES-256 key (REQUIRED with Turso)
 *   ADMIN_USERNAME       first administrator's username (created once)
 *   ADMIN_PASSWORD       first administrator's password (min 8 characters)
 *   TURSO_DATABASE_URL   e.g. libsql://your-db-name.turso.io
 *   TURSO_AUTH_TOKEN     database token from the Turso dashboard
 *   DATA_DIR             folder for the local database file when Turso is not used (default ./data)
 *   GOOGLE_CLIENT_ID     OAuth Web client ID from Google Cloud (needed for student sign-in)
 *   ALLOWED_EMAIL_DOMAIN UA email domain students must use (default ua.edu.ph)
 *   REQUIRE_HD           "0" to accept any account whose email ends with the domain even when it is
 *                        not a managed Google Workspace account (default: require the Workspace domain)
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');

const scrypt = promisify(crypto.scrypt);

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const TURSO_URL = (process.env.TURSO_DATABASE_URL || '').trim();
const TURSO_TOKEN = (process.env.TURSO_AUTH_TOKEN || '').trim();

const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const ALLOWED_DOMAIN = (process.env.ALLOWED_EMAIL_DOMAIN || 'ua.edu.ph').trim().toLowerCase().replace(/^@/, '');
const REQUIRE_HD = process.env.REQUIRE_HD !== '0';
const GOOGLE_JWKS_URL = process.env.GOOGLE_JWKS_URL || 'https://www.googleapis.com/oauth2/v3/certs';

// Question sets. Offices use statements adapted from the Philippine ARTA Harmonized Client Satisfaction
// Measurement (service quality dimensions SQD1-SQD8). Colleges use the five SERVQUAL dimensions
// (tangibles, reliability, responsiveness, assurance, empathy). The overall rating is SQD0.
const OFFICE_QUESTIONS = [
  'The staff welcomed me politely and treated me with respect.',
  'The staff clearly explained the steps and requirements of my transaction.',
  'My transaction was finished within a reasonable amount of time.',
  'The staff knew their work and answered my questions correctly.',
  'The office was clean, organized and comfortable.',
  'The office treated every student fairly during my transaction.',
];
const COLLEGE_QUESTIONS = [
  'The classrooms, laboratories and equipment of my college are enough and well maintained.',
  'The faculty and staff are approachable and respectful to students.',
  'The college responds quickly to my questions and requests.',
  'Schedules, requirements and announcements are clear and given on time.',
  'The college gives me the guidance and support I need as a student.',
  'I feel safe and I feel that I belong in my college.',
];

const GROUPS = [
  {
    id: 'office', label: 'Offices', questions: OFFICE_QUESTIONS,
    overall: 'Overall: I am satisfied with the service I received from this office.',
    items: [
      "Registrar's Office", 'Library', "Cashier's Office", 'Guidance and Counseling Office', 'Clinic',
      'Admissions Office', 'Student Affairs Office',
    ],
  },
  {
    id: 'college', label: 'Colleges and schools', questions: COLLEGE_QUESTIONS,
    overall: 'Overall: I am satisfied with my college or school.',
    items: [
      'School of Education (SED)',
      'School of Health and Allied Sciences (SHAS)',
      'School of Business (SOB)',
      'School of Technology and Sciences (STS)',
    ],
  },
];
// Programs a student can pick as their own.
const PROGRAMS = {
  'School of Education (SED)': [
    'BEEd – Bachelor of Elementary Education',
    'BSEd – Bachelor of Secondary Education Major in Values Education with Religious Education',
  ],
  'School of Health and Allied Sciences (SHAS)': [
    'BA Comm – Bachelor of Arts in Communication Major in Advertising and Public Relations',
    'BA Comm – Bachelor of Arts in Communication Major in Broadcasting and Digital Media Arts',
    'BHS – Bachelor in Human Services',
    'BS Crim – Bachelor of Science in Criminology',
    'BSN – Bachelor of Science in Nursing',
    'BSP – Bachelor of Science in Pharmacy',
    'BS Psych – Bachelor of Science in Psychology',
  ],
  'School of Business (SOB)': [
    'BSA – Bachelor of Science in Accountancy',
    'BSAIS – Bachelor of Science in Accounting Information System',
    'BSBA-MM – Bachelor of Science in Business Administration Major in Marketing Management',
    'BSHM – Bachelor of Science in Hospitality Management',
    'BSTM – Bachelor of Science in Tourism Management',
  ],
  'School of Technology and Sciences (STS)': [
    'BS Arch – Bachelor of Science in Architecture',
    'BSCE – Bachelor of Science in Civil Engineering',
    'BSCpE – Bachelor of Science in Computer Engineering',
    'BSIE – Bachelor of Science in Industrial Engineering',
    'BSIT-MWD – Bachelor of Science in Information Technology Major in Mobile and Web Development',
  ],
};
const validProgram = (college, program) => Array.isArray(PROGRAMS[college]) && PROGRAMS[college].includes(program);
const groupOf = (name) => GROUPS.find((g) => g.items.includes(name));
const ALL_TARGETS = GROUPS.flatMap((g) => g.items);
const MAX_QUESTIONS = Math.max(...GROUPS.map((g) => g.questions.length));

const LEVELS = ['Excellent', 'Very Satisfactory', 'Satisfactory', 'Needs Improvement', 'Poor'];

const classify = (avg) =>
  avg >= 4.5 ? LEVELS[0] : avg >= 3.5 ? LEVELS[1] : avg >= 2.5 ? LEVELS[2] : avg >= 1.5 ? LEVELS[3] : LEVELS[4];
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const round2 = (n) => Math.round(n * 100) / 100;
const today = () => new Date().toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Storage layer: one small interface, two backends
//   store.query(sql, args) -> Promise<{ rows: [ {column: value} ] }>
// ---------------------------------------------------------------------------
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS admins (
     id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL,
     salt TEXT NOT NULL, hash TEXT NOT NULL, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS feedback (
     id INTEGER PRIMARY KEY, created_at TEXT NOT NULL, data TEXT NOT NULL)`,
  // Anonymous duplicate guard: only keyed hashes (HMAC) are stored, never the student's email.
  `CREATE TABLE IF NOT EXISTS submissions (
     token TEXT PRIMARY KEY, created_at TEXT NOT NULL)`,
];

function localStore() {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new DatabaseSync(path.join(DATA_DIR, 'feedback.db'));
  db.exec('PRAGMA journal_mode = WAL;');
  return {
    kind: 'local SQLite file in ' + DATA_DIR,
    async query(sql, args = []) {
      const st = db.prepare(sql);
      if (/^\s*select/i.test(sql)) return { rows: st.all(...args) };
      st.run(...args);
      return { rows: [] };
    },
  };
}

function tursoStore(url, token) {
  const endpoint = url.replace(/^libsql:\/\//i, 'https://').replace(/\/+$/, '') + '/v2/pipeline';
  const toArg = (v) => {
    if (v === null || v === undefined) return { type: 'null' };
    if (typeof v === 'number') return Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v };
    return { type: 'text', value: String(v) };
  };
  const fromValue = (c) => {
    if (!c || c.type === 'null') return null;
    if (c.type === 'integer') return Number(c.value);
    if (c.type === 'float') return Number(c.value);
    return c.value;
  };
  return {
    kind: 'Turso database ' + new URL(endpoint).host,
    async query(sql, args = []) {
      let res;
      try {
        res = await fetch(endpoint, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requests: [{ type: 'execute', stmt: { sql, args: args.map(toArg) } }, { type: 'close' }] }),
          signal: AbortSignal.timeout(15000),
        });
      } catch (e) {
        throw new Error('Cannot reach the Turso database: ' + (e.cause ? e.cause.message : e.message));
      }
      if (!res.ok) {
        const hint = res.status === 401 || res.status === 403 ? ' (check TURSO_AUTH_TOKEN)' : res.status === 404 ? ' (check TURSO_DATABASE_URL)' : '';
        throw new Error('Turso returned HTTP ' + res.status + hint);
      }
      const data = await res.json();
      const first = data.results && data.results[0];
      if (!first || first.type === 'error') {
        throw new Error('Turso error: ' + (first && first.error ? first.error.message : 'no result'));
      }
      const result = first.response.result;
      const names = (result.cols || []).map((c) => c.name);
      const rows = (result.rows || []).map((r) => Object.fromEntries(names.map((n, i) => [n, fromValue(r[i])])));
      return { rows };
    },
  };
}

const store = TURSO_URL ? tursoStore(TURSO_URL, TURSO_TOKEN) : localStore();

// ---------------------------------------------------------------------------
// AES-256-GCM encryption of feedback records
// ---------------------------------------------------------------------------
function loadKey() {
  if (process.env.FEEDBACK_KEY) {
    return crypto.scryptSync(process.env.FEEDBACK_KEY, 'ua-office-feedback', 32);
  }
  if (TURSO_URL) {
    console.error('FEEDBACK_KEY is required when using Turso. Without a fixed key, saved feedback could not be read after a restart.');
    process.exit(1);
  }
  const file = path.join(DATA_DIR, 'aes256.key');
  if (fs.existsSync(file)) return fs.readFileSync(file);
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const key = crypto.randomBytes(32);
  fs.writeFileSync(file, key, { mode: 0o600 });
  console.warn('NOTE: FEEDBACK_KEY is not set, so a key file was created in ' + DATA_DIR + '.');
  return key;
}
const KEY = loadKey();
const HKEY = crypto.createHmac('sha256', KEY).update('ua-feedback-dedupe').digest();
const tokenFor = (...parts) => crypto.createHmac('sha256', HKEY).update(parts.join('|')).digest('hex');

function encrypt(obj) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

function decrypt(token) {
  const raw = Buffer.from(token, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  const pt = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
  return JSON.parse(pt.toString('utf8'));
}

async function loadRecords() {
  const out = [];
  const { rows } = await store.query('SELECT created_at, data FROM feedback ORDER BY id');
  for (const row of rows) {
    try {
      out.push({ t: row.created_at, ...decrypt(row.data) });
    } catch (e) {
      console.warn('A feedback record could not be decrypted (wrong key or altered data). Skipped.');
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Passwords and sessions (sessions live in memory: a restart logs everyone out)
// ---------------------------------------------------------------------------
const DUMMY_SALT = crypto.randomBytes(16);
const hashPw = (pw, salt) => scrypt(pw, salt, 64);

async function makeCred(pw) {
  const salt = crypto.randomBytes(16);
  return { salt: salt.toString('hex'), hash: (await hashPw(pw, salt)).toString('hex') };
}

async function checkCred(row, pw) {
  const h = await hashPw(pw, row ? Buffer.from(row.salt, 'hex') : DUMMY_SALT); // hash even when the user is unknown
  return !!row && crypto.timingSafeEqual(h, Buffer.from(row.hash, 'hex'));
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const COOKIE = { student: 'ua_s', admin: 'ua_a' };
const TTL = { student: 7 * 24 * 3600e3, admin: 2 * 3600e3 };
const sessions = new Map();

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function startSession(ctx, role, name, extra = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(sha(token), { role, name, ...extra, expires: Date.now() + TTL[role] });
  const secure = ctx.req.headers['x-forwarded-proto'] === 'https' || ctx.req.socket.encrypted;
  ctx.cookies.push(`${COOKIE[role]}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${TTL[role] / 1000}${secure ? '; Secure' : ''}`);
}

function endSession(ctx, role) {
  const t = parseCookies(ctx.req)[COOKIE[role]];
  if (t) sessions.delete(sha(t));
  ctx.cookies.push(`${COOKIE[role]}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
}

function getSession(req, role) {
  const t = parseCookies(req)[COOKIE[role]];
  if (!t) return null;
  const s = sessions.get(sha(t));
  return s && s.role === role && s.expires > Date.now() ? s : null;
}

function requireRole(ctx, role) {
  const s = getSession(ctx.req, role);
  if (!s) throw new HttpError(401, role === 'admin' ? 'Please log in as an administrator.' : 'Please sign in with your UA Google account.');
  return s;
}

setInterval(() => { const now = Date.now(); for (const [k, v] of sessions) if (v.expires < now) sessions.delete(k); }, 600e3).unref();

// ---------------------------------------------------------------------------
// Rate limiting (in memory)
// ---------------------------------------------------------------------------
const hits = new Map();
function tooMany(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(key, arr);
  return arr.length > max;
}
setInterval(() => hits.clear(), 3600e3).unref();

function clientIp(req) {
  const xff = (req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return xff.length ? xff[xff.length - 1] : req.socket.remoteAddress || 'unknown';
}

function limitAuth(ctx) {
  if (tooMany('auth:' + ctx.ip, 15, 15 * 60e3)) throw new HttpError(429, 'Too many attempts. Please wait a few minutes and try again.');
}

// ---------------------------------------------------------------------------
// Tiny router
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const routes = new Map();
const route = (method, p, fn) => routes.set(method + ' ' + p, fn);

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 20000) { reject(new HttpError(413, 'Request is too large.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new HttpError(400, 'Invalid JSON.')); }
    });
    req.on('error', reject);
  });
}

// ----- Google sign-in (students)
let jwksCache = { at: 0, keys: [] };
async function googleKeys(force) {
  if (!force && jwksCache.keys.length && Date.now() - jwksCache.at < 3600e3) return jwksCache.keys;
  const res = await fetch(GOOGLE_JWKS_URL, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error('Could not load Google signing keys (HTTP ' + res.status + ').');
  jwksCache = { at: Date.now(), keys: (await res.json()).keys || [] };
  return jwksCache.keys;
}

const b64json = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

// Checks a Google ID token (a signed JWT): signature, issuer, audience, expiry, verified email and UA domain.
async function verifyGoogleToken(idToken) {
  if (!GOOGLE_CLIENT_ID) throw new HttpError(503, 'Google sign-in is not set up yet. The site owner must set GOOGLE_CLIENT_ID.');
  const bad = new HttpError(401, 'Google sign-in could not be verified. Please try again.');
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3 || idToken.length > 4000) throw bad;
  let header, claims;
  try { header = b64json(parts[0]); claims = b64json(parts[1]); } catch (e) { throw bad; }
  if (header.alg !== 'RS256' || !header.kid) throw bad;

  let jwk = (await googleKeys(false).catch(() => [])).find((k) => k.kid === header.kid);
  if (!jwk) jwk = (await googleKeys(true).catch(() => [])).find((k) => k.kid === header.kid);
  if (!jwk) throw bad;
  const ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
  if (!ok) throw bad;

  const now = Math.floor(Date.now() / 1000);
  if (claims.aud !== GOOGLE_CLIENT_ID) throw bad;
  if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') throw bad;
  if (!(claims.exp > now - 30) || (claims.iat && claims.iat > now + 300)) throw new HttpError(401, 'Google sign-in expired. Please try again.');

  const email = String(claims.email || '').toLowerCase();
  const domain = email.split('@')[1] || '';
  const inDomain = domain === ALLOWED_DOMAIN || domain.endsWith('.' + ALLOWED_DOMAIN);
  if (claims.email_verified !== true || !email || !inDomain || (REQUIRE_HD && String(claims.hd || '').toLowerCase() !== ALLOWED_DOMAIN)) {
    throw new HttpError(403, 'Please sign in with your UA Google account (@' + ALLOWED_DOMAIN + ').');
  }
  return { email, name: String(claims.name || email.split('@')[0]).slice(0, 80) };
}

// ---------------------------------------------------------------------------
// API routes
// ---------------------------------------------------------------------------
route('GET', '/api/config', () => ({
  groups: GROUPS.map((g) => ({ id: g.id, label: g.label, items: g.items, questions: g.questions, overall: g.overall })),
  programs: PROGRAMS,
  levels: LEVELS,
  google: { clientId: GOOGLE_CLIENT_ID || null, domain: ALLOWED_DOMAIN },
}));

route('GET', '/api/me', (ctx) => {
  const s = getSession(ctx.req, 'student');
  return { student: s ? s.name : null, email: s ? s.email : null, admin: (getSession(ctx.req, 'admin') || {}).name || null };
});

// ----- students
route('POST', '/api/student/google', async (ctx) => {
  limitAuth(ctx);
  const who = await verifyGoogleToken(ctx.body.credential);
  startSession(ctx, 'student', who.name, { email: who.email });
  return { name: who.name, email: who.email };
});

route('POST', '/api/student/logout', (ctx) => { endSession(ctx, 'student'); return { ok: true }; });

// ----- feedback
const manilaDay = (ms) => new Date(ms + 8 * 3600e3).toISOString().slice(0, 10);

route('POST', '/api/feedback', async (ctx) => {
  const me = requireRole(ctx, 'student');
  if (tooMany('fb:' + ctx.ip, 120, 3600e3)) throw new HttpError(429, 'Too many submissions. Please try again later.');
  const { office, overall, answers, comment, cid, at, college, program } = ctx.body;
  const group = groupOf(office);
  const okRating = (n) => Number.isInteger(n) && n >= 1 && n <= 5;
  if (!group) throw new HttpError(422, 'Please choose an office or college from the list.');
  if (!okRating(overall) || !Array.isArray(answers) || answers.length !== group.questions.length || !answers.every(okRating)) {
    throw new HttpError(422, 'Please answer every rating question with a number from 1 to 5.');
  }
  // The student's own program is optional but must be a real one. It is saved with the answers (never the name or email).
  // A program that is no longer on the list (for example from a response saved offline before the list changed) is simply left out.
  const prog = program && validProgram(String(college || ''), String(program)) ? String(program) : '';
  if (cid !== undefined && !/^[A-Za-z0-9-]{8,64}$/.test(String(cid))) throw new HttpError(422, 'Invalid submission id.');

  // A response written while offline carries the time it was written; accept up to 30 days, never the future.
  let when = Date.now();
  if (at !== undefined) {
    const t = Date.parse(String(at));
    if (Number.isFinite(t)) {
      if (Date.now() - t > 30 * 86400e3) throw new HttpError(422, 'This saved response is more than 30 days old and was discarded.');
      when = Math.min(t, Date.now());
    }
  }

  const text = String(comment || '').trim().slice(0, 500);
  const average = round2(mean([overall, ...answers]));
  const level = classify(average);

  // Anonymous guards: keyed hashes only. "c:" makes a retry of the same offline item harmless,
  // "u:" allows one response per student per office per day.
  const cTok = cid ? 'c:' + tokenFor('cid', cid) : null;
  if (cTok && (await store.query('SELECT 1 AS x FROM submissions WHERE token = ?', [cTok])).rows.length) {
    return { average, level, duplicate: true };
  }
  const uTok = 'u:' + tokenFor('day', me.email, office, manilaDay(when));
  const stamp = new Date().toISOString();
  try {
    await store.query('INSERT INTO submissions (token, created_at) VALUES (?,?)', [uTok, stamp]);
  } catch (e) {
    if (/unique|constraint/i.test(e.message)) throw new HttpError(409, 'You already rated this office today. You can rate it again tomorrow.');
    throw e;
  }
  try {
    if (cTok) await store.query('INSERT INTO submissions (token, created_at) VALUES (?,?)', [cTok, stamp]);
    // The record is NOT linked to the student account, so responses stay anonymous.
    await store.query('INSERT INTO feedback (created_at, data) VALUES (?,?)',
      [new Date(when).toISOString(), encrypt({ office, overall, answers, average, level, comment: text, college: prog ? String(college) : '', program: prog })]);
  } catch (e) {
    await store.query('DELETE FROM submissions WHERE token = ?', [uTok]).catch(() => {});
    if (cTok) await store.query('DELETE FROM submissions WHERE token = ?', [cTok]).catch(() => {});
    throw e;
  }
  ratingsCache = null;
  return { average, level };
});

// Read-only ratings that every signed-in student can see (averages only, no comments).
let ratingsCache = null;
function summarize(records) {
  const by = new Map();
  for (const r of records) { if (!by.has(r.office)) by.set(r.office, []); by.get(r.office).push(r); }
  return GROUPS.map((g) => ({
    id: g.id, label: g.label,
    items: g.items.map((name) => {
      const list = by.get(name) || [];
      if (!list.length) return { name, count: 0, average: null, level: null };
      const avg = round2(mean(list.map((r) => r.average)));
      return { name, count: list.length, average: avg, level: classify(avg) };
    }),
  }));
}
route('GET', '/api/ratings', async (ctx) => {
  requireRole(ctx, 'student');
  if (!ratingsCache || Date.now() - ratingsCache.at > 30e3) ratingsCache = { at: Date.now(), groups: summarize(await loadRecords()) };
  return { groups: ratingsCache.groups, asOf: new Date(ratingsCache.at).toISOString() };
});

// ----- administrators
route('POST', '/api/admin/login', async (ctx) => {
  limitAuth(ctx);
  const name = String(ctx.body.username || '').trim().toLowerCase();
  const row = (await store.query('SELECT username, salt, hash FROM admins WHERE username = ?', [name])).rows[0];
  if (!(await checkCred(row, String(ctx.body.password || '')))) throw new HttpError(401, 'Incorrect username or password.');
  startSession(ctx, 'admin', row.username);
  return { name: row.username };
});

route('POST', '/api/admin/logout', (ctx) => { endSession(ctx, 'admin'); return { ok: true }; });

route('POST', '/api/admin/create', async (ctx) => {
  requireRole(ctx, 'admin');
  const name = String(ctx.body.username || '').trim().toLowerCase();
  const pw = String(ctx.body.password || '');
  if (!/^[a-z0-9._-]{3,30}$/.test(name)) throw new HttpError(400, 'Username must be 3 to 30 letters, numbers, dots or dashes.');
  if (pw.length < 8 || pw.length > 200) throw new HttpError(400, 'Password must be at least 8 characters.');
  const exists = await store.query('SELECT 1 AS x FROM admins WHERE username = ?', [name]);
  if (exists.rows.length) throw new HttpError(409, 'That username already exists.');
  const { salt, hash } = await makeCred(pw);
  await store.query('INSERT INTO admins (username, salt, hash, created_at) VALUES (?,?,?,?)', [name, salt, hash, new Date().toISOString()]);
  return { name };
});

route('GET', '/api/admin/summary', async (ctx) => {
  requireRole(ctx, 'admin');
  const records = await loadRecords();
  const by = new Map();
  for (const r of records) { if (!by.has(r.office)) by.set(r.office, []); by.get(r.office).push(r); }
  const offices = [...by.keys()].sort().map((office) => {
    const avg = round2(mean(by.get(office).map((r) => r.average)));
    return { office, count: by.get(office).length, average: avg, level: classify(avg) };
  });
  const total = records.length ? round2(mean(records.map((r) => r.average))) : null;
  return { offices, total: { count: records.length, average: total, level: total === null ? null : classify(total) } };
});

route('GET', '/api/admin/office', async (ctx) => {
  requireRole(ctx, 'admin');
  const office = ctx.url.searchParams.get('name');
  const group = (await loadRecords()).filter((r) => r.office === office);
  if (!group.length) throw new HttpError(404, 'No feedback for that office yet.');
  const set = groupOf(office) || { questions: [] }; // offices removed from the list (old feedback) stay readable
  // Responses saved before the question sets changed have a different number of answers; leave them out of the per-question table.
  const current = group.filter((r) => r.answers.length === set.questions.length);
  return {
    office,
    count: group.length,
    overall: round2(mean(group.map((r) => r.overall))),
    questions: current.length ? set.questions.map((q, i) => ({ question: q, mean: round2(mean(current.map((r) => r.answers[i]))) })) : [],
    byProgram: Object.entries(group.reduce((m, r) => { if (r.program) { const k = r.college + ' / ' + r.program; m[k] = (m[k] || 0) + 1; } return m; }, {})).map(([program, count]) => ({ program, count })),
    distribution: LEVELS.map((level) => ({ level, count: group.filter((r) => r.level === level).length })),
    comments: group.filter((r) => r.comment).map((r) => ({ t: r.t, average: r.average, comment: r.comment })),
  };
});

route('GET', '/api/admin/export.csv', async (ctx) => {
  requireRole(ctx, 'admin');
  const cell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // stop spreadsheet formula injection
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const head = ['timestamp', 'office', 'overall', ...Array.from({ length: MAX_QUESTIONS }, (_, i) => 'q' + (i + 1)), 'average', 'classification', 'comment', 'respondent_college', 'respondent_program'];
  const lines = [head.map(cell).join(',')];
  for (const r of await loadRecords()) {
    const pad = [...r.answers, ...new Array(Math.max(0, MAX_QUESTIONS - r.answers.length)).fill('')];
    lines.push([r.t, r.office, r.overall, ...pad, r.average, r.level, r.comment, r.college || '', r.program || ''].map(cell).join(','));
  }
  // The leading BOM makes Excel open accents and symbols correctly.
  return { __raw: '﻿' + lines.join('\r\n') + '\r\n', type: 'text/csv; charset=utf-8', filename: 'ua-feedback-' + today() + '.csv' };
});

route('GET', '/api/admin/export.json', async (ctx) => {
  requireRole(ctx, 'admin');
  const records = (await loadRecords()).map((r) => ({
    timestamp: r.t, office: r.office, overall: r.overall, answers: r.answers,
    average: r.average, classification: r.level, comment: r.comment, respondentCollege: r.college || '', respondentProgram: r.program || '',
  }));
  const backup = { system: 'UA Office Feedback', exportedAt: new Date().toISOString(), questionSets: Object.fromEntries(GROUPS.map((g) => [g.label, g.questions])), count: records.length, records };
  return { __raw: JSON.stringify(backup, null, 2), type: 'application/json; charset=utf-8', filename: 'ua-feedback-backup-' + today() + '.json' };
});

// ---------------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------------
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon', '.json': 'application/json',
};

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (e) { rel = '/'; }
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' https://accounts.google.com/gsi/client; " +
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com/gsi/style; " +
    "font-src https://fonts.gstatic.com; img-src 'self' data: https://*.googleusercontent.com; " +
    "connect-src 'self' https://accounts.google.com/gsi/; frame-src https://accounts.google.com/gsi/; frame-ancestors 'none'; base-uri 'none'",
};

const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  const url = new URL(req.url, 'http://localhost');

  if (!url.pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    return serveStatic(req, res, url.pathname);
  }

  const ctx = { req, res, url, ip: clientIp(req), cookies: [], body: {} };
  try {
    const fn = routes.get(req.method + ' ' + url.pathname);
    if (!fn) throw new HttpError(404, 'Not found.');
    if (req.method === 'POST') {
      if (!String(req.headers['content-type'] || '').includes('application/json')) throw new HttpError(415, 'Send JSON.');
      ctx.body = await readBody(req);
    }
    const result = await fn(ctx);
    if (ctx.cookies.length) res.setHeader('Set-Cookie', ctx.cookies);
    res.setHeader('Cache-Control', 'no-store');
    if (result && result.__raw !== undefined) {
      res.writeHead(200, { 'Content-Type': result.type, 'Content-Disposition': `attachment; filename="${result.filename}"` });
      return res.end(result.__raw);
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(result));
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    if (ctx.cookies.length) res.setHeader('Set-Cookie', ctx.cookies);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ error: status === 500 ? 'Something went wrong on the server.' : e.message }));
  }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
async function bootstrapAdmin() {
  const count = (await store.query('SELECT COUNT(*) AS c FROM admins')).rows[0].c;
  if (count > 0) return;
  let user = (process.env.ADMIN_USERNAME || '').trim().toLowerCase();
  let pass = process.env.ADMIN_PASSWORD || '';
  let generated = false;
  if (!user || pass.length < 8) {
    user = 'admin';
    pass = crypto.randomBytes(9).toString('base64url');
    generated = true;
  }
  const { salt, hash } = await makeCred(pass);
  await store.query('INSERT INTO admins (username, salt, hash, created_at) VALUES (?,?,?,?)', [user, salt, hash, new Date().toISOString()]);
  if (generated) {
    console.log('==============================================================');
    console.log(' First administrator created (shown only once):');
    console.log('   username: ' + user);
    console.log('   password: ' + pass);
    console.log(' Set ADMIN_USERNAME and ADMIN_PASSWORD to choose your own.');
    console.log('==============================================================');
  } else {
    console.log(`First administrator "${user}" created from ADMIN_USERNAME / ADMIN_PASSWORD.`);
  }
}

(async () => {
  try {
    for (const sql of SCHEMA) await store.query(sql);
    console.log('Storage: ' + store.kind);
    await bootstrapAdmin();
  } catch (e) {
    console.error('Could not start because the database is not working: ' + e.message);
    process.exit(1);
  }
  server.listen(PORT, '0.0.0.0', () => console.log(`UA Office Feedback is running on port ${PORT}`));
})();
