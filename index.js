const http = require('http');
const fs = require('fs');
const path = require('path');

try {
    for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
        const m = line.match(/^\s*([\w.]+)\s*=\s*(.*?)\s*$/);
        if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
    }
} catch (e) { console.error('No .env loaded:', e.message); }

const server = http.createServer(async (req, res) => {
    try {
        const clientIp = req.headers['cf-connecting-ip'] || req.socket.remoteAddress;

        if (req.method === 'GET' && req.url === '/serverdata') {
            const response = {
                "menu-version": "8.3.0",
                "min-version": "0.0.0",
                "min-console-version": "0.0.0",
                "discord-invite": "https://discord.gg/iidk",
                "motd": `This menu has been discontinued. It will no longer be receiving updates, please switch to a community instance at crimsoncauldron.dev/instances.

Thank you for 2 years of service, I had fun, and I wish even the ones who hated me the best lives.  ~ crimsoncauldron
<alpha=128>{2} {0} {3}<alpha=255>`,
                "admins": [],
                "super-admins": [],
                "patreon": [],
                "detected-mods": [],
                "poll": "The menu has been discontinued. Please switch to a community instance at crimsoncauldron.dev/instances.",
                "option-a": "<3",
                "option-b": "Luv yall"
            };

            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(response));
            return;
        }

        if (req.method === 'GET' && (req.url === '/discord' || req.url === '/discord/') && process.env.DISCORD_LINK) {
            res.writeHead(302, { Location: process.env.DISCORD_LINK });
            res.end();
            return;
        }

        console.log(`${clientIp} ${req.method} ${req.url}`);
        res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 404, message: "404 Not Found" })); return;
    } catch (err) {
        console.error('Error processing request:', err.message);
        if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 500, error: err.message }));
        }
    }
});

const PORT = 8080;
server.listen(PORT, () => {
    console.log(`Server is running at http://localhost:${PORT}/`);
});