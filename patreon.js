// Patreon login and live rooms for the menu.
// Login: the menu asks for a Discord OAuth link, the player approves it in a browser, and the callback checks the
// bot for a Patreon tier role before linking the player's PlayFab ID (the one their socket reported) to the install's key.
// Rooms: the bot pushes rooms here, they live ROOM_TTL_MS, and linked sockets get them over the websocket.
const fsp = require('fs').promises;
const crypto = require('crypto');

const LINKS_FILE = './patreon-links.json';
const ROOM_TTL_MS = 10 * 60 * 1000;
const LOGIN_TTL_MS = 10 * 60 * 1000;
const RENEW_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ROOMS = 200;
const ROOM_PRESS_COOLDOWN_MS = 5000; // per identity, same as the bot's Get Room Info button
const TRACKER_PRESS_COOLDOWN_MS = 4000;
const TRACKER_ROOMS_COOLDOWN_MS = 15000;
const TRACKER_ACTIONS = new Set(['cosmetic', 'nick', 'id', 'db', 'room', 'rooms', 'track', 'untrack', 'tracks']);
const TRACKER_KING_ACTIONS = new Set(['track', 'untrack', 'tracks']);
// Tiers that unlock the player tracker. The other tiers only get the in-game indicator, so the menu shows no tracker
// for them. Names match the bot's role names exactly.
const TRACKER_TIERS = new Set(['The King', 'Developer - PC', 'Developer - Quest', 'Contributor', 'The Cooler Supporter']);

module.exports = function createPatreon({ connectedClients, readServerData, addPatron, readRequestBody, remember, getSecretKey }) {
    const clientId = process.env.DISCORD_CLIENT_ID || '1436519874368114850';
    const clientSecret = process.env.DISCORD_CLIENT_SECRET || '';
    const redirectUri = process.env.PATREON_REDIRECT || 'https://iidk.online/patreon/callback';
    const botUrl = (process.env.BOT_API_URL || 'http://127.0.0.1:8792').replace(/\/$/, '');
    const botKey = process.env.BOT_API_KEY || '';

    const pending = new Map(); // state -> { ipHash, userid, at }
    const lastLogin = new Map(); // ipHash -> time
    const failures = new Map(); // ipHash -> { reason, at }
    const roomPresses = new Map(); // ipHash -> last time the room code was asked for
    const trackerPresses = new Map(); // ipHash -> last time a tracker command was sent to the bot
    setInterval(() => {
        const now = Date.now();
        for (const [key, at] of lastLogin) if (now - at > 5000) lastLogin.delete(key);
        for (const [key, f] of failures) if (now - f.at > LOGIN_TTL_MS) failures.delete(key);
        for (const [state, p] of pending) if (now - p.at > LOGIN_TTL_MS) pending.delete(state);
    }, 60000).unref();
    let rooms = []; // { id, at, audience, room, who, ...fields the menu shows }
    let links = null; // discordId -> { keyHash, userId }

    async function loadLinks() {
        if (links) return links;
        try { links = JSON.parse(await fsp.readFile(LINKS_FILE, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; links = {}; }
        return links;
    }

    async function saveLinks() {
        await fsp.writeFile(LINKS_FILE, JSON.stringify(links, null, 2), 'utf8');
    }

    async function botTier(discordId) {
        if (!botKey) throw new Error('BOT_API_KEY is not set');
        const res = await fetch(`${botUrl}/tier?user_id=${encodeURIComponent(discordId)}`, { headers: { 'X-Api-Key': botKey }, signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`bot answered ${res.status}`);
        return (await res.json()).tier || null;
    }

    // Every room code handed out is logged by the bot, the same as a Get Room Info press on Discord.
    async function logRoomPress(discordId, room, who, aired) {
        if (!botKey) return;
        try {
            await fetch(`${botUrl}/roompress`, {
                method: 'POST',
                headers: { 'X-Api-Key': botKey, 'Content-Type': 'application/json' },
                body: JSON.stringify({ discord_id: discordId, room_id: room.id, who, found: !!aired }),
                signal: AbortSignal.timeout(8000)
            });
        } catch (error) { console.error('Room press log failed:', error.message); }
    }

    function json(response, status, body) {
        response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    }

    function page(response, status, text) {
        const safe = text.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
        response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
            .end(`<!doctype html><meta charset="utf-8"><title>ii's Stupid Menu</title><body style="font-family:sans-serif;background:#111;color:#eee;text-align:center;padding-top:20vh"><h2>${safe}</h2>`);
    }

    // The patron entry this Discord account owns. The PlayFab ID is deliberately not part of the match: it is only ever
    // asserted by the client, so it must never decide who gets the tracker. The Discord ID comes from OAuth.
    const entryFor = (patrons, discordId) =>
        Array.isArray(patrons) ? patrons.find(p => String(p['discord-id']) === discordId || (typeof p['discord-id'] === 'number' && p['discord-id'] === Number(discordId))) : undefined;

    async function currentLink(ipHash) {
        const all = await loadLinks();
        const found = Object.entries(all).find(([, l]) => l.keyHash === ipHash);
        if (!found) return null;
        const [discordId, link] = found;
        const entry = entryFor((await readServerData()).patreon, discordId);
        return entry ? { discordId, link, entry } : null;
    }

    async function status(request, response, ipHash) {
        let current = await currentLink(ipHash);
        if (current && current.entry.expires - Date.now() < RENEW_WINDOW_MS) {
            try {
                const tier = await botTier(current.discordId);
                if (tier) {
                    await addPatron(current.link.userId, current.discordId, tier, current.entry.photo);
                    current = await currentLink(ipHash);
                }
            } catch (error) { console.error('Patreon renewal failed:', error.message); }
        }
        const failure = failures.get(ipHash);
        const waiting = [...pending.values()].some(p => p.ipHash === ipHash && Date.now() - p.at < LOGIN_TTL_MS);
        json(response, 200, {
            linked: !!current,
            tracker: !!current && TRACKER_TIERS.has(current.entry.tier),
            tier: current ? current.entry.tier : null,
            expires: current ? current.entry.expires : null,
            login: waiting ? 'waiting' : failure && Date.now() - failure.at < LOGIN_TTL_MS ? failure.reason : null
        });
    }

    async function startLogin(request, response, ipHash) {
        if (!clientSecret) return json(response, 503, { error: 'Patreon login is not configured.' });
        if (Date.now() - (lastLogin.get(ipHash) || 0) < 5000) return json(response, 429, { error: 'Slow down.' });
        remember(lastLogin, ipHash, Date.now());
        for (const [state, p] of pending) if (p.ipHash === ipHash || Date.now() - p.at > LOGIN_TTL_MS) pending.delete(state);
        failures.delete(ipHash);
        const state = crypto.randomBytes(24).toString('hex');
        remember(pending, state, { ipHash, at: Date.now() });
        const url = 'https://discord.com/oauth2/authorize?' + new URLSearchParams({ client_id: clientId, response_type: 'code', scope: 'identify', redirect_uri: redirectUri, state });
        json(response, 200, { url });
    }

    // The PlayFab ID this install says it is. Only trusted once the OAuth account it is attached to has proved the ID
    // through /link: an unlinked or unknown ID links nothing.
    async function callback(request, response) {
        const query = new URL(request.url, 'http://localhost').searchParams;
        const attempt = pending.get(query.get('state'));
        pending.delete(query.get('state'));
        if (!attempt || Date.now() - attempt.at > LOGIN_TTL_MS) return page(response, 400, 'This login link expired. Start again from the menu.');
        const fail = reason => { remember(failures, attempt.ipHash, { reason, at: Date.now() }); };
        if (!query.get('code')) { fail('denied'); return page(response, 400, 'Login was cancelled.'); }

        try {
            const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: 'authorization_code', code: query.get('code'), redirect_uri: redirectUri }),
                signal: AbortSignal.timeout(8000)
            });
            if (!tokenRes.ok) throw new Error(`token exchange ${tokenRes.status}`);
            const { access_token } = await tokenRes.json();
            const userRes = await fetch('https://discord.com/api/users/@me', { headers: { Authorization: `Bearer ${access_token}` }, signal: AbortSignal.timeout(8000) });
            if (!userRes.ok) throw new Error(`user lookup ${userRes.status}`);
            const user = await userRes.json();
            if (!/^\d{5,25}$/.test(user.id)) throw new Error('bad user id');

            const tier = await botTier(user.id);
            if (!tier) { fail('no_role'); return page(response, 403, 'No Patreon role found on your Discord account. Subscribe and link Patreon to Discord, then try again.'); }

            // /link is what ties a PlayFab ID to this Discord account, so it has to exist before a login can mean
            // anything. The ID comes from that stored entry, never from the request, so a login cannot claim someone
            // else's tracked ID.
            const patrons = (await readServerData()).patreon;
            // Older entries hold the Discord ID as a number, which JS rounds, so match both forms.
            const entry = (Array.isArray(patrons) ? patrons : [])
                .find(p => String(p['discord-id']) === user.id || (typeof p['discord-id'] === 'number' && p['discord-id'] === Number(user.id)));
            const userId = text(entry && entry['user-id'], 20);
            if (!userId) {
                fail('not_linked');
                return page(response, 403, 'This Discord account is not linked yet. Run /link in the Discord server with your user ID first, then log in here.');
            }

            const icon = user.avatar
                ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${user.avatar.startsWith('a_') ? 'gif' : 'png'}`
                : `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(user.id) >> 22n) % 6n)}.png`;
            if (!await addPatron(userId, user.id, tier, icon)) throw new Error('could not save the patron');

            const all = await loadLinks();
            for (const id of Object.keys(all)) if (all[id].keyHash === attempt.ipHash) delete all[id];
            all[user.id] = { keyHash: attempt.ipHash, userId };
            await saveLinks();
            failures.delete(attempt.ipHash);
            page(response, 200, `Linked as ${tier}. You can close this tab and go back to the game.`);
        } catch (error) {
            console.error('Patreon login failed:', error.message);
            fail('error');
            page(response, 502, 'Something went wrong. Try again from the menu.');
        }
    }

    function live() {
        const cutoff = Date.now() - ROOM_TTL_MS;
        rooms = rooms.filter(r => r.at > cutoff);
        return rooms;
    }

    const visible = (room, discordId) => !room.audience || room.audience.has(discordId);
    // The room code is never sent down: the menu has to ask for it one press at a time, like the bot's button.
    const wire = room => { const { audience, at, room: code, ...rest } = room; return { ...rest, age: Date.now() - at }; };

    async function myRooms(request, response, ipHash) {
        const current = await currentLink(ipHash);
        if (!current) return json(response, 403, { error: 'Not linked.' });
        if (!TRACKER_TIERS.has(current.entry.tier)) return json(response, 403, { error: 'The player tracker needs The Cooler Supporter tier or higher.' });
        json(response, 200, { rooms: live().filter(r => visible(r, current.discordId)).map(wire), ttl: ROOM_TTL_MS });
    }

    // One room code per press, with a cooldown, and every hand-out is logged. Without this the tracker was a free
    // room lookup: the code came down with the list and never touched the bot.
    async function roomInfo(request, response, ipHash) {
        const current = await currentLink(ipHash);
        if (!current) return json(response, 403, { error: 'Not linked.' });
        if (!TRACKER_TIERS.has(current.entry.tier)) return json(response, 403, { error: 'The player tracker needs The Cooler Supporter tier or higher.' });

        const wait = ROOM_PRESS_COOLDOWN_MS - (Date.now() - (roomPresses.get(ipHash) || 0));
        if (wait > 0) return json(response, 429, { error: 'Slow down!', retry: Math.ceil(wait / 1000) });

        const data = await readRequestBody(request, 1024);
        const id = typeof data.id === 'string' ? data.id.slice(0, 32) : '';
        const found = id ? live().find(r => r.id === id) : null;
        if (!found || !visible(found, current.discordId)) return json(response, 404, { error: 'That room is no longer listed.' });

        roomPresses.set(ipHash, Date.now());
        await logRoomPress(current.discordId, found, found.who, !!found.room);
        json(response, 200, {
            who: found.who, room: found.room, mode: found.mode, gameMode: found.gameMode,
            private: found.private, players: found.players, expires: Math.max(0, ROOM_TTL_MS - (Date.now() - found.at))
        });
    }

    // One /tracker command per press, with a cooldown, and every lookup is logged by the bot. The site checks the
    // OAuth-linked tier (The King for personal tracks); the bot does the lookup and its own per-user cooldown.
    async function trackerQuery(request, response, ipHash) {
        const current = await currentLink(ipHash);
        if (!current) return json(response, 403, { error: 'Not linked.' });
        if (!TRACKER_TIERS.has(current.entry.tier)) return json(response, 403, { error: 'The player tracker needs The Cooler Supporter tier or higher.' });

        let data;
        try { data = await readRequestBody(request, 1024); } catch { return json(response, 400, { error: 'Invalid request.' }); }
        const action = data && typeof data.action === 'string' ? data.action : '';
        if (!TRACKER_ACTIONS.has(action)) return json(response, 400, { error: 'Unknown tracker command.' });
        const q = data && typeof data.q === 'string' ? data.q.slice(0, 64) : null;
        if (TRACKER_KING_ACTIONS.has(action) && current.entry.tier !== 'The King')
            return json(response, 403, { error: 'This tracker command needs The King tier.' });

        const cooldown = action === 'rooms' ? TRACKER_ROOMS_COOLDOWN_MS : TRACKER_PRESS_COOLDOWN_MS;
        const wait = cooldown - (Date.now() - (trackerPresses.get(ipHash) || 0));
        if (wait > 0) return json(response, 429, { error: 'Slow down!', retry: Math.ceil(wait / 1000) });

        if (!botKey) return json(response, 503, { error: 'The tracker is not available.' });
        trackerPresses.set(ipHash, Date.now());

        let res;
        try {
            res = await fetch(`${botUrl}/tracker`, {
                method: 'POST',
                headers: { 'X-Api-Key': botKey, 'Content-Type': 'application/json' },
                body: JSON.stringify({ action, discord_id: current.discordId, q }),
                signal: AbortSignal.timeout(15000)
            });
        } catch (error) {
            console.error('Tracker query failed:', error.message);
            return json(response, 502, { error: 'Could not reach the tracker. Try again.' });
        }
        if (!res.ok) return json(response, 502, { error: 'Could not reach the tracker. Try again.' });
        let reply;
        try { reply = await res.json(); } catch { return json(response, 502, { error: 'Could not reach the tracker. Try again.' }); }
        json(response, 200, reply);

        if (reply && reply.error) return;
        const found = !!(reply && typeof reply.text === 'string' && reply.text.trim()
            && !/^(No users seen|No rooms joined|User not seen|You are not tracking)/.test(reply.text));
        fetch(`${botUrl}/trackerlog`, {
            method: 'POST',
            headers: { 'X-Api-Key': botKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({ discord_id: current.discordId, action, q, found }),
            signal: AbortSignal.timeout(8000)
        }).catch(() => {});
    }

    const text = (v, n) => typeof v === 'string' ? v.replace(/\p{Cc}/gu, '').slice(0, n) : null;

    // Bot push. audience is a list of Discord IDs (strings), or omitted for every linked patron.
    async function pushRooms(request, response) {
        const data = await readRequestBody(request, 64 * 1024);
        if (data.key !== getSecretKey()) return json(response, 401, { status: 401 });
        if (!Array.isArray(data.rooms)) return json(response, 400, { status: 400 });
        const audience = Array.isArray(data.audience) ? new Set(data.audience.map(String)) : null;
        const now = Date.now();
        const fresh = data.rooms.slice(0, 20).map(r => ({
            id: crypto.randomBytes(6).toString('hex'),
            at: now,
            audience,
            kind: data.kind === 'track' ? 'track' : 'important',
            who: text(r.who, 48) || 'Unknown',
            room: text(r.room, 12),
            mode: text(r.mode, 32),
            gameMode: text(r.gameMode, 32),
            private: r.private === true,
            players: Number.isInteger(r.players) ? r.players : null,
            joined: Number.isFinite(r.joined) ? r.joined : null
        })).filter(r => r.room);
        rooms = live().concat(fresh).slice(-MAX_ROOMS);

        const all = await loadLinks();
        const patrons = (await readServerData()).patreon;
        let delivered = 0;
        for (const [discordId, link] of Object.entries(all)) {
            const mine = fresh.filter(r => visible(r, discordId));
            const socket = connectedClients.get(link.keyHash);
            if (!mine.length || !socket || socket.readyState !== 1 || !entryFor(patrons, discordId)) continue;
            socket.send(JSON.stringify({ command: 'patreonroom', from: 'Server', rooms: mine.map(wire), ttl: ROOM_TTL_MS }));
            delivered++;
        }
        json(response, 200, { status: 200, delivered });
    }

    // Returns true when it handled the request.
    async function handle(request, response, ipHash) {
        const path = request.url.split('?')[0];
        if (request.method === 'GET' && path === '/patreon/status') await status(request, response, ipHash);
        else if (request.method === 'POST' && path === '/patreon/login') await startLogin(request, response, ipHash);
        else if (request.method === 'GET' && path === '/patreon/callback') await callback(request, response);
        else if (request.method === 'GET' && path === '/patreon/rooms') await myRooms(request, response, ipHash);
        else if (request.method === 'POST' && path === '/patreon/roominfo') await roomInfo(request, response, ipHash);
        else if (request.method === 'POST' && path === '/patreon/tracker') await trackerQuery(request, response, ipHash);
        else if (request.method === 'POST' && path === '/patreonrooms') await pushRooms(request, response);
        else return false;
        return true;
    }

    return { handle };
};
