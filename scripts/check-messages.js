// Runs a copy of the server on a fresh database and checks friend messages end to end: node scripts/check-messages.js
const fs = require('fs'), os = require('os'), path = require('path');
const assert = require('assert'), crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const sqlite3 = require('sqlite3');

const root = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-messages-'));
const dbPath = path.join(dir, 'test.db');
const port = 18480, api = `http://127.0.0.1:${port}`;
const hashKey = 'k'.repeat(64);
const agent = 'UnityPlayer/6000.2.9f1 (UnityWebRequest/1.0, libcurl/8.10.1-DEV)';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// A copy outside the repository: it cannot pull updates, and it never sees the real .env, keys or records.db
for (const file of fs.readdirSync(root))
    if (file.endsWith('.js') || file === 'knownModules.json' || file === 'domains.txt') fs.copyFileSync(path.join(root, file), path.join(dir, file));
fs.mkdirSync(path.join(dir, 'public'));
fs.mkdirSync(path.join(dir, 'admin'));

let server, log = '';
async function start() {
    const env = { ...process.env, NODE_PATH: path.join(root, 'node_modules'), DB_PATH: dbPath, PORT: String(port), DOMAINS_PORT: String(port + 50), HASH_KEY: hashKey };
    server = spawn(process.execPath, ['index.js'], { cwd: dir, env });
    for (const stream of [server.stdout, server.stderr]) stream.on('data', chunk => { log += chunk; });
    for (let i = 0; i < 100; i++) {
        try { await fetch(api + '/usercount'); return; } catch { await sleep(100); }
    }
    throw new Error('Server did not start:\n' + log);
}
const stop = () => new Promise(resolve => { server.once('exit', resolve); server.kill(); });

async function sql(query, params = []) {
    const db = new sqlite3.Database(dbPath);
    db.configure('busyTimeout', 5000);
    try { return await new Promise((resolve, reject) => db.all(query, params, (e, rows) => e ? reject(e) : resolve(rows))); }
    finally { await new Promise(resolve => db.close(resolve)); }
}

class Client {
    constructor(name) {
        this.name = name; this.key = name.toLowerCase().repeat(32).slice(0, 32); this.id = Buffer.from(name).toString('hex').toUpperCase() + '123456';
        this.hash = crypto.createHmac('sha256', hashKey).update('friends:' + this.key).digest('hex');
        this.got = []; this.ready = 0;
    }
    async connect() {
        await sleep(Math.max(0, this.ready - Date.now()));
        this.socket = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'X-Iis-Key': this.key } });
        this.socket.on('message', data => this.got.push(JSON.parse(data)));
        await new Promise((resolve, reject) => { this.socket.on('open', resolve); this.socket.on('error', reject); });
        this.ready = Date.now() + 10100; // The server's wait between connections
        await this.send({ command: 'presence', userid: this.id, name: this.name, room: '' });
    }
    async send(data) {
        await sleep(Math.max(0, (this.next || 0) - Date.now()));
        this.next = Date.now() + 2600; // The server's wait between messages
        this.socket.send(JSON.stringify(data));
        await sleep(150);
    }
    say(target, message, extra = {}) { return this.send({ command: 'message', target: target.hash, message, color: 'FF8800', ...extra }); }
    async post(route, uid) {
        await sleep(1050);
        return (await fetch(api + route, { method: 'POST', headers: { 'X-Iis-Key': this.key, 'User-Agent': agent }, body: JSON.stringify({ uid }) })).status;
    }
    async history(target, query = '') {
        const response = await fetch(`${api}/friendmessages?uid=${target.hash ?? target}${query}`, { headers: { 'X-Iis-Key': this.key } });
        const body = await response.json();
        return { status: response.status, body, texts: body.messages?.map(m => m.message) };
    }
}

async function run() {
    await start();
    const [a, b, c] = ['ann', 'bob', 'cat'].map(name => new Client(name));
    await Promise.all([a, b, c].map(client => client.connect()));
    assert.equal(await a.post('/frienduser', b.id), 200);
    assert.equal(await b.post('/frienduser', a.id), 200);

    while ((await sql('SELECT COUNT(*) n FROM user_data'))[0].n < 3) await sleep(500);
    // Rooms: a join right after a leave wins, and a changed user ID (custom servers) still shows the room but is not claimed
    const seen = async () => (await (await fetch(api + '/getfriends', { headers: { 'X-Iis-Key': b.key } })).json()).friends[a.hash];
    for (const room of ['FIRST', '', 'SECOND']) a.socket.send(JSON.stringify({ command: 'presence', userid: a.id, name: 'ann', room }));
    await sleep(2700);
    assert.equal((await seen()).currentRoom, 'SECOND');
    a.socket.send(JSON.stringify({ command: 'presence', userid: 'ABCDEF0123456789', name: 'ann', room: 'CUSTOM' }));
    await sleep(2700);
    assert.equal((await seen()).currentRoom, 'CUSTOM');
    assert.equal((await seen()).currentUserID, a.id);

    // Friend requests on custom servers: to the other ID, from someone who reconnected with one, and a few quickly after each other
    const list = async who => (await (await fetch(api + '/getfriends', { headers: { 'X-Iis-Key': who.key } })).json());
    assert.equal(await c.post('/frienduser', 'ABCDEF0123456789'), 200);
    assert(a.hash in (await list(c)).outgoing && c.hash in (await list(a)).incoming);
    c.socket.close(); c.id = 'FEDCBA9876543210'; await c.connect(); await sleep(2700);
    const quick = (route, uid) => fetch(api + route, { method: 'POST', headers: { 'X-Iis-Key': c.key, 'User-Agent': agent }, body: JSON.stringify({ uid }) }).then(r => r.status);
    assert.equal(await quick('/unfrienduser', a.hash), 200);
    for (let i = 0; i < 4; i++) assert.equal(await quick('/frienduser', 'AAAAAAAAAAAAAA' + i), 200);
    for (let i = 0; i < 24; i++) await quick('/unfrienduser', 'f'.repeat(64));
    assert.equal(await quick('/frienduser', 'BBBBBBBBBBBBBB'), 429);

    // Images only go through after a yes, once, and only between friends
    const last = (who, command) => who.got.filter(m => m.command === command).pop();
    const quickly = async (who, data) => { who.socket.send(JSON.stringify(data)); await sleep(150); };
    const jpg = '/9j/' + 'A'.repeat(160000), pictureId = n => 'picture0' + n;
    await quickly(a, { command: 'imageoffer', target: b.hash, id: pictureId(1) });
    assert.equal(last(a, 'imagereply').reason, 'old');
    for (const who of [a, b, c]) who.socket.send(JSON.stringify({ command: 'presence', userid: who.id, name: who.name, room: '', images: true }));
    await sleep(300);
    await quickly(a, { command: 'imageoffer', target: b.hash, id: pictureId(2) });
    assert.equal(last(b, 'imageoffer').from, a.hash);
    await quickly(a, { command: 'image', target: b.hash, id: pictureId(2), data: jpg });
    await quickly(c, { command: 'imageanswer', target: a.hash, id: pictureId(2), accept: true });
    await quickly(a, { command: 'image', target: b.hash, id: pictureId(2), data: jpg });
    assert.equal(last(b, 'image'), undefined);
    await quickly(b, { command: 'imageanswer', target: a.hash, id: pictureId(2), accept: true });
    assert.equal(last(a, 'imagereply').reason, 'accepted');
    await quickly(a, { command: 'presence', userid: a.id, name: a.name, room: '', images: true });
    for (let i = 0; i < 2; i++) await quickly(a, { command: 'image', target: b.hash, id: pictureId(2), data: jpg });
    assert.equal(b.got.filter(m => m.command === 'image').length, 1);
    assert.equal(last(b, 'image').data, jpg);
    assert.equal(last(a, 'imagereply').reason, 'sent');
    await quickly(a, { command: 'imageoffer', target: b.hash, id: pictureId(3) });
    await quickly(b, { command: 'imageanswer', target: a.hash, id: pictureId(3), accept: false });
    assert.equal(last(a, 'imagereply').reason, 'declined');
    await quickly(a, { command: 'imageoffer', target: b.hash, id: pictureId(4) });
    await quickly(b, { command: 'imageanswer', target: a.hash, id: pictureId(4), accept: true });
    await quickly(a, { command: 'image', target: b.hash, id: pictureId(4), data: '<script>' });
    assert.equal(last(a, 'imagereply').reason, 'failed');
    await quickly(c, { command: 'imageoffer', target: b.hash, id: pictureId(5) });
    assert.equal(last(c, 'imagereply').reason, 'notfriends');
    for (let i = 5; i < 9; i++) await quickly(a, { command: 'imageoffer', target: b.hash, id: pictureId(i) });
    assert.equal(last(a, 'imagereply').reason, 'limit');
    for (const who of [a, b, c]) who.got = who.got.filter(m => !m.command.startsWith('image'));


    // Live, without the new field (old menus) and with it
    await a.say(b, 'secret hello');
    const { id, time, ...old } = b.got[0];
    assert.deepEqual(old, { command: 'message', from: a.hash, message: 'secret hello', color: 'ff8800' });
    assert(Number.isInteger(id) && Math.abs(Date.now() - time) < 5000);
    await b.say(a, 'reply <b>\u00e9\u{1F600}', { cid: 'abcdef123456' });
    assert.equal(a.got.length, 1);
    assert.equal(a.got[0].cid, undefined);

    // Offline receiver
    b.socket.close(); await sleep(100);
    await a.say(b, 'x'.repeat(600));
    assert.equal((await b.history(a)).texts.at(-1), 'x'.repeat(512));

    // Format, after, limit, both views
    let full = await b.history(a);
    assert.deepEqual(Object.keys(full.body.messages[0]), ['id', 'own', 'message', 'color', 'time', 'cid']);
    assert.deepEqual(full.body.messages.map(m => m.own), [false, true, false]);
    assert.equal(full.body.messages[1].cid, 'abcdef123456');
    assert.equal(full.texts[1], 'reply <b>\u00e9\u{1F600}');
    assert.equal((await a.history(b)).body.messages[1].cid, null);
    assert.deepEqual((await b.history(a, `&after=${id}`)).texts, full.texts.slice(1));
    assert.deepEqual((await b.history(a, `&after=${id}&limit=1`)).texts, full.texts.slice(1, 2));
    assert.deepEqual((await b.history(a, '&after=999999999')).texts, []);

    // Strangers, addresses without a key, bad input
    assert.equal((await c.history(a)).status, 403);
    assert.equal((await fetch(`${api}/friendmessages?uid=${a.hash}`)).status, 403);
    for (const query of ['&after=-1', '&after=abc', '&limit=0', '&limit=9999', '&after=1%20OR%201=1']) assert.equal((await b.history(a, query)).status, 400, query);
    assert.equal((await b.history('')).status, 400);
    assert.equal((await b.history("'%20OR%201=1--")).status, 403);
    await a.send({ command: 'message', target: b.hash, message: { text: 1 }, color: 'FF8800' });
    await a.send({ command: 'message', target: b.hash, message: 'no color' });
    await c.say(a, 'from a stranger');
    assert.equal((await sql('SELECT COUNT(*) n FROM friend_messages'))[0].n, 3);

    // One-way friendship: delivered as before, not stored, not readable
    await sql(`INSERT INTO friendships (user_hash, friend_hash, status) VALUES (?, ?, 'friend')`, [c.hash, b.hash]);
    await c.say(b, 'one way');
    assert.equal((await sql('SELECT COUNT(*) n FROM friend_messages'))[0].n, 3);
    assert.equal((await c.history(b)).status, 403);
    assert.equal((await b.history(c)).status, 403);

    // Nothing readable in the database files or the log
    for (const file of fs.readdirSync(dir).filter(f => f.startsWith('test.db'))) {
        const raw = fs.readFileSync(path.join(dir, file));
        for (const text of ['secret hello', 'reply <b>', 'xxxxxxxxxxxx']) assert(!raw.includes(text), file);
    }

    // Too old: hidden at once, removed at the next start. The rest survives a restart
    await sql('UPDATE friend_messages SET sent_at = sent_at - ? WHERE id = ?', [7 * 86400000 + 1000, id]);
    assert.deepEqual((await b.history(a)).texts, full.texts.slice(1));
    await stop(); await start();
    assert.equal((await sql('SELECT COUNT(*) n FROM friend_messages WHERE id = ?', [id]))[0].n, 0);
    assert.deepEqual((await b.history(a)).texts, full.texts.slice(1));

    // Newest 200 per pair, other pairs untouched
    a.next = 0; a.ready = 0;
    await a.connect();
    await sql(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250)
        INSERT INTO friend_messages (sender, receiver, message, color, sent_at) SELECT ?, ?, x'00', 'ffffff', ? FROM n`, [b.hash, a.hash, Date.now()]);
    await sql(`INSERT INTO friend_messages (sender, receiver, message, color, sent_at) VALUES ('p', 'q', x'00', 'ffffff', ?)`, [Date.now()]);
    await a.say(b, 'newest');
    assert.equal((await sql('SELECT COUNT(*) n FROM friend_messages WHERE sender != ?', ['p']))[0].n, 200);
    assert.equal((await sql('SELECT COUNT(*) n FROM friend_messages WHERE sender = ?', ['p']))[0].n, 1);
    assert.deepEqual((await b.history(a)).texts, ['newest']);

    // Rate limit, per person
    let limited = 0;
    for (let i = 0; i < 25; i++) if ((await b.history(a)).status === 429) limited++;
    assert(limited >= 5 && limited < 25, String(limited));
    assert.equal((await a.history(b)).status, 200);

    // Unfriending removes the chat for both
    assert.equal(await a.post('/unfrienduser', b.hash), 200);
    assert.equal((await sql('SELECT COUNT(*) n FROM friend_messages WHERE sender != ?', ['p']))[0].n, 0);
    assert.equal((await a.history(b)).status, 403);

    for (const text of ['secret hello', 'reply <b>', 'xxxxxxxxxxxx', 'newest']) assert(!log.includes(text));
    const plan = await sql('EXPLAIN QUERY PLAN SELECT id FROM friend_messages WHERE ((sender = 1 AND receiver = 2) OR (sender = 2 AND receiver = 1)) AND id > 3 ORDER BY id');
    assert(!plan.some(p => p.detail.startsWith('SCAN')), JSON.stringify(plan));
}

run().then(() => console.log('Friend messages: all checks passed'), error => {
    console.error(error); console.error(log.split('\n').slice(-15).join('\n')); process.exitCode = 1;
}).finally(async () => {
    if (server.exitCode === null) await stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    process.exit();
});
