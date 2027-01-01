/*

Copyright (C) 2026  Goldentrophy Software
https://tianjo.cc/goldentrophy/iidk.online

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.

*/

// Telemetry admin dashboard on its own port.
//  - Listens on all interfaces but only answers clients on private networks (LAN, loopback, link-local) and requests whose Host is an
//    IP address, localhost, a .local name or a bare hostname. That blocks internet clients and DNS rebinding. ADMIN_ALLOW_PUBLIC=1 lifts the
//    client restriction (only do that behind your own HTTPS reverse proxy), and ADMIN_HOST can bind a single interface instead.
//  - On first launch it generates a username and password. Only salted scrypt hashes of them are kept (admin-auth.json).
//    The plain values go to admin-credentials.txt once so you can read them; delete that file after saving them.
//    To reset access, delete admin-auth.json and restart.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const util = require('util');
const net = require('net');
const { minify } = require('./minify');

const scrypt = util.promisify(crypto.scrypt);

const authFile = path.join(__dirname, 'admin-auth.json');
const credentialsFile = path.join(__dirname, 'admin-credentials.txt');
const assetRoot = path.join(__dirname, 'admin');

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
const KEY_LENGTH = 64;

const SESSION_IDLE_MS = 60 * 60 * 1000;
const SESSION_MAX_MS = 8 * 60 * 60 * 1000;
const MAX_SESSIONS = 5;

const LOGIN_MAX_FAILS = 5;                   // per IP before a lockout
const LOGIN_BASE_LOCK_MS = 15 * 60 * 1000;   // doubles per repeated lockout, capped at 24h
const LOGIN_MAX_LOCK_MS = 24 * 60 * 60 * 1000;
const GLOBAL_FAIL_WINDOW_MS = 10 * 60 * 1000;
const GLOBAL_FAIL_SLOWDOWN = 20;             // this many failures across all clients in the window slows every login down
const REQUEST_LIMIT = { windowMs: 60 * 1000, api: 120, assets: 60 };
const MAX_ADDRESSES = 20000;

const assets = {
    '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
    '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
    '/admin.js': { file: 'admin.js', type: 'text/javascript; charset=utf-8' },
    '/admin.css': { file: 'admin.css', type: 'text/css; charset=utf-8' },
    '/fonts/plex-sans-400.woff2': { file: 'fonts/ibm-plex-sans-latin-400-normal.woff2', type: 'font/woff2' },
    '/fonts/plex-sans-600.woff2': { file: 'fonts/ibm-plex-sans-latin-600-normal.woff2', type: 'font/woff2' },
    '/fonts/plex-mono-400.woff2': { file: 'fonts/ibm-plex-mono-latin-400-normal.woff2', type: 'font/woff2' },
    '/fonts/plex-mono-500.woff2': { file: 'fonts/ibm-plex-mono-latin-500-normal.woff2', type: 'font/woff2' }
};

const securityHeaders = {
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'X-Robots-Tag': 'noindex, nofollow',
    'Cache-Control': 'no-store'
};

// ---- Second factor: TOTP (RFC 6238, SHA-1, 6 digits, 30s steps), compatible with any authenticator app ----
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
    let bits = 0, value = 0, out = '';
    for (const byte of buffer) {
        value = (value << 8) | byte; bits += 8;
        while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; }
    }
    return bits ? out + BASE32[(value << (5 - bits)) & 31] : out;
}

function base32Decode(text) {
    let bits = 0, value = 0;
    const out = [];
    for (const ch of text.replace(/=+$/, '').toUpperCase()) {
        const index = BASE32.indexOf(ch);
        if (index < 0) continue;
        value = (value << 5) | index; bits += 5;
        if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
    }
    return Buffer.from(out);
}

function totpAt(secret, step) {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const digest = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
    const offset = digest[digest.length - 1] & 15;
    const code = (digest.readUInt32BE(offset) & 0x7fffffff) % 1000000;
    return String(code).padStart(6, '0');
}

// Accepts the current step and one either side for clock drift. Returns the matched step, or -1. A step can only be used once.
function verifyTotp(auth, code) {
    if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return -1;
    const now = Math.floor(Date.now() / 30000);
    let matched = -1;
    for (const step of [now - 1, now, now + 1]) {
        const expected = Buffer.from(totpAt(auth.totp, step));
        if (crypto.timingSafeEqual(expected, Buffer.from(code)) && step > (auth.totpLast || 0)) matched = step;
    }
    return matched;
}

const totpUri = secret => `otpauth://totp/iidk.online:admin?secret=${secret}&issuer=iidk.online&algorithm=SHA1&digits=6&period=30`;

// Older installs have a password but no second factor yet: add one and write it where the credentials were written
function ensureTotp(record) {
    if (record.totp) return record;
    record.totp = base32Encode(crypto.randomBytes(20));
    record.totpLast = 0;
    fs.writeFileSync(authFile, JSON.stringify(record, null, 2), { mode: 0o600 });
    fs.writeFileSync(path.join(__dirname, 'admin-totp.txt'),
        'Admin dashboard two-factor code (generated automatically).\n' +
        'Add it to an authenticator app (Google Authenticator, Aegis, 1Password...) using "enter a setup key" or the URI below,\n' +
        'then DELETE this file. Lost it? Delete admin-auth.json and restart to reset everything.\n\n' +
        `secret: ${record.totp}\nuri: ${totpUri(record.totp)}\n`,
        { mode: 0o600 });
    console.log('Admin two-factor secret generated: read admin-totp.txt in the backend folder, add it to an authenticator app, then delete it.');
    return record;
}

// ---- Credentials ----
async function ensureCredentials() {
    if (fs.existsSync(authFile)) return ensureTotp(JSON.parse(fs.readFileSync(authFile, 'utf8')));

    const username = 'admin-' + crypto.randomBytes(5).toString('hex');
    const password = crypto.randomBytes(24).toString('base64url');
    const userSalt = crypto.randomBytes(16);
    const passSalt = crypto.randomBytes(16);

    const record = {
        v: 2,
        userSalt: userSalt.toString('hex'),
        userHash: (await scrypt(username, userSalt, KEY_LENGTH, SCRYPT)).toString('hex'),
        passSalt: passSalt.toString('hex'),
        passHash: (await scrypt(password, passSalt, KEY_LENGTH, SCRYPT)).toString('hex'),
        totp: base32Encode(crypto.randomBytes(20)),
        totpLast: 0
    };

    fs.writeFileSync(authFile, JSON.stringify(record, null, 2), { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(credentialsFile,
        'Admin dashboard login (generated on first launch).\n' +
        'The server stores only salted hashes of the username and password. Save these somewhere safe, then DELETE this file.\n' +
        'Sign-in also needs a 6 digit code: add the two-factor secret below to an authenticator app (Google Authenticator, Aegis, 1Password...)\n' +
        'with "enter a setup key" or the URI.\n' +
        'Lost them? Delete admin-auth.json and restart to generate new ones.\n\n' +
        `username: ${username}\npassword: ${password}\n` +
        `two-factor secret: ${record.totp}\ntwo-factor uri: ${totpUri(record.totp)}\n`,
        { mode: 0o600, flag: 'wx' });
    console.log('Admin credentials generated: read admin-credentials.txt in the backend folder, then delete it.');
    return record;
}

// Hashes both fields every time so response time does not reveal which one was wrong
async function checkLogin(auth, username, password) {
    const [u, p] = await Promise.all([
        scrypt(username, Buffer.from(auth.userSalt, 'hex'), KEY_LENGTH, SCRYPT),
        scrypt(password, Buffer.from(auth.passSalt, 'hex'), KEY_LENGTH, SCRYPT)
    ]);
    const userOk = crypto.timingSafeEqual(u, Buffer.from(auth.userHash, 'hex'));
    const passOk = crypto.timingSafeEqual(p, Buffer.from(auth.passHash, 'hex'));
    return userOk && passOk;
}

function isPrivateAddress(address) {
    let a = String(address || '').toLowerCase().replace(/^::ffff:/, '');
    if (a === '::1') return true;
    if (/^fe[89ab][0-9a-f]:/.test(a) || /^f[cd][0-9a-f]{2}:/.test(a)) return true; // link-local and unique-local IPv6
    const m = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(a);
    if (!m) return false;
    const [x, y] = [Number(m[1]), Number(m[2])];
    return x === 10 || x === 127 || (x === 192 && y === 168) || (x === 172 && y >= 16 && y <= 31) || (x === 169 && y === 254);
}

function start({ firstPort, telemetry, crashes, livelog, hashIp }) {
    const host = process.env.ADMIN_HOST || '0.0.0.0';
    const allowPublic = process.env.ADMIN_ALLOW_PUBLIC === '1';
    const extraHosts = (process.env.ADMIN_ALLOWED_HOSTS || '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean);

    // Public deployment: Cloudflare -> tunnel -> VPS -> WireGuard -> this machine.
    // ADMIN_PUBLIC_HOST is the public name (admin.iidk.online). ADMIN_TRUSTED_PROXIES is the WireGuard address(es) the VPS connects from,
    // and only those peers are believed about the client IP (CF-Connecting-IP) and the HTTPS scheme.
    const publicHost = (process.env.ADMIN_PUBLIC_HOST || '').trim().toLowerCase();
    const trustedProxies = new Set((process.env.ADMIN_TRUSTED_PROXIES || '').split(',').map(a => a.trim().replace(/^::ffff:/i, '')).filter(Boolean));
    const trustProxy = !!publicHost || process.env.ADMIN_TRUST_PROXY === '1';
    if (publicHost && !trustedProxies.size)
        console.warn('ADMIN_PUBLIC_HOST is set but ADMIN_TRUSTED_PROXIES is not: any private-network peer will be believed about client IPs. Set it to the VPS WireGuard address.');

    const sessions = new Map();          // sha256(token) -> { created, last }
    const requestHits = new Map();       // ip -> { api: [], assets: [] }
    const loginState = new Map();        // ip -> { fails, lockedUntil, lockouts, last }
    const globalFails = [];
    let loginsInFlight = 0;
    let auth = null;

    const sha = value => crypto.createHash('sha256').update(value).digest('hex');
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    const peerAddress = request => String(request.socket.remoteAddress || '').replace(/^::ffff:/i, '');

    function trustedPeer(request) {
        return trustedProxies.size ? trustedProxies.has(peerAddress(request)) : isPrivateAddress(peerAddress(request));
    }

    // True when the request really came through the proxy chain: a trusted peer that supplied a valid Cloudflare client address
    function viaProxy(request) {
        return trustProxy && trustedPeer(request) && net.isIP(String(request.headers['cf-connecting-ip'] || '')) !== 0;
    }

    // HTTPS is decided by Cloudflare's headers, and only believed from a trusted peer
    function secureRequest(request) {
        if (!viaProxy(request)) return false;
        if (String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https') return true;
        try { return JSON.parse(request.headers['cf-visitor'] || '{}').scheme === 'https'; } catch { return false; }
    }

    // Only CF-Connecting-IP is believed (never X-Forwarded-For, which a client can prepend to)
    function clientIp(request) {
        return viaProxy(request) ? String(request.headers['cf-connecting-ip']) : peerAddress(request) || 'unknown';
    }

    // Says why a request was refused, at most once a minute per reason so a scanner cannot flood the log
    const deniedAt = new Map();
    function denied(reason) {
        const now = Date.now();
        if (now - (deniedAt.get(reason) || 0) < 60000) return;
        deniedAt.set(reason, now);
        if (deniedAt.size > 200) deniedAt.clear();
        console.log(`Admin request refused: ${reason}`);
    }

    function send(response, status, body, extra = {}) {
        const isString = typeof body === 'string';
        response.writeHead(status, {
            ...securityHeaders,
            'Content-Type': isString ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
            ...extra
        });
        response.end(isString ? body : JSON.stringify(body));
    }

    function limited(ip, bucket) {
        const now = Date.now();
        // Once the table is full, new addresses share 4096 entries
        if (requestHits.size >= MAX_ADDRESSES && !requestHits.has(ip)) ip = '#' + hashIp(ip).slice(0, 3);
        const entry = requestHits.get(ip) || { api: [], assets: [] };
        entry[bucket] = entry[bucket].filter(t => now - t < REQUEST_LIMIT.windowMs);
        if (entry[bucket].length >= REQUEST_LIMIT[bucket]) { requestHits.set(ip, entry); return true; }
        entry[bucket].push(now);
        requestHits.set(ip, entry);
        return false;
    }

    // ---- Sessions ----
    // Over HTTPS the cookie gets the __Host- prefix, so browsers only accept it with Secure, Path=/ and no Domain
    const cookieName = request => secureRequest(request) ? '__Host-adm_sid' : 'adm_sid';
    const cookieFlags = request => `HttpOnly; SameSite=Strict; Path=/${secureRequest(request) ? '; Secure' : ''}`;
    const agentHash = request => sha(String(request.headers['user-agent'] || '').slice(0, 300));

    function createSession(request) {
        const token = crypto.randomBytes(32).toString('base64url');
        if (sessions.size >= MAX_SESSIONS) {
            const oldest = [...sessions.entries()].sort((a, b) => a[1].created - b[1].created)[0];
            sessions.delete(oldest[0]);
        }
        sessions.set(sha(token), { created: Date.now(), last: Date.now(), agent: agentHash(request) });
        return `${cookieName(request)}=${token}; Max-Age=${SESSION_MAX_MS / 1000}; ${cookieFlags(request)}`;
    }

    function readToken(request) {
        const match = new RegExp(`(?:^|;\\s*)${cookieName(request)}=([A-Za-z0-9_-]{20,64})`).exec(request.headers.cookie || '');
        return match ? match[1] : null;
    }

    function getSession(request) {
        const token = readToken(request);
        if (!token) return null;
        const key = sha(token);
        const session = sessions.get(key);
        if (!session) return null;
        const now = Date.now();
        // A stolen cookie replayed from a different browser is refused
        if (session.agent !== agentHash(request)) { sessions.delete(key); return null; }
        if (now - session.last > SESSION_IDLE_MS || now - session.created > SESSION_MAX_MS) { sessions.delete(key); return null; }
        session.last = now;
        return { key, session };
    }

    // ---- Login throttling ----
    function lockRemaining(ip) {
        const state = loginState.get(ip);
        return state && state.lockedUntil > Date.now() ? state.lockedUntil - Date.now() : 0;
    }

    function recordFailure(ip) {
        const now = Date.now();
        const state = loginState.get(ip) || { fails: 0, lockedUntil: 0, lockouts: 0, last: now };
        state.fails++;
        state.last = now;
        if (state.fails >= LOGIN_MAX_FAILS) {
            state.lockouts++;
            state.fails = 0;
            state.lockedUntil = now + Math.min(LOGIN_BASE_LOCK_MS * 2 ** (state.lockouts - 1), LOGIN_MAX_LOCK_MS);
        }
        loginState.set(ip, state);
        globalFails.push(now);
    }

    function globalSlowdown() {
        const now = Date.now();
        while (globalFails.length && now - globalFails[0] > GLOBAL_FAIL_WINDOW_MS) globalFails.shift();
        return globalFails.length >= GLOBAL_FAIL_SLOWDOWN;
    }

    // ---- Request guards ----
    function hostAllowed(request) {
        const hostHeader = (request.headers.host || '').toLowerCase();
        if (!hostHeader) return false;
        // Through the tunnel only the public name is valid, so no other domain can be pointed at it
        if (viaProxy(request)) return hostHeader === publicHost;
        if (publicHost && hostHeader === publicHost) return false; // the public name must arrive through the proxy chain
        if (extraHosts.includes(hostHeader) || extraHosts.includes(hostHeader.replace(/:\d+$/, ''))) return true;
        // Only names a LAN device is reached by: localhost, an IP address, a .local name or a bare hostname.
        // Any other domain could be an attacker's name pointed at this machine (DNS rebinding).
        const name = hostHeader.replace(/:\d+$/, '');
        return name === 'localhost' || /^\[[0-9a-f:.]+\]$/.test(name) || /^\d{1,3}(\.\d{1,3}){3}$/.test(name) || /\.local$/.test(name) || /^[a-z0-9-]+$/.test(name);
    }

    function sameOrigin(request) {
        const fetchSite = request.headers['sec-fetch-site'];
        if (fetchSite && fetchSite !== 'same-origin') return false;

        const origin = request.headers.origin;
        if (!origin) return !secureRequest(request); // browsers always send Origin on a same-origin POST, so require it over the public site
        try { return new URL(origin).host.toLowerCase() === (request.headers.host || '').toLowerCase(); } catch { return false; }
    }

    function readJson(request, maxBytes = 2048) {
        return new Promise((resolve, reject) => {
            if (!/^application\/json\b/i.test(request.headers['content-type'] || '')) return reject(new Error('content-type'));
            let size = 0;
            const chunks = [];
            request.on('data', chunk => {
                size += chunk.length;
                if (size > maxBytes) { reject(new Error('too large')); request.destroy(); return; }
                chunks.push(chunk);
            });
            request.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new Error('json')); } });
            request.on('error', reject);
        });
    }

    async function serveAsset(request, response, pathname) {
        const asset = assets[pathname];
        if (!asset) return send(response, 404, 'Not Found');
        try {
            const file = path.join(assetRoot, asset.file);
            const body = await minify(file, await fs.promises.readFile(file));
            response.writeHead(200, { ...securityHeaders, 'Content-Type': asset.type, 'Content-Length': body.length });
            response.end(request.method === 'HEAD' ? undefined : body);
        } catch {
            send(response, 404, 'Not Found');
        }
    }

    async function handleLogin(request, response, ip) {
        const wait = lockRemaining(ip);
        if (wait) return send(response, 429, { error: 'Too many attempts. Try again later.' }, { 'Retry-After': String(Math.ceil(wait / 1000)) });

        if (loginsInFlight >= 2) return send(response, 429, { error: 'Busy. Try again shortly.' }, { 'Retry-After': '2' });

        let body;
        try { body = await readJson(request); } catch { return send(response, 400, { error: 'Bad request' }); }

        const username = typeof body.username === 'string' ? body.username.slice(0, 128) : '';
        const password = typeof body.password === 'string' ? body.password.slice(0, 256) : '';
        const code = typeof body.code === 'string' ? body.code.replace(/\s/g, '').slice(0, 8) : '';
        if (!username || !password) return send(response, 400, { error: 'Bad request' });

        loginsInFlight++;
        try {
            // Under a distributed guessing attack every attempt waits, and at most 2 run at once
            if (globalSlowdown()) await sleep(3000);

            // Password and code are both checked every time, so a wrong one is indistinguishable from the other
            const passwordOk = await checkLogin(auth, username, password);
            const step = verifyTotp(auth, code);
            const ok = passwordOk && step >= 0;
            if (!ok) {
                recordFailure(ip);
                console.log(`Admin login failed (${hashIp(ip).slice(0, 12)})`);
                await sleep(400 + Math.random() * 300);
                return send(response, 401, { error: 'Invalid credentials' });
            }

            // Burn this code so a replay of it is refused
            auth.totpLast = step;
            try { fs.writeFileSync(authFile, JSON.stringify(auth, null, 2), { mode: 0o600 }); } catch (e) { console.error('Could not save used two-factor step:', e.message); }

            loginState.delete(ip);
            console.log(`Admin login (${hashIp(ip).slice(0, 12)})`);
            send(response, 200, { ok: true }, { 'Set-Cookie': createSession(request) });
        } finally {
            loginsInFlight--;
        }
    }

    const server = http.createServer(async (request, response) => {
        const ip = clientIp(request);
        try {
            if (!allowPublic && !isPrivateAddress(peerAddress(request))) {
                denied(`403 peer ${peerAddress(request)} is not a private address`);
                return send(response, 403, 'Forbidden');
            }
            if (!hostAllowed(request)) {
                const cf = String(request.headers['cf-connecting-ip'] || '');
                denied(`421 host="${String(request.headers.host || '').slice(0, 80)}" peer=${peerAddress(request)} ` +
                    `publicHost=${publicHost || '(ADMIN_PUBLIC_HOST not set)'} trustedProxies=${trustedProxies.size ? [...trustedProxies].join('|') : '(any private peer)'} ` +
                    `peerTrusted=${trustedPeer(request)} cf-connecting-ip=${net.isIP(cf) ? 'valid' : cf ? 'invalid' : 'missing'}`);
                return send(response, 421, 'Misdirected Request');
            }

            if (viaProxy(request)) {
                // The public site is HTTPS only: refuse anything the edge says arrived over plain HTTP
                if (!secureRequest(request)) {
                    denied(`403 not https: x-forwarded-proto=${String(request.headers['x-forwarded-proto'] || 'missing').slice(0, 20)} cf-visitor=${String(request.headers['cf-visitor'] || 'missing').slice(0, 40)}`);
                    return send(response, 403, 'HTTPS required');
                }
                response.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
            }

            let url;
            try { url = new URL(request.url, 'http://admin.local'); } catch { return send(response, 400, 'Bad Request'); }
            const pathname = url.pathname;
            const isApi = pathname.startsWith('/api/');

            if (limited(ip, isApi ? 'api' : 'assets')) return send(response, 429, isApi ? { error: 'Rate limited' } : 'Rate limited', { 'Retry-After': '30' });

            if (!isApi) {
                if (request.method !== 'GET' && request.method !== 'HEAD') return send(response, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
                return serveAsset(request, response, pathname);
            }

            // State-changing calls must come from this origin's own script
            if (request.method === 'POST') {
                if (request.headers['x-requested-with'] !== 'admin' || !sameOrigin(request)) return send(response, 403, { error: 'Forbidden' });
            } else if (request.method !== 'GET') {
                return send(response, 405, { error: 'Method Not Allowed' }, { Allow: 'GET, POST' });
            }

            if (request.method === 'POST' && pathname === '/api/login') return handleLogin(request, response, ip);

            const current = getSession(request);

            if (request.method === 'POST' && pathname === '/api/logout') {
                if (current) sessions.delete(current.key);
                return send(response, 200, { ok: true }, { 'Set-Cookie': `${cookieName(request)}=; Max-Age=0; ${cookieFlags(request)}` });
            }

            if (request.method === 'GET' && pathname === '/api/session')
                return send(response, 200, { authenticated: !!current });

            if (!current) return send(response, 401, { error: 'Unauthorized' });

            if (request.method === 'GET' && pathname === '/api/summary')
                return send(response, 200, await telemetry.summary(url.searchParams.get('days'), url.searchParams.get('version')));

            if (request.method === 'GET' && pathname === '/api/crashes')
                return send(response, 200, await crashes.overview(url.searchParams.get('days'), url.searchParams.get('version'), url.searchParams.get('game')));

            if (request.method === 'GET' && pathname === '/api/log')
                return send(response, 200, await livelog.query({
                    after: url.searchParams.get('after'), limit: url.searchParams.get('limit'), type: url.searchParams.get('type'),
                    version: url.searchParams.get('version'), game: url.searchParams.get('game'), search: url.searchParams.get('q')
                }));

            if (request.method === 'GET' && pathname === '/api/crash') {
                const row = await crashes.detail(url.searchParams.get('id'));
                return row ? send(response, 200, row) : send(response, 404, { error: 'Not Found' });
            }

            send(response, 404, { error: 'Not Found' });
        } catch (error) {
            console.error('Admin error:', error.message);
            if (!response.headersSent) send(response, 500, { error: 'Internal Server Error' });
        }
    });

    server.headersTimeout = 10000;
    server.requestTimeout = 15000;
    server.keepAliveTimeout = 5000;
    server.maxHeadersCount = 50;

    setInterval(() => {
        const now = Date.now();
        for (const [key, s] of sessions) if (now - s.last > SESSION_IDLE_MS || now - s.created > SESSION_MAX_MS) sessions.delete(key);
        for (const [ip, s] of loginState) if (s.lockedUntil < now && now - s.last > LOGIN_BASE_LOCK_MS * 4) loginState.delete(ip);
        for (const [ip, e] of requestHits) {
            e.api = e.api.filter(t => now - t < REQUEST_LIMIT.windowMs);
            e.assets = e.assets.filter(t => now - t < REQUEST_LIMIT.windowMs);
            if (!e.api.length && !e.assets.length) requestHits.delete(ip);
        }
    }, 5 * 60 * 1000).unref();

    // Takes the first free port from firstPort upward
    function listen(port, triesLeft) {
        return new Promise((resolve, reject) => {
            const onError = error => {
                server.removeListener('listening', onListening);
                if (error.code === 'EADDRINUSE' && triesLeft > 0) resolve(listen(port + 1, triesLeft - 1));
                else reject(error);
            };
            const onListening = () => { server.removeListener('error', onError); resolve(port); };
            server.once('error', onError);
            server.once('listening', onListening);
            server.listen(port, host);
        });
    }

    return ensureCredentials().then(async record => {
        auth = record;
        const port = await listen(firstPort, 30);
        console.log(`Admin dashboard started on ${host}:${port} (private networks only${allowPublic ? ', public allowed' : ''})`);
        return { server, port };
    });
}

module.exports = { start };
