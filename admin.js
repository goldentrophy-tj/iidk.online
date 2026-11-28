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
//  - Listens on loopback only unless ADMIN_HOST says otherwise (reach it over an SSH tunnel or a reverse proxy).
//  - On first launch it generates a username and password. Only salted scrypt hashes of them are kept (admin-auth.json).
//    The plain values go to admin-credentials.txt once so you can read them; delete that file after saving them.
//    To reset access, delete admin-auth.json and restart.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const util = require('util');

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

const assets = {
    '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
    '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
    '/admin.js': { file: 'admin.js', type: 'text/javascript; charset=utf-8' },
    '/admin.css': { file: 'admin.css', type: 'text/css; charset=utf-8' }
};

const securityHeaders = {
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'X-Robots-Tag': 'noindex, nofollow',
    'Cache-Control': 'no-store'
};

// ---- Credentials ----
async function ensureCredentials() {
    if (fs.existsSync(authFile)) return JSON.parse(fs.readFileSync(authFile, 'utf8'));

    const username = 'admin-' + crypto.randomBytes(5).toString('hex');
    const password = crypto.randomBytes(24).toString('base64url');
    const userSalt = crypto.randomBytes(16);
    const passSalt = crypto.randomBytes(16);

    const record = {
        v: 1,
        userSalt: userSalt.toString('hex'),
        userHash: (await scrypt(username, userSalt, KEY_LENGTH, SCRYPT)).toString('hex'),
        passSalt: passSalt.toString('hex'),
        passHash: (await scrypt(password, passSalt, KEY_LENGTH, SCRYPT)).toString('hex')
    };

    fs.writeFileSync(authFile, JSON.stringify(record, null, 2), { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(credentialsFile,
        'Admin dashboard login (generated on first launch).\n' +
        'Only salted hashes are stored by the server. Save these somewhere safe, then DELETE this file.\n' +
        'Lost them? Delete admin-auth.json and restart to generate new ones.\n\n' +
        `username: ${username}\npassword: ${password}\n`,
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

function start({ firstPort, telemetry, crashes, hashIp }) {
    const host = process.env.ADMIN_HOST || '127.0.0.1';
    const trustProxy = process.env.ADMIN_TRUST_PROXY === '1';
    const extraHosts = (process.env.ADMIN_ALLOWED_HOSTS || '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean);

    const sessions = new Map();          // sha256(token) -> { created, last }
    const requestHits = new Map();       // ip -> { api: [], assets: [] }
    const loginState = new Map();        // ip -> { fails, lockedUntil, lockouts, last }
    const globalFails = [];
    let loginsInFlight = 0;
    let auth = null;

    const sha = value => crypto.createHash('sha256').update(value).digest('hex');
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    function clientIp(request) {
        if (trustProxy) {
            const forwarded = request.headers['cf-connecting-ip'] || (request.headers['x-forwarded-for'] || '').split(',')[0].trim();
            if (forwarded) return forwarded;
        }
        return request.socket.remoteAddress || 'unknown';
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
        const entry = requestHits.get(ip) || { api: [], assets: [] };
        entry[bucket] = entry[bucket].filter(t => now - t < REQUEST_LIMIT.windowMs);
        if (entry[bucket].length >= REQUEST_LIMIT[bucket]) { requestHits.set(ip, entry); return true; }
        entry[bucket].push(now);
        requestHits.set(ip, entry);
        return false;
    }

    // ---- Sessions ----
    function cookieFlags(request) {
        const secure = trustProxy && request.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
        return `HttpOnly; SameSite=Strict; Path=/${secure}`;
    }

    function createSession(request) {
        const token = crypto.randomBytes(32).toString('base64url');
        if (sessions.size >= MAX_SESSIONS) {
            const oldest = [...sessions.entries()].sort((a, b) => a[1].created - b[1].created)[0];
            sessions.delete(oldest[0]);
        }
        sessions.set(sha(token), { created: Date.now(), last: Date.now() });
        return `adm_sid=${token}; Max-Age=${SESSION_MAX_MS / 1000}; ${cookieFlags(request)}`;
    }

    function readToken(request) {
        const match = /(?:^|;\s*)adm_sid=([A-Za-z0-9_-]{20,64})/.exec(request.headers.cookie || '');
        return match ? match[1] : null;
    }

    function getSession(request) {
        const token = readToken(request);
        if (!token) return null;
        const key = sha(token);
        const session = sessions.get(key);
        if (!session) return null;
        const now = Date.now();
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
    function hostAllowed(request, port) {
        const hostHeader = (request.headers.host || '').toLowerCase();
        if (!hostHeader) return false;
        if (extraHosts.includes(hostHeader) || extraHosts.includes(hostHeader.replace(/:\d+$/, ''))) return true;
        // Loopback names only by default, which blocks DNS rebinding against a local dashboard
        return [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`].includes(hostHeader);
    }

    function sameOrigin(request) {
        const origin = request.headers.origin;
        if (!origin) return true; // Same-origin fetches may omit it, and the custom header below already blocks cross-site forms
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
            const body = await fs.promises.readFile(path.join(assetRoot, asset.file));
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
        if (!username || !password) return send(response, 400, { error: 'Bad request' });

        loginsInFlight++;
        try {
            // Under a distributed guessing attack every attempt waits, and at most 2 run at once
            if (globalSlowdown()) await sleep(3000);

            const ok = await checkLogin(auth, username, password);
            if (!ok) {
                recordFailure(ip);
                console.log(`Admin login failed (${hashIp(ip).slice(0, 12)})`);
                await sleep(400 + Math.random() * 300);
                return send(response, 401, { error: 'Invalid credentials' });
            }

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
            const port = server.address() && server.address().port;
            if (!hostAllowed(request, port)) return send(response, 421, 'Misdirected Request');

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
                return send(response, 200, { ok: true }, { 'Set-Cookie': `adm_sid=; Max-Age=0; ${cookieFlags(request)}` });
            }

            if (request.method === 'GET' && pathname === '/api/session')
                return send(response, 200, { authenticated: !!current });

            if (!current) return send(response, 401, { error: 'Unauthorized' });

            if (request.method === 'GET' && pathname === '/api/summary')
                return send(response, 200, await telemetry.summary(url.searchParams.get('days'), url.searchParams.get('version')));

            if (request.method === 'GET' && pathname === '/api/crashes')
                return send(response, 200, await crashes.overview(url.searchParams.get('days'), url.searchParams.get('version')));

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
        console.log(`Admin dashboard started at http://${host === '0.0.0.0' ? 'localhost' : host}:${port}/`);
        return { server, port };
    });
}

module.exports = { start };
