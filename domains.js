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

// Serves the signed domain list from domains.txt (base64(json) + "." + base64(signature)).
// The private key never touches this server; sign offline and replace domains.txt.
const http = require('http');
const fs = require('fs');
const path = require('path');

const file = path.join(__dirname, 'domains.txt');

function load() {
    const record = fs.readFileSync(file, 'utf8').trim();
    const [payload, signature] = record.split('.');
    const data = JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
    return JSON.stringify({ serial: data.serial, domains: data.domains, resources: data.resources || [], signature, record });
}

const server = http.createServer((request, response) => {
    let body;
    let status = 200;
    try {
        if (request.method !== 'GET' && request.method !== 'HEAD') status = 405;
        else if (request.url.split('?')[0] !== '/') status = 404;
        else body = load();
    } catch (error) {
        console.error('Domain list unavailable:', error.message);
        status = 503;
    }

    if (status !== 200) body = JSON.stringify({ error: status });
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
    });
    response.end(request.method === 'HEAD' ? undefined : body);
});

module.exports = { server };
