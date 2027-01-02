// Runs a copy of the server on a fresh database and checks voice calls with fake menus: node scripts/check-calls.js
const fs = require('fs'), os = require('os'), path = require('path');
const assert = require('assert'), crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const sqlite3 = require('sqlite3');

const root = path.join(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-calls-'));
const dbPath = path.join(dir, 'test.db');
const port = 18580, api = `http://127.0.0.1:${port}`;
const hashKey = 'k'.repeat(64);
const agent = 'UnityPlayer/6000.2.9f1 (UnityWebRequest/1.0, libcurl/8.10.1-DEV)';
const RING_MS = 1500, AWAY_MS = 12500, COLOR_MS = 400;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// A copy outside the repository: it cannot pull updates, and it never sees the real .env, keys or records.db
for (const file of fs.readdirSync(root))
    if (file.endsWith('.js') || file === 'knownModules.json' || file === 'domains.txt') fs.copyFileSync(path.join(root, file), path.join(dir, file));
fs.mkdirSync(path.join(dir, 'public'));
fs.mkdirSync(path.join(dir, 'admin'));

let server, log = '';
async function start() {
    const env = {
        ...process.env, NODE_PATH: process.env.NODE_PATH || path.join(root, 'node_modules'), DB_PATH: dbPath, PORT: String(port), DOMAINS_PORT: String(port + 50),
        HASH_KEY: hashKey, CALL_RING_MS: String(RING_MS), CALL_AWAY_MS: String(AWAY_MS), CALL_COLOR_MS: String(COLOR_MS)
    };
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
        this.name = name; this.key = name.repeat(32).slice(0, 32); this.id = Buffer.from(name).toString('hex').toUpperCase() + '123456';
        this.hash = crypto.createHmac('sha256', hashKey).update('friends:' + this.key).digest('hex');
        this.got = []; this.audio = []; this.ready = 0;
    }
    async connect(calls = true) {
        await sleep(Math.max(0, this.ready - Date.now()));
        this.socket = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'X-Iis-Key': this.key } });
        this.socket.on('message', (data, binary) => binary ? this.audio.push(Buffer.from(data)) : this.got.push(JSON.parse(data)));
        await new Promise((resolve, reject) => { this.socket.on('open', resolve); this.socket.on('error', reject); });
        this.ready = Date.now() + 10100; // The server's wait between connections
        this.presence(calls);
    }
    presence(calls) { this.send({ command: 'presence', userid: this.id, name: this.name, room: '', ...(calls === null ? {} : { calls }) }); }
    send(data) { this.socket.send(JSON.stringify(data)); }
    call(target) { this.send({ command: 'call', target: target.hash, color: 'FF8800' }); }
    accept(call) { this.send({ command: 'callaccept', call, color: '00ff00' }); }
    talk(sequence = 0, size = 150, kind = 1, loudness = 70) {
        const frame = Buffer.alloc(size, 7);
        frame[0] = kind; frame[1] = loudness; frame.writeUInt16LE(sequence, 2);
        this.socket.send(frame);
    }
    async next(command, test = () => true) {
        for (let i = 0; i < 150; i++) {
            const at = this.got.findIndex(m => m.command === command && test(m));
            if (at >= 0) return this.got.splice(0, at + 1).at(-1);
            await sleep(20);
        }
        throw new Error(`${this.name} never got ${command}, only ${JSON.stringify(this.got)}`);
    }
    reply(reason) { return this.next('callreply', m => m.reason === reason); }
    state(members, ringing = 0) { return this.next('callstate', m => m.members.length === members && m.ringing === ringing); }
}

// With fake sockets, because the system's own buffers hide a slow reader for a while
async function checkSlowReader() {
    const connectedClients = new Map();
    const calls = require('../calls')({ connectedClients, areFriends: async () => true, nameOf: () => 'x', remember: (table, key, value) => table.set(key, value) });
    const [a, b, c] = ['a', 'b', 'c'].map(letter => {
        const socket = { hash: letter.repeat(64), readyState: WebSocket.OPEN, bufferedAmount: 0, canCall: true, frames: 0, send(data) { if (Buffer.isBuffer(data)) this.frames++; else this.last = JSON.parse(data); } };
        connectedClients.set(socket.hash, socket);
        return socket;
    });
    for (const friend of [b, c]) {
        await calls.command(a.hash, a, { command: 'call', target: friend.hash });
        await calls.command(friend.hash, friend, { command: 'callaccept', call: friend.last.call });
    }
    const frame = Buffer.alloc(124, 1);
    calls.audio(a, frame);
    b.bufferedAmount = 9000;
    for (let i = 0; i < 5; i++) calls.audio(a, frame);
    b.bufferedAmount = 0;
    calls.audio(a, frame);
    assert.deepEqual([b.frames, c.frames], [2, 7]);
    for (const socket of [a, b, c]) { connectedClients.delete(socket.hash); await calls.command(socket.hash, socket, { command: 'callleave' }); }
}

// With fake sockets too, because only the order and the volume matter here
async function checkTalkers() {
    const connectedClients = new Map(), names = '01234567';
    const calls = require('../calls')({ connectedClients, areFriends: async () => true, nameOf: () => 'x', remember: (table, key, value) => table.set(key, value) });
    const people = [...names].map(letter => {
        const socket = { hash: letter.repeat(64), readyState: WebSocket.OPEN, bufferedAmount: 0, canCall: true, heard: [], send(data) { if (Buffer.isBuffer(data)) this.heard.push(data[4]); else this.last = JSON.parse(data); } };
        connectedClients.set(socket.hash, socket);
        return socket;
    });
    // Ringing too often has its own limit, so everyone calls the next one
    for (let i = 1; i < people.length; i++) {
        people[i - 1].callCommands = people[i].callCommands = () => true;
        await calls.command(people[i - 1].hash, people[i - 1], { command: 'call', target: people[i].hash });
        await calls.command(people[i].hash, people[i], { command: 'callaccept', call: people[i].last.call });
    }
    const talk = (person, loudness, kind = 1) => calls.audio(people[person], Buffer.from([kind, loudness, 0, 0, person, 1, 1]));
    const listener = people[7];
    const heard = () => listener.heard.splice(0).join('');

    for (let person = 0; person < 7; person++) talk(person, 70);
    assert.equal(heard(), '012');
    talk(3, 72); talk(0, 70);
    assert.equal(heard(), '0');
    // Louder takes the place of the quietest one, a click of it does not
    talk(1, 69); talk(3, 80); talk(3, 80); talk(3, 80); talk(1, 69); talk(0, 70);
    assert.equal(heard(), '130');
    // The end of a sentence makes room, and so does just stopping
    talk(0, 70, 2); talk(4, 50);
    assert.equal(heard(), '04');
    talk(5, 50);
    assert.equal(heard(), '');
    await sleep(350);
    talk(5, 50); talk(6, 50); talk(1, 0); talk(0, 50);
    assert.equal(heard(), '561');
    assert.deepEqual(people[5].heard.filter(person => person === 5), []);
    for (const person of people) await calls.command(person.hash, person, { command: 'callleave' });
}

async function run() {
    await checkSlowReader();
    await checkTalkers();
    await start();
    const names = ['ann', 'bob', 'cat', 'dan', 'eve', 'fay', 'gus', 'hal', 'ivy', 'old'];
    const all = names.map(name => new Client(name));
    const [a, b, c, d, e, , , , , old] = all;
    for (const client of all) await client.connect(client === old ? null : true);
    // Everyone is a friend of ann, bob is also one of cat. Dan and eve are not friends
    const pairs = [...all.slice(1).map(other => [a, other]), [b, c]];
    for (const [x, y] of pairs)
        await sql(`INSERT INTO friendships (user_hash, friend_hash, status) VALUES (?, ?, 'friend'), (?, ?, 'friend')`, [x.hash, y.hash, y.hash, x.hash]);
    while ((await sql('SELECT COUNT(*) n FROM user_data'))[0].n < all.length) await sleep(200);

    const join = async (from, to, members) => {
        from.call(to);
        const { call } = await to.next('callring', m => m.caller === from.hash);
        to.accept(call);
        for (const client of members) await client.state(members.length);
        return call;
    };
    const hangUp = async (who, other) => { who.send({ command: 'callleave' }); await other.next('callover'); };

    // No audio before the answer, then it arrives stamped with the sender's place
    a.call(b);
    await a.reply('ringing');
    const ring = await b.next('callring');
    assert.deepEqual(ring, { from: 'Server', command: 'callring', call: ring.call, caller: a.hash, others: 0 });
    a.talk(1); b.talk(1); c.talk(1);
    b.accept(ring.call);
    const state = await b.state(2);
    await a.state(2);
    assert.deepEqual(state.members.map(m => [m.name, m.color, m.away]), [['ann', 'ff8800', false], ['bob', '00ff00', false]]);
    assert(!JSON.stringify(state).includes(a.hash));
    assert.equal(a.audio.length + b.audio.length + c.audio.length, 0);
    a.talk(513); b.talk(5, 50, 2);
    await sleep(150);
    const expected = Buffer.alloc(150, 7); expected[0] = 1; expected[1] = state.members[0].slot; expected.writeUInt16LE(513, 2);
    assert(b.audio.length === 1 && b.audio[0].equals(expected));
    assert(a.audio.length === 1 && a.audio[0][1] === state.you && a.audio[0][0] === 2);
    a.audio = []; b.audio = [];

    // Busy, a color change, a third person, and someone outside hears and sends nothing
    c.call(b); await c.reply('busy');
    b.send({ command: 'callcolor', color: '<script>' });
    assert.equal((await a.next('callstate')).members[1].color, 'ffffff');

    // Colors that never stop changing are not sent every time, and the last one still arrives
    a.got = [];
    for (let i = 0; i < 3; i++) { b.send({ command: 'callcolor', color: '00000' + i }); await sleep(20); }
    await sleep(COLOR_MS + 100);
    assert.deepEqual(a.got.filter(m => m.command === 'callstate').map(m => m.members[1].color), ['000002']);
    await sleep(3000);
    await join(b, c, [a, b, c]);
    d.talk(1); c.talk(1);
    await sleep(150);
    assert.deepEqual([a, b, c, d].map(x => x.audio.length), [1, 1, 0, 0]);

    // Sizes that are not audio, and more frames than talking makes
    b.audio = [];
    a.talk(1, 301); a.talk(1, 4); a.talk(1, 0 + 5, 3);
    await sleep(100);
    assert.equal(b.audio.length, 0);
    for (let i = 0; i < 80; i++) a.talk(i);
    await sleep(300);
    assert(b.audio.length >= 18 && b.audio.length <= 35, `${b.audio.length} of 80 frames`);
    assert.equal(a.socket.readyState, WebSocket.OPEN);
    await sleep(1200);
    b.audio = [];
    for (let i = 0; i < 50; i++) a.talk(i, 300);
    await sleep(300);
    assert(b.audio.length >= 12 && b.audio.length <= 20, `${b.audio.length} of 50 big frames`);

    // Unfriending takes out who was invited by the other one, the rest goes on
    await sleep(1000);
    assert.equal((await fetch(api + '/unfrienduser', { method: 'POST', headers: { 'X-Iis-Key': b.key, 'User-Agent': agent }, body: JSON.stringify({ uid: c.hash }) })).status, 200);
    await c.next('callover');
    await a.state(2);

    // A dropped connection keeps its place for a while, the others see it, and talking goes on afterwards
    b.socket.terminate();
    assert.equal((await a.state(2)).members[1].away, true);
    a.talk(1);
    await b.connect();
    b.send({ command: 'callrejoin', call: ring.call, color: '00ff00' });
    assert.equal((await b.state(2)).members[1].away, false);
    b.audio = []; a.talk(2); await sleep(150);
    assert.equal(b.audio.length, 1);
    await hangUp(a, b);
    a.talk(1); await sleep(100);
    assert.equal(b.audio.length, 1);
    b.send({ command: 'callrejoin', call: ring.call }); await b.next('callover');

    // Declined, cancelled, answered too late, not answered, turned off, too old, a stranger
    a.call(b); let got = await b.next('callring');
    b.send({ command: 'calldecline', call: got.call });
    await a.reply('declined'); await a.next('callover');
    a.call(d); got = await d.next('callring');
    a.send({ command: 'callleave' });
    assert.equal((await d.next('callend')).reason, 'cancelled');
    d.accept(got.call); await d.next('callover');
    a.call(d); got = await d.next('callring');
    await a.reply('timeout'); await a.next('callover');
    assert.equal((await d.next('callend')).reason, 'timeout');
    d.presence(false);
    a.call(d); await a.reply('unavailable');
    d.presence(true);
    a.call(old); await a.reply('old');
    assert.deepEqual(old.got, []);
    d.call(e); await d.reply('notfriends');
    assert(!e.got.some(m => m.command === 'callring'));

    // Calling and hanging up right away never leaves a ring behind
    await sleep(3000);
    e.got = []; a.call(e); a.send({ command: 'callleave' });
    await sleep(300);
    assert(e.got.filter(m => m.command === 'callring').length === e.got.filter(m => m.command === 'callend').length);
    a.got = [];

    // Both at once is one call, and the rings of others are answered with busy
    const both = [new Promise(r => setTimeout(r, 0)).then(() => e.call(a)), new Promise(r => setTimeout(r, 0)).then(() => a.call(e))];
    await Promise.all(both);
    const [one, two] = [await a.state(2), await e.state(2)];
    assert.equal(one.call, two.call);
    await hangUp(e, a);
    d.call(a); old.call(a);
    got = await a.next('callring', m => m.caller === d.hash);
    a.accept(got.call); await a.state(2); await d.state(2);
    await old.reply('busy');
    await hangUp(d, a);

    // The same friend cannot be rung over and over
    for (let i = 0; i < 6; i++) { b.call(a); b.send({ command: 'callleave' }); await sleep(1100); }
    assert(b.got.filter(m => m.reason === 'limit').length >= 2);
    a.got = [];

    // Eight people, all talking: three of them are heard, what that costs, and a ninth does not fit
    await sleep(4000);
    const host = c;
    await sql(`DELETE FROM friendships`);
    for (const other of [a, ...all.slice(3)])
        await sql(`INSERT OR IGNORE INTO friendships (user_hash, friend_hash, status) VALUES (?, ?, 'friend'), (?, ?, 'friend')`, [host.hash, other.hash, other.hash, host.hash]);
    const group = [host];
    for (const other of [a, ...all.slice(3, 9)]) {
        group.push(other);
        await join(host, other, group);
        await sleep(600);
    }
    old.presence(true); host.call(old); await host.reply('full');
    for (const client of group) client.audio = [];
    const bytesIn = () => group.reduce((sum, client) => sum + client.socket._socket.bytesRead, 0);
    const costs = [];
    for (const talking of [1, 8]) {
        await sleep(400);
        const before = bytesIn();
        for (const client of group) client.audio = [];
        for (let i = 0; i < 25; i++) { for (const client of group.slice(0, talking)) client.talk(i); await sleep(80); }
        await sleep(200);
        const received = group.reduce((sum, client) => sum + client.audio.length, 0), frames = 25 * Math.min(talking, 3) * 7;
        assert(received > frames * 0.9 && received <= frames, `${received} of ${frames} frames`);
        costs.push((bytesIn() - before) / 25 * 12.5 / 1000);
    }

    // Someone who stops reading gets old audio dropped instead of queued, and the others notice nothing
    const slow = group[1], other = group[2];
    slow.socket._socket.pause();
    const before = other.audio.length;
    for (let i = 0; i < 100; i++) { for (const client of group) if (client !== slow) client.talk(i, 130); await sleep(40); }
    assert(other.audio.length - before > 100 * 2 * 0.9);
    slow.socket._socket.resume();

    // A stream of audio without a call ends the connection
    b.talk(1);
    for (let i = 0; i < 300; i++) b.talk(i);
    await sleep(300);
    assert.notEqual(b.socket.readyState, WebSocket.OPEN);
    assert.equal((await fetch(api + '/usercount')).status, 200);
    assert(!log.includes('Invalid command'), log);

    console.log(`8 people: ${costs[0].toFixed(1)} KB/s out with one talking, ${costs[1].toFixed(1)} KB/s with everyone talking at once, before TLS and TCP/IP`);
}

run().then(() => console.log('Voice calls: all checks passed'), error => {
    console.error(error); console.error(log.split('\n').slice(-15).join('\n')); process.exitCode = 1;
}).finally(async () => {
    if (server.exitCode === null) await stop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    process.exit();
});
