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

// Read-only server for static pages. Serves only files under public/.
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { minify, canMinify } = require('./minify');

const root = fs.realpathSync(path.join(__dirname, 'public'));

// Serve only allowed extensions (SVG is excluded because it can contain scripts)
const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.bat': 'application/octet-stream',
    '.ps1': 'application/octet-stream'

};

// Files that should be saved rather than shown
const downloadExtensions = new Set(['.bat', '.ps1']);

const securityHeaders = {
    'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://cdnjs.cloudflare.com; connect-src https://tianjo.cc; style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://fonts.googleapis.com; img-src 'self' data: https://tianjo.cc; font-src 'self' https://cdnjs.cloudflare.com https://fonts.gstatic.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
};

function send(response, status, body) {
    response.writeHead(status, { ...securityHeaders, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
    response.end(body);
}

// Validate the URL path and return a list of candidate file paths inside public/. Returns null if invalid
function candidates(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.length > 2048) return null;
    let pathname;
    try {
        pathname = decodeURIComponent(new URL(rawUrl, 'http://localhost').pathname);
    } catch {
        return null;
    }
    // Reject NUL, backslashes, and segments starting with a dot (.. and hidden files)
    if (pathname.includes('\0') || pathname.includes('\\')) return null;
    const segments = pathname.split('/').filter(Boolean);
    if (segments.some(s => s.startsWith('.'))) return null;

    const rel = ['llms.md', 'ai.md', 'ai.txt'].includes(segments.join('/')) ? 'llms.txt' : segments.join('/');
    if (rel === '' || rel === 'page') return ['index.html', 'page/index.html'];
    if (pathname.endsWith('/')) return [`${rel}/index.html`];
    return [rel, `${rel}/index.html`];
}

async function resolveFile(rawUrl) {
    const list = candidates(rawUrl);
    if (!list) return null;
    for (const rel of list) {
        let handle;
        try {
            const real = await fs.promises.realpath(path.join(root, rel)); // Also resolves symlinks
            if (!real.startsWith(root + path.sep)) continue;
            const type = mimeTypes[path.extname(real).toLowerCase()];
            if (!type) continue;
            handle = await fs.promises.open(real, 'r');
            const stat = await handle.stat();
            if (stat.isFile()) return { real, type, size: stat.size, handle };
        } catch { /* try the next candidate */ }
        if (handle) await handle.close().catch(() => {});
    }
    return null;
}

// Serves a static file for GET/HEAD. Returns true if the request was handled.
async function serveStatic(request, response) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return false;
    const host = String(request.headers.host || '');
    if (/^www\./i.test(host) && /^[a-z0-9.-]+(:\d+)?$/i.test(host)) {
        response.writeHead(301, { ...securityHeaders, Location: 'https://' + host.slice(4) + request.url, 'Content-Length': 0 });
        response.end();
        return true;
    }
    const file = await resolveFile(request.url);
    if (!file) return false;
    const extra = downloadExtensions.has(path.extname(file.real).toLowerCase()) ? { 'Content-Disposition': `attachment; filename="${path.basename(file.real)}"` } : {};
    const gzip = /^(text\/|application\/xml)/.test(file.type) && /\bgzip\b/.test(String(request.headers['accept-encoding'] || ''));
    const headers = { ...securityHeaders, ...extra, 'Content-Type': file.type, 'Cache-Control': 'public, max-age=300', Vary: 'Accept-Encoding' };
    if (canMinify(file.real)) {
        let body;
        try {
            body = await minify(file.real, await file.handle.readFile());
        } finally {
            await file.handle.close().catch(() => {});
        }
        if (gzip) headers['Content-Encoding'] = 'gzip'; else headers['Content-Length'] = body.length;
        response.writeHead(200, headers);
        if (request.method === 'HEAD') response.end();
        else if (gzip) zlib.gzip(body, (error, zipped) => error ? response.destroy() : response.end(zipped));
        else response.end(body);
        return true;
    }
    if (gzip) headers['Content-Encoding'] = 'gzip'; else headers['Content-Length'] = file.size;
    response.writeHead(200, headers);
    if (request.method === 'HEAD') { await file.handle.close().catch(() => {}); response.end(); return true; }
    const stream = file.handle.createReadStream().on('error', () => response.destroy());
    if (gzip) stream.pipe(zlib.createGzip()).pipe(response); else stream.pipe(response);
    return true;
}

const server = http.createServer(async (request, response) => {
    try {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
            response.setHeader('Allow', 'GET, HEAD');
            return send(response, 405, 'Method Not Allowed');
        }
        if (!await serveStatic(request, response)) send(response, 404, 'Not Found');
    } catch (error) {
        console.error('Frontend error:', error.message);
        if (!response.headersSent) send(response, 500, 'Internal Server Error');
    }
});

server.headersTimeout = 10000;
server.requestTimeout = 10000;
server.keepAliveTimeout = 5000;
server.maxHeadersCount = 50;

module.exports = { server, resolveFile, serveStatic };
