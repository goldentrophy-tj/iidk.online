/*

I apologize to future developers.

Copyright (C) 2027  Goldentrophy Software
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

require('dotenv').config();

const http = require('http');
const https = require('https');
const fsp = require('fs').promises;
const ws = require('ws');
const crypto = require('crypto');
const net = require('net');
const { exec, execFile, spawn } = require('child_process');
const util = require('util');
const sqlite3 = require("sqlite3").verbose();

// Redact the working directory and user name so they do not appear in logs
{
    const os = require('os');
    const secretStrings = new Set([__dirname, process.cwd(), os.homedir()]);
    let userName = '';
    try { userName = os.userInfo().username; } catch {}
    const userNameRegex = userName && userName !== 'root'
        ? new RegExp(`(?<![A-Za-z0-9_-])${userName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`, 'g') : null;
    const secretsSorted = [...secretStrings].filter(s => s && s !== '/' && s.length > 1).sort((a, b) => b.length - a.length);
    const redact = s => {
        for (const h of secretsSorted) s = s.split(h).join('[path]');
        return userNameRegex ? s.replace(userNameRegex, '[user]') : s;
    };
    for (const m of ['log', 'info', 'warn', 'error']) {
        const original = console[m].bind(console);
        console[m] = (...args) => original(redact(util.format(...args)));
    }
}

const execAsync = util.promisify(exec);
const execFileAsync = util.promisify(execFile);

const db = new sqlite3.Database(process.env.DB_PATH || './records.db');
const dbGet = util.promisify(db.get.bind(db));
const dbAll = util.promisify(db.all.bind(db));
const dbRun = util.promisify(db.run.bind(db));

db.configure("busyTimeout", 5000);
// Tuned for a large records.db (tested design target: multi-GB). WAL lets readers run during writes and avoids the
// rollback journal; the cache and memory map keep hot pages in RAM so a spinning disk is not hit per row.
db.serialize(() => {
    db.run("PRAGMA journal_mode=WAL");
    db.run("PRAGMA synchronous=NORMAL");
    db.run("PRAGMA cache_size=-131072");        // 128 MB page cache
    db.run("PRAGMA mmap_size=4294967296");      // map up to 4 GB of the file through the OS page cache
    db.run("PRAGMA temp_store=MEMORY");
    // Checkpoints run on their own connection below. This is only a fallback (about 200 MB) if those stop working
    db.run("PRAGMA wal_autocheckpoint=50000");
});

// A checkpoint on the main connection holds its mutex while the disk syncs, which can freeze the whole site for seconds
// on a busy drive. PASSIVE never blocks readers or writers.
const checkpointDb = new sqlite3.Database(process.env.DB_PATH || './records.db');
let checkpointRunning = false;
setInterval(() => {
    if (checkpointRunning) return;
    checkpointRunning = true;
    const startedAt = Date.now();
    checkpointDb.get("PRAGMA wal_checkpoint(PASSIVE)", (error, row) => {
        checkpointRunning = false;
        const ms = Date.now() - startedAt;
        if (error) console.error('Checkpoint failed:', error.message);
        else if (ms > 1000) console.log(`Slow checkpoint (${ms}ms): ${row.checkpointed} of ${row.log} pages`);
    });
}, Number(process.env.CHECKPOINT_INTERVAL_MS) || 240000);

db.on('profile', (sql, time) => {
    if (time > 300) {
        // Literals are blanked so no user data ends up in the log
        console.log(`Slow SQL query (${time}ms): ${sql.replace(/'(?:[^']|'')*'/g, '?').replace(/\s+/g, ' ').trim().slice(0, 160)}`);
    }
});

// Slow statistics reads get their own connection too, so other requests do not queue behind them
const statsDb = new sqlite3.Database(process.env.DB_PATH || './records.db');
statsDb.configure("busyTimeout", 5000);
statsDb.run("PRAGMA query_only=ON");
const statsAll = util.promisify(statsDb.all.bind(statsDb));

let banWebhook = process.env.BANDATA_WEBHOOK_URL || ''; // Not use
let secretKey = process.env.SECRET_KEY || '';
let hashKey = process.env.HASH_KEY || '';
if (!hashKey) {
    const keyFile = require('path').join(__dirname, 'hash.key');
    try {
        hashKey = require('fs').readFileSync(keyFile, 'utf8').trim();
    } catch { }
    if (hashKey.length < 32) {
        hashKey = require('crypto').randomBytes(32).toString('hex');
        require('fs').writeFileSync(keyFile, hashKey, { mode: 0o600 });
        console.warn('HASH_KEY is not set: generated one in hash.key. Set HASH_KEY to keep identity hashes stable across machines.');
    }
}
let voteData = { "a-votes": [], "b-votes": [] };
let serverData = '{"error":"No data available"}';
let playerIdMap = {};

const voteFilePath = './votes.json';

const bannedUrls = [
    "anotheraxiom.site", "anotheraxiem.site", "wadawdawdaw.click", "seralyth.lol",
    "sentinelhook.lol", "95.217.1.57", "israelauth.site", "api.anotheraxion.com",
    "seralythreborn.onrender.com"
];

const { createTelemetry } = require('./telemetry');
const { createCrashes } = require('./crashes');
const { createLiveLog } = require('./livelog');
const livelog = createLiveLog({ dbRun, dbAll });
const telemetry = createTelemetry({ dbRun, dbAll, dbGet, statsAll, hashKey, livelog });
const crashes = createCrashes({ dbRun, dbAll, dbGet, hashKey, livelog });
const installGate = require('./installGate').createInstallGate();
let adminServer = null;

async function initFriendDb() {
    await dbRun(`
        CREATE TABLE IF NOT EXISTS user_data (
            ip_hash TEXT PRIMARY KEY,
            userid TEXT NOT NULL,
            last_seen INTEGER NOT NULL
        )
    `);

    await dbRun(`
        CREATE INDEX IF NOT EXISTS idx_userid ON user_data(userid)
    `);

    // Added after the first release. The error is expected when the column already exists
    await dbRun('ALTER TABLE user_data ADD COLUMN nickname TEXT').catch(() => {});

    // Create records at startup, because without it every cache flush crashes
    await dbRun(`
        CREATE TABLE IF NOT EXISTS records (
            id TEXT NOT NULL,
            nickname TEXT,
            room TEXT,
            cosmetics TEXT,
            color TEXT,
            platform TEXT,
            timestamp INTEGER NOT NULL,
            raw_json TEXT NOT NULL,
            PRIMARY KEY (id, room)
        )
    `);

    await dbRun(`
        CREATE TABLE IF NOT EXISTS friendships (
            user_hash TEXT NOT NULL,
            friend_hash TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('friend', 'outgoing', 'incoming')),
            created_at INTEGER DEFAULT (strftime('%s', 'now') * 1000),
            PRIMARY KEY (user_hash, friend_hash, status)
        )
    `);

    await dbRun(`
        CREATE INDEX IF NOT EXISTS idx_friend_lookup ON friendships(friend_hash, status)
    `);

    // The user ID a pending request was sent to. The error is expected when the column already exists
    await dbRun('ALTER TABLE friendships ADD COLUMN target_userid TEXT').catch(() => {});

    await dbRun(`
        CREATE TABLE IF NOT EXISTS friend_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sender TEXT NOT NULL,
            receiver TEXT NOT NULL,
            message BLOB NOT NULL,
            color TEXT NOT NULL,
            cid TEXT,
            sent_at INTEGER NOT NULL
        )
    `);

    await dbRun(`
        CREATE INDEX IF NOT EXISTS idx_friend_messages_pair ON friend_messages(sender, receiver, id)
    `);

    await dbRun(`
        CREATE INDEX IF NOT EXISTS idx_friend_messages_time ON friend_messages(sent_at)
    `);

    setTimeout(purgeOldFriends, 60000);
    setInterval(purgeOldFriends, 24 * 60 * 60 * 1000);

    await purgeFriendMessages();
    setInterval(purgeFriendMessages, 10 * 60 * 1000);
}

async function purgeOldFriends() {
    // Delete old friend data
    const oneMonthAgo = Date.now() - (30 * 24 * 60 * 60 * 1000);

    try {
        await dbRun(`
            DELETE FROM friendships
            WHERE created_at < ?
        `, [oneMonthAgo]);

        console.log(`Deleted old friend data (older than 1 month)`);
    } catch (error) {
        console.error('Error while deleting old friend data:', error.message);
    }

    // The friendships that just expired take their messages with them
    await dbRun(`
        DELETE FROM friend_messages
        WHERE NOT EXISTS (SELECT 1 FROM friendships WHERE user_hash = sender AND friend_hash = receiver AND status = 'friend')
           OR NOT EXISTS (SELECT 1 FROM friendships WHERE user_hash = receiver AND friend_hash = sender AND status = 'friend')
    `).catch(error => console.error('Error while deleting messages of old friends:', error.message));
}

// ---- Friend messages: kept for a week so a chat can be loaded again, and so an offline friend still gets them ----
const MESSAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MESSAGES_PER_PAIR = 200;
const MESSAGES_TOTAL = 1000000;
const messageKey = crypto.createHmac('sha256', hashKey).update('friend-messages').digest();

// The pair is authenticated too, so a row cannot be moved into someone else's chat
function encryptMessage(text, sender, receiver) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', messageKey, iv).setAAD(Buffer.from(`${sender}:${receiver}`));
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
}

function decryptMessage(data, sender, receiver) {
    try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', messageKey, data.subarray(0, 12), { authTagLength: 16 })
            .setAAD(Buffer.from(`${sender}:${receiver}`)).setAuthTag(data.subarray(12, 28));
        return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
        return null; // Written with another HASH_KEY
    }
}

async function purgeFriendMessages() {
    try {
        await dbRun('DELETE FROM friend_messages WHERE sent_at < ?', [Date.now() - MESSAGE_TTL_MS]);
        await dbRun('DELETE FROM friend_messages WHERE id <= (SELECT MAX(id) FROM friend_messages) - ?', [MESSAGES_TOTAL]);
    } catch (error) {
        console.error('Friend message purge failed:', error.message);
    }
}

// Returns { id, time }, or null when it was not stored: the two are not friends both ways, or the database failed.
// The friendship is checked inside the insert, so a message cannot slip in while the pair is being unfriended.
async function storeFriendMessage(sender, receiver, text, color, cid) {
    try {
        const time = Date.now();
        const [row] = await dbAll(`
            INSERT INTO friend_messages (sender, receiver, message, color, cid, sent_at)
            SELECT ?, ?, ?, ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM friendships WHERE user_hash = ? AND friend_hash = ? AND status = 'friend')
              AND EXISTS (SELECT 1 FROM friendships WHERE user_hash = ? AND friend_hash = ? AND status = 'friend')
            RETURNING id
        `, [sender, receiver, encryptMessage(text, sender, receiver), color, cid, time, sender, receiver, receiver, sender]);
        if (!row) return null;

        await dbRun(`
            DELETE FROM friend_messages
            WHERE ((sender = ? AND receiver = ?) OR (sender = ? AND receiver = ?))
              AND id <= (
                SELECT id FROM friend_messages
                WHERE (sender = ? AND receiver = ?) OR (sender = ? AND receiver = ?)
                ORDER BY id DESC LIMIT 1 OFFSET ?
              )
        `, [sender, receiver, receiver, sender, sender, receiver, receiver, sender, MESSAGES_PER_PAIR]);
        return { id: row.id, time };
    } catch (error) {
        console.error('Error while storing a friend message:', error.message);
        return null;
    }
}

// Oldest first. The caller must have checked the friendship.
async function getFriendMessages(userHash, friendHash, after, limit) {
    const rows = await dbAll(`
        SELECT id, sender, receiver, message, color, cid, sent_at FROM friend_messages
        WHERE ((sender = ? AND receiver = ?) OR (sender = ? AND receiver = ?)) AND id > ? AND sent_at >= ?
        ORDER BY id LIMIT ?
    `, [userHash, friendHash, friendHash, userHash, after, Date.now() - MESSAGE_TTL_MS, limit]);

    return rows.map(row => {
        const own = row.sender === userHash;
        return {
            id: row.id,
            own,
            message: decryptMessage(row.message, row.sender, row.receiver),
            color: row.color,
            time: row.sent_at,
            cid: own ? row.cid : null
        };
    }).filter(entry => entry.message !== null);
}

async function checkFriendship(userHash, friendHash) {
    try {
        const friendRelation = await dbGet(`
            SELECT 1 FROM friendships
            WHERE user_hash = ? AND friend_hash = ? AND status = 'friend'
            LIMIT 1
        `, [userHash, friendHash]);

        return !!friendRelation;
    } catch (error) {
        console.error('Error while checking friend relationship:', error.message);
        return false;
    }
}

async function init() {
    if (banWebhook) {
        console.log('Ban webhook configured');
    } else {
        console.log('Ban webhook is not configured.');
    }

    if (secretKey) {
        console.log('Secret key configured');
    } else {
        console.log('Secret key is not configured.');
    }

    if (hashKey) {
        console.log('Hash key configured');
    } else {
        console.log('Hash key is not configured.');
    }

    async function writeVoteFile() {
        try {
            // Written beside the real file and swapped in, so a kill halfway through cannot empty the votes
            await fsp.writeFile(voteFilePath + '.tmp', JSON.stringify(voteData, null, 2), 'utf8');
            await fsp.rename(voteFilePath + '.tmp', voteFilePath);
            console.log(`File written successfully: ${new Date().toLocaleTimeString()}`);
        } catch (error) {
            console.error('Error while writing file:', error);
        }
    }

    try {
        const voteString = (await fsp.readFile(voteFilePath, 'utf8')).trim();
        voteData = JSON.parse(voteString);
        console.log('Vote data loaded');
    } catch (e) {
        console.log('Vote file is missing or invalid. Creating a new one.');
        voteData = { "a-votes": [], "b-votes": [] };
        await writeVoteFile();
    }

    setInterval(writeVoteFile, 60000);

    function purgeOldTimestamps() {
        const now = Date.now();

        console.log('Running hourly cleanup...');

        for (const dir in activeRooms) {
            if (now - activeRooms[dir].timestamp > (30 * 60 * 1000)) {
                delete activeRooms[dir];
            }
        }

        console.log('Hourly cleanup complete');
    }

    setInterval(purgeOldTimestamps, 60 * 60 * 1000);

    const clientTables = [
        [voteIntervals, 60 * 60 * 1000], [ttsRequestTimes, 1000], [friendFetchTimes, 60000], [friendHistoryTimes, 60000],
        [friendChangeTimes, 60000], [bannedIps, 1800000], [socketIntervals, 2500], [connectIntervals, 10000], [userIdLocks, userIdLockTimeout],
        [calls.ringTimes, calls.RING_WINDOW_MS]
    ];
    setInterval(() => {
        const now = Date.now();
        for (const [table, ttl] of clientTables) {
            for (const [key, value] of table) {
                if (now - (value.timestamp ?? [value].flat().at(-1)) >= ttl) table.delete(key);
            }
        }
    }, 60000);

    await refreshServerData();

    try {
        const fileContent = (await fsp.readFile('./playerids.txt', 'utf8')).trim();
        const lines = fileContent.split('\n');
        for (const line of lines) {
            const [id, name] = line.split(';');
            if (id && name) {
                playerIdMap[id.trim()] = name.trim();
            }
        }
        console.log('Loaded player ID map');
    } catch (e) {
        console.log('Player ID file does not exist.');
    }

    await initFriendDb();
    console.log('Initialized friend database');

    await telemetry.init();
    await crashes.init();
    await livelog.init();
    console.log('Initialized telemetry');
}

async function addVote(choice, userId) {
    if (choice !== 'a-votes' && choice !== 'b-votes') {
        throw new Error('Must be "a-votes" or "b-votes"');
    }

    if (voteData['a-votes'].includes(userId) || voteData['b-votes'].includes(userId)) {
        console.log(`User ${userId} has already voted.`);
        return false;
    }

    const totalVotes = voteData['a-votes'].length + voteData['b-votes'].length;
    if (totalVotes < 10000) {
        voteData[choice].push(userId);
    }

    console.log(`User ${userId} voted for ${choice}`);
    return true;
}

async function resetVotes() {
    voteData = { "a-votes": [], "b-votes": [] };
    console.log('Votes have been reset');
}

function getVoteCounts() {
    return JSON.stringify({
        "a-votes": voteData["a-votes"].length,
        "b-votes": voteData["b-votes"].length
    });
}

// Who a friends request or socket belongs to: the install's key if it sent one (so a shared VPN address is not one person),
// otherwise the address, which is what older menus rely on. The key is only ever stored as a hash.
function identityOf(request, ipAddress) {
    const key = request.headers['x-iis-key'];
    if (typeof key === 'string' && /^[A-Za-z0-9]{32,64}$/.test(key))
        return crypto.createHmac('sha256', hashKey).update('friends:' + key).digest('hex');
    return hashIp(ipAddress);
}

function hashIp(ipAddress) {
    const hashValue = crypto.createHmac('sha256', hashKey).update(ipAddress).digest();
    return hashValue.toString('hex');
}

const PATRON_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// Tier name (sent by the Discord bot) -> menu color; unknown tiers get no color (menu falls back to white)
const PATRON_COLORS = {
    "The King": "#9819ed",
    "Developer - PC": "#fdbd8b",
    "Developer - Quest": "#93beff",
    "Contributor": "#5dadec",
    "The Cooler Supporter": "#ffde90",
    "Supporter": "#ffcc4d",
    "Donor": "#c4c9c8"
};
const defaultServerData = { patreon: [], poll: null, "option-a": null, "option-b": null };

// Read serverdata.json. If it does not exist, create it with the default contents
async function readServerData() {
    let rawData;
    try {
        rawData = await fsp.readFile("./serverdata.json", "utf8");
    } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        console.log('serverdata.json not found. Creating it with default contents.');
        await fsp.writeFile("./serverdata.json", JSON.stringify(defaultServerData, null, 2), "utf8");
        return { ...defaultServerData };
    }
    // If the JSON is broken, throw instead of overwriting (so manual edits are not lost)
    return JSON.parse(rawData);
}

let serverDataLoaded = false, serverDataRefreshedAt = 0, serverDataTurn = 0;

async function refreshServerData() {
    const turn = ++serverDataTurn;
    serverDataRefreshedAt = Date.now();
    try {
        const serverDataContents = await readServerData();
        if (Array.isArray(serverDataContents.patreon)) {
            // Drop expired patron links; entries without "expires" (legacy) never expire
            const live = serverDataContents.patreon.filter(p => !p.expires || p.expires > Date.now());
            if (live.length !== serverDataContents.patreon.length) {
                serverDataContents.patreon = live;
                await fsp.writeFile("./serverdata.json", JSON.stringify(serverDataContents, null, 2), "utf8");
            }
        }
        if (turn !== serverDataTurn) return; // A newer refresh started meanwhile and has the newer file
        serverData = JSON.stringify(serverDataContents);
        serverDataLoaded = true;
        console.log('Loaded server data');
    } catch (e) {
        console.log(`Failed to load server data. ${serverDataLoaded ? 'Keeping the last good copy.' : 'Using defaults.'}`);
    }
}

// Requests are answered from memory and never wait for the disk. Manual edits of serverdata.json are picked up in the background.
const SERVER_DATA_MAX_AGE = 10 * 1000;
function refreshServerDataInBackground() {
    if (Date.now() - serverDataRefreshedAt > SERVER_DATA_MAX_AGE) refreshServerData();
}

const voteIntervals = new Map();
const ttsRequestTimes = new Map();
const friendFetchTimes = new Map();
const friendHistoryTimes = new Map();
const friendChangeTimes = new Map();
const bannedIps = new Map();
const activeRooms = {};
const MAX_REMEMBERED = 50000;

// A full table drops the tenth that was written the longest ago, in one go because a Map skips its deleted entries slowly
function remember(table, key, value) {
    table.delete(key);
    if (table.size >= MAX_REMEMBERED) {
        for (const oldest of table.keys()) {
            if (table.size <= MAX_REMEMBERED * 0.9) break;
            table.delete(oldest);
        }
    }
    table.set(key, value);
}

// Older entries hold the ID as a JSON number, which JS rounds, so they only match through the same rounding
const sameDiscord = (stored, id) => String(stored) === id || (typeof stored === 'number' && stored === Number(id));

async function addPatron(userId, discordId, name, icon) {
    discordId = String(discordId);
    try {
        const serverDataContents = await readServerData();
        if (!Array.isArray(serverDataContents.patreon)) return false;

        const newEntry = {
            "user-id": userId,
            "discord-id": discordId,
            name: name,
            tier: name,
            color: PATRON_COLORS[name],
            "photo": icon,
            expires: Date.now() + PATRON_TTL_MS
        };

        const index = serverDataContents.patreon.findIndex(
            p => sameDiscord(p["discord-id"], discordId)
        );

        if (index !== -1) {
            serverDataContents.patreon[index] = newEntry;
        } else {
            serverDataContents.patreon.push(newEntry);
        }

        await fsp.writeFile(
            "./serverdata.json",
            JSON.stringify(serverDataContents, null, 2),
            "utf8"
        );

        await refreshServerData();
        return newEntry.expires;
    } catch (error) {
        console.log(error.toString());
        return false;
    }
}

async function removePatron(discordId) {
    discordId = String(discordId);
    try {
        const serverDataContents = await readServerData();
        if (!Array.isArray(serverDataContents.patreon)) return false;
        const originalLength = serverDataContents.patreon.length;
        serverDataContents.patreon = serverDataContents.patreon.filter(admin => !sameDiscord(admin["discord-id"], discordId));
        if (serverDataContents.patreon.length === originalLength) return false;
        await fsp.writeFile("./serverdata.json", JSON.stringify(serverDataContents, null, 2), "utf8");
        await refreshServerData();
        return true;
    } catch (error) {
        return false;
    }
}

async function setPoll(pollText, optionA, optionB) {
    try {
        const serverDataContents = await readServerData();
        serverDataContents.poll = pollText;
        serverDataContents["option-a"] = optionA;
        serverDataContents["option-b"] = optionB;
        await fsp.writeFile("./serverdata.json", JSON.stringify(serverDataContents, null, 2), "utf8");
        await refreshServerData();
        await resetVotes();
        return true;
    } catch (error) {
        console.log(error.toString());
        return false;
    }
}

function isInvalidId(id) {
  const isTooShort = id.length <= 10;
  const hasLowercase = /[a-z]/.test(id);
  const hasInvalidChars = /[^0-9A-F]/.test(id);

  return isTooShort || hasLowercase || hasInvalidChars;
}

function formatDateTime(timestamp) {
    const date = new Date(timestamp);
    const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const monthName = monthNames[date.getMonth()];
    const day = date.getDate();
    const year = date.getFullYear();
    let hour = date.getHours();
    const minute = String(date.getMinutes()).padStart(2, '0');
    const second = String(date.getSeconds()).padStart(2, '0');
    const meridiem = hour >= 12 ? 'PM' : 'AM';
    hour = hour % 12;
    hour = hour ? hour : 12;
    return `${monthName} ${day}, ${year} ${hour}:${minute}:${second} ${meridiem}`;
}

const recordQueue = [];
const maxQueueSize = 100;

function queueRecord(id, nickname, room, cosmetics, color = null, platform = null, timestamp = null) {
    if (!timestamp) timestamp = Date.now();
    const record = { id, nickname, room, cosmetics, color: color, platform, timestamp };
    record.raw_json = JSON.stringify(record);
    recordQueue.push(record);
    if (recordQueue.length >= maxQueueSize) {
        flushRecordQueue();
    }
}

let flushingFlag = false;
async function flushRecordQueue() {
    if (!recordQueue || recordQueue.length === 0 || flushingFlag) return;

    console.log("Attempting to flush the cache");

    const recordsToFlush = [...recordQueue];
    recordQueue.length = 0;

    flushingFlag = true;
    try {
        const statement = db.prepare(`
            INSERT INTO records (id, nickname, room, cosmetics, color, platform, timestamp, raw_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id, room) DO UPDATE SET
                nickname = excluded.nickname, cosmetics = excluded.cosmetics, color = excluded.color,
                platform = excluded.platform, timestamp = excluded.timestamp, raw_json = excluded.raw_json
        `);
        const statementRun = util.promisify(statement.run.bind(statement));
        const statementFinalize = util.promisify(statement.finalize.bind(statement));

        try {
            await dbRun("BEGIN TRANSACTION");
            for (const record of recordsToFlush) {
                await statementRun([record.id, record.nickname, record.room, record.cosmetics, record.color, record.platform, record.timestamp, record.raw_json]);
            }
            await statementFinalize();
            await dbRun("COMMIT");
            console.log(`Flushed ${recordsToFlush.length} records to the database.`);
        } catch (error) {
            console.error("SQLite transaction error:", error.message);
            await dbRun("ROLLBACK").catch(error2 => console.error("Rollback failed:", error2.message));
        }
    } catch (error) {
        console.error("SQLite pre-transaction error:", error.message);
    }

    flushingFlag = false;
}

setInterval(() => {
    if (recordQueue.length > 0) {
        flushRecordQueue();
    }
}, 30000);

process.on('exit', () => flushRecordQueue());
process.on('SIGINT', () => { flushRecordQueue().then(() => process.exit(0)); });
process.on('SIGTERM', () => { flushRecordQueue().then(() => process.exit(0)); });

const recordCache = {};
const recordCacheTtl = 60 * 1000;

async function getLatestRecord(id) {
    const now = Date.now();
    if (recordCache[id] && (now - recordCache[id].timestamp < recordCacheTtl)) {
        return recordCache[id].data;
    }
    const query = `SELECT raw_json FROM records WHERE id = ? ORDER BY timestamp DESC LIMIT 1`;
    try {
        const row = await dbGet(query, [id]);
        if (!row) return null;
        const parsed = JSON.parse(row.raw_json);
        recordCache[id] = { timestamp: now, data: parsed };
        return parsed;
    } catch (error) {
        console.error("SQLite error:", error.message);
        return null;
    }
}

async function getLatestRecords(idList) {
    const now = Date.now();
    const result = {};
    const idsToQuery = [];
    idList.forEach(id => {
        if (recordCache[id] && (now - recordCache[id].timestamp < recordCacheTtl)) {
            result[id] = recordCache[id].data;
        } else {
            idsToQuery.push(id);
        }
    });

    if (idsToQuery.length === 0) return result;

    const placeholder = idsToQuery.map(() => '?').join(',');
    const query = `
        SELECT r1.id, r1.raw_json FROM records r1
        INNER JOIN (SELECT id, MAX(timestamp) AS max_ts FROM records WHERE id IN (${placeholder}) GROUP BY id) r2
        ON r1.id = r2.id AND r1.timestamp = r2.max_ts`;

    try {
        const rows = await dbAll(query, idsToQuery);
        rows.forEach(row => {
            try {
                const parsed = JSON.parse(row.raw_json);
                result[row.id] = parsed;
                recordCache[row.id] = { timestamp: now, data: parsed };
            } catch (e) {
                result[row.id] = null;
            }
        });
        idsToQuery.forEach(id => { if (!(id in result)) result[id] = null; });
        return result;
    } catch (error) {
        console.error("SQLite error:", error.message);
        idsToQuery.forEach(id => result[id] = null);
        return result;
    }
}

const userDataCache = new Map();
const friendRelationCache = new Map();
const userDataWriteQueue = [];
const maxUserDataQueueSize = 100;
const userDataCacheTtl = 5 * 60 * 1000;

setInterval(async () => {
    if (userDataWriteQueue.length > 0) {
        await flushUserData();
    }
}, 15000);

process.on('exit', () => flushUserData());
process.on('SIGINT', () => { flushUserData().then(() => process.exit(0)); });
process.on('SIGTERM', () => { flushUserData().then(() => process.exit(0)); });

async function flushUserData() {
    if (userDataWriteQueue.length === 0 || flushingFlag) return;

    console.log("Attempting to flush user data");

    flushingFlag = true;
    const queueToFlush = [...userDataWriteQueue];
    userDataWriteQueue.length = 0;

    try {
        const statement = db.prepare(`
            INSERT INTO user_data (ip_hash, userid, last_seen, nickname)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(ip_hash) DO UPDATE SET
                userid = excluded.userid,
                last_seen = excluded.last_seen,
                nickname = excluded.nickname
        `);
        const statementRun = util.promisify(statement.run.bind(statement));
        const statementFinalize = util.promisify(statement.finalize.bind(statement));

        await dbRun("BEGIN TRANSACTION");
        for (const entry of queueToFlush) {
            await statementRun([entry.ipHash, entry.userid, entry.lastSeen, entry.nickname]);
        }
        await statementFinalize();
        await dbRun("COMMIT");
        console.log(`Flushed ${queueToFlush.length} user data entries to the database.`);
    } catch (error) {
        console.error("User data flush error:", error.message);
        await dbRun("ROLLBACK").catch(error2 => console.error("Rollback failed:", error2.message));
    }

    flushingFlag = false;
}

// Helper: get ipHash from userid (check the cache first)
async function getHashFromUserId(userId) {
    // Check the cache first
    for (const [ipHash, data] of userDataCache.entries()) {
        if (data.userid === userId && (Date.now() - data.cachedAt) < userDataCacheTtl) {
            return ipHash;
        }
    }

    // Cache miss - query the database
    const row = await dbGet(`
        SELECT ip_hash FROM user_data WHERE userid = ? ORDER BY last_seen DESC LIMIT 1
    `, [userId]);

    // If found, update the cache
    if (row) {
        remember(userDataCache, row.ip_hash, {
            userid: userId,
            lastSeen: Date.now(),
            cachedAt: Date.now()
        });
    }

    return row?.ip_hash || null;
}

// Helper: get userid from ipHash (check the cache first)
async function getUserIdFromHash(ipHash) {
    // Check the cache first
    const cached = userDataCache.get(ipHash);
    if (cached && (Date.now() - cached.cachedAt) < userDataCacheTtl) {
        return cached.userid;
    }

    // Cache miss - query the database
    const row = await dbGet(`
        SELECT userid FROM user_data WHERE ip_hash = ? LIMIT 1
    `, [ipHash]);

    // If found, update the cache
    if (row) {
        remember(userDataCache, ipHash, {
            userid: row.userid,
            lastSeen: Date.now(),
            cachedAt: Date.now()
        });
    }

    return row?.userid || null;
}

// Helper: check whether the user exists in the database (check the cache first)
async function userExists(ipHash) {
    // Check the cache first
    if (userDataCache.has(ipHash)) {
        const cached = userDataCache.get(ipHash);
        if ((Date.now() - cached.cachedAt) < userDataCacheTtl) {
            return true;
        }
    }

    // Cache miss - query the database
    const row = await dbGet(`
        SELECT 1 FROM user_data WHERE ip_hash = ? LIMIT 1
    `, [ipHash]);

    return !!row;
}

// Helper: check whether two users are friends (cached)
async function checkFriendshipCached(userHash, friendHash) {
    const cacheKey = `${userHash}:${friendHash}`;

    // Check the cache first
    const cached = friendRelationCache.get(cacheKey);
    if (cached && (Date.now() - cached.cachedAt) < userDataCacheTtl) {
        return cached.isFriend;
    }

    try {
        const friendRelation = await dbGet(`
            SELECT 1 FROM friendships
            WHERE user_hash = ? AND friend_hash = ? AND status = 'friend'
            LIMIT 1
        `, [userHash, friendHash]);

        const isFriend = !!friendRelation;

        // Update the cache
        remember(friendRelationCache, cacheKey, {
            isFriend: isFriend,
            cachedAt: Date.now()
        });

        return isFriend;
    } catch (error) {
        console.error('Error while checking friend relationship:', error.message);
        return false;
    }
}

function invalidateFriendCache(userHash, friendHash) {
    friendRelationCache.delete(`${userHash}:${friendHash}`);
    friendRelationCache.delete(`${friendHash}:${userHash}`);
}

setInterval(() => {
    const now = Date.now();

    for (const [key, value] of userDataCache.entries()) {
        if (now - value.cachedAt > userDataCacheTtl) {
            userDataCache.delete(key);
        }
    }

    for (const [key, value] of friendRelationCache.entries()) {
        if (now - value.cachedAt > userDataCacheTtl) {
            friendRelationCache.delete(key);
        }
    }

    for (const id in recordCache) {
        if (now - recordCache[id].timestamp > recordCacheTtl) {
            delete recordCache[id];
        }
    }
}, 60000);

// What each connected client last reported: its user ID, display name and room code. Memory only,
// dropped when the socket closes. The user ID and name are also kept in user_data for the friend list.
const presence = new Map();

function cleanPresence(data) {
    const userid = String(data.userid ?? '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 20);
    if (!userid || isInvalidId(userid)) return null;
    const name = String(data.name ?? '').replace(/\p{Cc}/gu, '').trim().slice(0, 32);
    const room = String(data.room ?? '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 12);
    return { userid, name, room };
}

// A connection (IP hash) keeps the user ID it first reported for an hour, and cannot take an ID
// that another connected client is using. Returns false when the report is refused,
// or 'second' when the ID is free and only the hour is in the way, like on custom servers.
const userIdLocks = new Map();
const userIdLockTimeout = 60 * 60 * 1000;

// A user ID belongs to the first connection that claimed it. Another connection can only take it over
// after the owner has been gone this long, so knowing someone's ID is not enough to become them.
const userIdOwnerIdle = 30 * 24 * 60 * 60 * 1000;

async function setPresence(ipHash, report) {
    for (const [otherHash, other] of presence) {
        if (otherHash !== ipHash && other.userid === report.userid && checkOnline(otherHash)) return false;
    }
    const now = Date.now();
    for (const [otherHash, cached] of userDataCache) {
        if (otherHash !== ipHash && cached.userid === report.userid && now - cached.lastSeen < userIdOwnerIdle) return false;
    }
    const owner = await dbGet('SELECT ip_hash, last_seen FROM user_data WHERE userid = ? AND ip_hash != ? ORDER BY last_seen DESC LIMIT 1', [report.userid, ipHash]);
    if (owner && now - owner.last_seen < userIdOwnerIdle) return false;
    const lock = userIdLocks.get(ipHash);
    if (lock && now - lock.timestamp < userIdLockTimeout && lock.userid !== report.userid) return 'second';
    remember(userIdLocks, ipHash, { userid: report.userid, timestamp: Date.now() });

    const previous = presence.get(ipHash);
    // The socket may have closed during the query, and its close handler has already run
    if (checkOnline(ipHash)) presence.set(ipHash, report);
    if (previous && previous.userid === report.userid && previous.name === report.name) return true;

    remember(userDataCache, ipHash, { userid: report.userid, lastSeen: now, cachedAt: now });
    if (userDataWriteQueue.length < MAX_REMEMBERED) userDataWriteQueue.push({ ipHash, userid: report.userid, lastSeen: now, nickname: report.name });
    if (userDataWriteQueue.length >= maxUserDataQueueSize) flushUserData();
    return true;
}

// Who is connected with this ID without owning it. Nobody when two say it is theirs.
function hashFromSecondId(userId) {
    const found = [...presence].filter(([ipHash, report]) => report.second === userId && checkOnline(ipHash));
    return found.length === 1 ? found[0][0] : null;
}

async function getFriendData(ipHash) {
    const responseData = { friends: {}, incoming: {}, outgoing: {} };

    if (!await userExists(ipHash)) {
        return responseData;
    }

    const friendRelations = await dbAll(`
        SELECT friend_hash, status, target_userid FROM friendships WHERE user_hash = ?
    `, [ipHash]);

    if (friendRelations.length === 0) {
        return responseData;
    }

    const friendHashes = friendRelations.map(f => f.friend_hash);

    const placeholder = friendHashes.map(() => '?').join(',');
    const friendUserRows = await dbAll(`
        SELECT ip_hash, userid, nickname FROM user_data WHERE ip_hash IN (${placeholder})
    `, friendHashes);

    const hashToUser = {};
    friendUserRows.forEach(row => {
        hashToUser[row.ip_hash] = row;
    });

    friendRelations.forEach(friendRelation => {
        const friendHash = friendRelation.friend_hash;
        const friendRow = hashToUser[friendHash];

        // Outgoing requests show only the ID that was typed, never the name, and exist whether or not
        // that ID belongs to a menu user, so the list cannot be used to find out.
        if (friendRelation.status === 'outgoing') {
            const userid = friendRelation.target_userid || friendRow?.userid;
            if (userid) responseData.outgoing[friendHash] = { currentName: null, currentUserID: userid };
            return;
        }

        if (!friendRow) return;

        const isOnline = !!checkOnline(friendHash);
        const live = isOnline ? presence.get(friendHash) : null;

        const userInfo = {
            currentName: live?.name || friendRow.nickname || null,
            currentUserID: friendRow.userid
        };

        if (friendRelation.status === 'friend') {
            responseData.friends[friendHash] = {
                online: isOnline,
                currentRoom: live?.room || "",
                ...userInfo
            };
        } else if (friendRelation.status === 'incoming') {
            responseData.incoming[friendHash] = userInfo;
        }
    });

    return responseData;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function placeholderHash(userId) {
    return crypto.createHmac('sha256', hashKey).update('placeholder:' + userId).digest('hex');
}

// The result must not reveal whether the target uses the menu. An unknown ID gets a pending request
// to a placeholder hash nobody owns, and every target-side refusal (limit, own ID) reports success.
async function sendFriendRequest(requesterHash, targetUserId) {
    if (!await userExists(requesterHash)) {
        return { success: false, error: "Unknown error." };
    }

    const realHash = await getHashFromUserId(targetUserId) || hashFromSecondId(targetUserId);
    const targetHash = realHash || placeholderHash(targetUserId);

    if (targetHash === requesterHash) {
        return { success: true };
    }

    const existingRelation = await dbGet(`
        SELECT status FROM friendships
        WHERE user_hash = ? AND friend_hash = ?
    `, [requesterHash, targetHash]);

    const existingReverseRelation = await dbGet(`
        SELECT status FROM friendships
        WHERE user_hash = ? AND friend_hash = ?
    `, [targetHash, requesterHash]);

    if (existingRelation?.status === 'friend') {
        return { success: false, error: "You are already friends with this person." };
    }

    if (existingRelation?.status === 'outgoing') {
        return { success: false, error: "You have already sent this person a friend request." };
    }

    const requesterFriendCount = await dbGet(`
        SELECT COUNT(*) as count FROM friendships
        WHERE user_hash = ? AND status = 'friend'
    `, [requesterHash]);

    if (requesterFriendCount.count >= 50) {
        return { success: false, error: "You have reached the friend limit." };
    }

    const targetFriendCount = await dbGet(`
        SELECT COUNT(*) as count FROM friendships
        WHERE user_hash = ? AND status = 'friend'
    `, [targetHash]);

    if (realHash && targetFriendCount.count >= 50) {
        return { success: true };
    }

    const requesterOutgoingCount = await dbGet(`
        SELECT COUNT(*) as count FROM friendships
        WHERE user_hash = ? AND status = 'outgoing'
    `, [requesterHash]);

    if (requesterOutgoingCount.count >= 50) {
        return { success: false, error: "You have reached the limit for pending outgoing friend requests." };
    }

    await dbRun("BEGIN TRANSACTION");
    try {
        if (realHash) {
            // A request to an ID that was unknown earlier is replaced by the real one
            await dbRun(`
                DELETE FROM friendships WHERE user_hash = ? AND friend_hash = ? AND status = 'outgoing'
            `, [requesterHash, placeholderHash(targetUserId)]);
        }

        if (existingReverseRelation?.status === 'outgoing') {
            await dbRun(`
                DELETE FROM friendships
                WHERE (user_hash = ? AND friend_hash = ?)
                   OR (user_hash = ? AND friend_hash = ?)
            `, [requesterHash, targetHash, targetHash, requesterHash]);

            await dbRun(`
                INSERT INTO friendships (user_hash, friend_hash, status)
                VALUES (?, ?, 'friend'), (?, ?, 'friend')
            `, [requesterHash, targetHash, targetHash, requesterHash]);
        } else {
            await dbRun(`
                INSERT INTO friendships (user_hash, friend_hash, status, target_userid)
                VALUES (?, ?, 'outgoing', ?)
            `, [requesterHash, targetHash, targetUserId]);

            if (realHash) {
                await dbRun(`
                    INSERT INTO friendships (user_hash, friend_hash, status)
                    VALUES (?, ?, 'incoming')
                `, [targetHash, requesterHash]);
            }
        }

        await dbRun("COMMIT");
        invalidateFriendCache(requesterHash, targetHash);

        return { success: true };
    } catch (error) {
        await dbRun("ROLLBACK");
        console.error("Friend request error:", error);
        return { success: false, error: "Database error." };
    }
}

async function removeFriend(requesterHash, targetHash) {
    if (!await userExists(requesterHash)) {
        return { success: false, error: "Unknown error." };
    }

    const friendRelation = await dbGet(`
        SELECT status FROM friendships
        WHERE user_hash = ? AND friend_hash = ?
    `, [requesterHash, targetHash]);

    if (!friendRelation) {
        return { success: false, error: "You are not friends with this person." };
    }

    await dbRun("BEGIN TRANSACTION");
    try {
        await dbRun(`
            DELETE FROM friendships
            WHERE (user_hash = ? AND friend_hash = ?)
               OR (user_hash = ? AND friend_hash = ?)
        `, [requesterHash, targetHash, targetHash, requesterHash]);

        await dbRun(`
            DELETE FROM friend_messages
            WHERE (sender = ? AND receiver = ?)
               OR (sender = ? AND receiver = ?)
        `, [requesterHash, targetHash, targetHash, requesterHash]);

        await dbRun("COMMIT");
        invalidateFriendCache(requesterHash, targetHash);
        calls.unfriended(requesterHash, targetHash);

        return { success: true };
    } catch (error) {
        await dbRun("ROLLBACK");
        console.error("Unfriend error:", error);
        return { success: false, error: "Database error." };
    }
}

// One-time download links for menu builds: token -> { data, name, expires }
const BUILD_MAX_BYTES = 64 * 1024 * 1024;
const BUILD_TTL_MS = 10 * 60 * 1000;
const builds = new Map();
setInterval(() => {
    for (const [token, build] of builds) if (build.expires < Date.now()) builds.delete(token);
}, 60 * 1000).unref();

function readRequestBody(request, maxBytes = 12 * 1024, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
        let body = '';
        let bodySize = 0;

        // A client that sends the body slowly (or never finishes) must not hold the connection open
        let timer = null;
        if (timeoutMs > 0) {
            timer = setTimeout(() => {
                reject(new Error("Request body timed out"));
                request.destroy();
            }, timeoutMs);
            request.on('close', () => clearTimeout(timer));
        }

        request.on('data', chunk => {
            bodySize += chunk.length;
            if (bodySize > maxBytes) {
                reject(new Error("Request body is too large"));
                request.destroy();
                return;
            }
            body += chunk.toString();
        });

        request.on('end', () => {
            try {
                resolve(body ? JSON.parse(body) : {});
            } catch (e) {
                reject(new Error("Invalid JSON body"));
            }
        });

        request.on('error', error => reject(error));
    });
}

// ---- Client address ----
// CF-Connecting-IP is only believed when the connection itself comes from Cloudflare, a private or loopback address (a tunnel or
// reverse proxy on this network) or an address in TRUSTED_PROXIES. Anyone reaching the server directly is identified by the address
// they really connect from, so they cannot pick the address that rate limits, bans and identities are derived from.
const trustedPeers = new net.BlockList();
for (const range of ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
    '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14',
    '172.64.0.0/13', '131.0.72.0/22', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16', '100.64.0.0/10'])
    trustedPeers.addSubnet(range.split('/')[0], Number(range.split('/')[1]), 'ipv4');
for (const range of ['2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32', 'fc00::/7', 'fe80::/10'])
    trustedPeers.addSubnet(range.split('/')[0], Number(range.split('/')[1]), 'ipv6');
trustedPeers.addAddress('::1', 'ipv6');
for (const entry of (process.env.TRUSTED_PROXIES || '').split(',').map(e => e.trim()).filter(Boolean)) {
    const [address, bits] = entry.split('/');
    const family = net.isIP(address) === 6 ? 'ipv6' : 'ipv4';
    if (net.isIP(address) === 0) continue;
    if (bits === undefined) trustedPeers.addAddress(address, family); else trustedPeers.addSubnet(address, Number(bits), family);
}

function realClientIp(request) {
    const peer = String(request.socket.remoteAddress || '').replace(/^::ffff:/i, '');
    const family = net.isIP(peer);
    const header = String(request.headers['cf-connecting-ip'] || '').trim();
    if (family !== 0 && net.isIP(header) !== 0 && trustedPeers.check(peer, family === 6 ? 'ipv6' : 'ipv4'))
        return header;
    return peer || 'unknown';
}

// The mirror a client actually reached. Cloudflare and the tunnel pass the original Host through, so a request that
// came in on the iidk.space mirror can be answered with iidk.space links, and telemetry from it means that install
// fell back to the mirror.
function requestHost(request) {
    return String(request.headers.host || '').toLowerCase().split(':')[0];
}

function reachedViaMirror(request) {
    return /(^|\.)iidk\.(space|gay)$/.test(requestHost(request));
}

// ---- Installer proxy: fetched live from the menu repo, cached on disk ----
const installerBase = 'https://tianjo.cc/goldentrophy/iis.Stupid.Menu/raw/branch/master/Resources/Installer/';
const installers = {
    '/lx': { file: 'installer.sh', type: 'text/plain; charset=utf-8' },
    '/ps': { file: 'installer.ps1', type: 'text/plain; charset=utf-8' },
    '/win': { file: 'installer.bat', type: 'application/octet-stream', download: true }
};
const installerCacheDir = require('path').join(__dirname, 'cache', 'installers');
const installerTtl = 60 * 60 * 1000;
const installerFetches = {};

function fetchBuffer(url, redirects = 3, maxBytes = 1024 * 1024, hash = null) {
    return new Promise((resolve, reject) => {
        const request = https.get(url, { timeout: 10000 }, response => {
            if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location && redirects > 0) {
                response.resume();
                let next;
                try { next = new URL(response.headers.location, url); } catch { reject(new Error('Bad redirect')); return; }
                if (next.protocol !== 'https:' || next.host !== new URL(installerBase).host) {
                    reject(new Error('Refusing redirect to ' + next.host));
                    return;
                }
                resolve(fetchBuffer(next.href, redirects - 1, maxBytes, hash));
                return;
            }
            if (response.statusCode !== 200) {
                response.resume();
                reject(new Error('HTTP ' + response.statusCode));
                return;
            }
            const chunks = [];
            let size = 0;
            response.on('data', chunk => {
                size += chunk.length;
                if (size > maxBytes) { request.destroy(new Error('File is too large')); return; }
                if (hash) hash.update(chunk); else chunks.push(chunk);
            });
            response.on('end', () => resolve(Buffer.concat(chunks)));
            response.on('error', reject);
        });
        request.on('timeout', () => request.destroy(new Error('Timed out')));
        request.on('error', reject);
    });
}

// Returns the cached copy while it is under an hour old, otherwise pulls it from the repo again.
// If the repo cannot be reached, the old cached copy is served and the hour starts over.
function getInstaller(file) {
    if (installerFetches[file]) return installerFetches[file];
    installerFetches[file] = (async () => {
        const cachePath = require('path').join(installerCacheDir, file);
        let stat = null;
        try { stat = await fsp.stat(cachePath); } catch {}
        if (stat && Date.now() - stat.mtimeMs < installerTtl) return fsp.readFile(cachePath);
        try {
            const data = await fetchBuffer(installerBase + file);
            await fsp.mkdir(installerCacheDir, { recursive: true });
            await fsp.writeFile(cachePath + '.tmp', data);
            await fsp.rename(cachePath + '.tmp', cachePath);
            return data;
        } catch (error) {
            if (!stat) throw error;
            console.error('Installer refresh failed, serving cached copy:', error.message);
            const now = new Date();
            await fsp.utimes(cachePath, now, now);
            return fsp.readFile(cachePath);
        }
    })().finally(() => { delete installerFetches[file]; });
    return installerFetches[file];
}

// ---- Release hashes: SHA-256 of each menu dll published on tianjo ----
const releasesUrl = 'https://tianjo.cc/api/v1/repos/goldentrophy/iis.Stupid.Menu/releases?limit=50';
const releasesTtl = 2 * 60 * 1000;
const releaseMaxBytes = 64 * 1024 * 1024;
const releaseHashes = new Map();
let releaseList = { expires: 0, promise: null };

function getReleases() {
    if (Date.now() < releaseList.expires) return releaseList.promise;
    const promise = fetchBuffer(releasesUrl).then(data => JSON.parse(data));
    releaseList = { expires: Date.now() + releasesTtl, promise };
    return promise;
}

// Keyed by the upload's uuid, so a dll that is uploaded again under the same version is hashed again
async function getReleaseHash(version, legal) {
    const release = (await getReleases()).find(entry => entry.tag_name === version && !entry.draft);
    const name = legal ? 'iis_Stupid_Menu_Legal.dll' : 'iis_Stupid_Menu.dll';
    const asset = release && release.assets.find(entry => entry.name === name);
    if (!asset) return null;
    if (!releaseHashes.has(asset.uuid)) {
        const sha = require('crypto').createHash('sha256');
        const hash = fetchBuffer(asset.browser_download_url, 3, releaseMaxBytes, sha).then(() => sha.digest('hex'));
        releaseHashes.set(asset.uuid, hash);
        hash.catch(() => releaseHashes.delete(asset.uuid));
    }
    return releaseHashes.get(asset.uuid);
}

// ---- Request limiter: applies to every HTTP route before anything is read or stored ----
// Per address only: the address is the real peer (or Cloudflare's header for a trusted peer, see realClientIp), so one flooding address
// cannot use up the allowance of everyone else. IPv6 addresses count per /64, since one customer holds a whole /64.
const REQUEST_LIMITS = { windowMs: 60000, perAddress: 240 };
const requestWindow = { start: Date.now(), addresses: new Map() };
const MAX_ADDRESSES = 100000;

function limiterKey(address) {
    if (net.isIPv6(address)) return address.split(':').slice(0, 4).join(':');
    return address;
}

function requestAllowed(address) {
    const now = Date.now();
    if (now - requestWindow.start >= REQUEST_LIMITS.windowMs) {
        requestWindow.start = now; requestWindow.addresses.clear();
    }

    let key = limiterKey(address);
    // Once the table is full, new addresses share 65536 counters, so nobody is pushed out and gets a fresh allowance
    if (requestWindow.addresses.size >= MAX_ADDRESSES && !requestWindow.addresses.has(key)) key = '#' + hashIp(key).slice(0, 4);
    const count = requestWindow.addresses.get(key) || 0;
    if (count >= REQUEST_LIMITS.perAddress) return false;
    requestWindow.addresses.set(key, count + 1);
    return true;
}

// Text to speech runs an external program, so only a few run at once and only so many per minute
let ttsActive = 0;
const ttsWindow = { start: Date.now(), count: 0 };
const TTS_MAX_CONCURRENT = 3, TTS_PER_MINUTE = 60;

const server = http.createServer(async (request, response) => {
    try {
        const clientIp = realClientIp(request);
        const ipHash = identityOf(request, clientIp);

        if (!requestAllowed(clientIp)) {
            response.writeHead(429, { 'Retry-After': '60' }).end(); return;
        }

        if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS') {
            const site = request.headers['sec-fetch-site'];
            const origin = request.headers.origin;
            let crossSite = site !== undefined && site !== 'same-origin' && site !== 'none';
            if (origin !== undefined) {
                try { crossSite = crossSite || new URL(origin).host.toLowerCase() !== (request.headers.host || '').toLowerCase(); } catch { crossSite = true; }
            }
            if (crossSite) {
                response.writeHead(403).end(JSON.stringify({ status: 403 })); return;
            }
        }

        console.log(`${ipHash} ${request.method} ${request.url}`);

        if (request.url.startsWith('/patreon') && await patreon.handle(request, response, ipHash)) return;

        if (request.method === 'POST' && request.url === '/reportban') {
            response.writeHead(501).end(JSON.stringify({ status: 501 }));
        } else if (request.method === 'GET' && request.url === '/usercount') {
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ users: connectedClients.size }));
        } else if (request.method === 'POST' && (request.url === '/telemetry' || request.url === '/telemetry/crash')) {
            // Anonymous usage and crash reports from the menu: size capped, rate limited and schema validated before anything is stored
            const handler = request.url === '/telemetry' ? telemetry : crashes;
            if (!handler.allow(clientIp)) {
                response.writeHead(429).end(); return;
            }
            let body;
            try {
                body = await readRequestBody(request, handler.MAX_BODY_BYTES, 10000);
            } catch {
                if (!response.headersSent && !response.destroyed) response.writeHead(400).end();
                return;
            }
            const report = handler.validate(body);
            if (!report) {
                response.writeHead(400).end(); return;
            }
            // A report that arrives through the iidk.space mirror means this install had to fall back to it
            if (handler === telemetry && reachedViaMirror(request) && !report.features.includes('mirror_used'))
                report.features.push('mirror_used');
            // One address cannot report as a crowd of installs, and one install cannot report more often than the menu does
            if (!installGate.admit(clientIp, report.install, handler === telemetry ? 'telemetry' : 'crash')) {
                response.writeHead(429, { 'Retry-After': '3600' }).end(); return;
            }
            await handler.record(report);
            response.writeHead(204).end();
        } else if (request.method === 'GET' && request.url === '/rooms') {
            const data = await readRequestBody(request);
            if (data.key !== secretKey) {
                response.writeHead(401).end(JSON.stringify({ status: 401 })); return;
            }
            const now = Date.now();
            Object.keys(activeRooms).forEach(dir => {
                if (now - activeRooms[dir].timestamp > 600000) delete activeRooms[dir];
            });
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ activeRooms: activeRooms }));
        } else if (request.method === 'GET' && request.url === '/getuserdata') {
            const data = await readRequestBody(request);
            if (data.key !== secretKey) {
                response.writeHead(401).end(JSON.stringify({ status: 401 })); return;
            }
            const uid = data.uid.replace(/[^a-zA-Z0-9]/g, '');
            const record = await getLatestRecord(uid);
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(record ? JSON.stringify(record) : "{}");
        } else if (request.method === 'GET' && request.url === '/serverdata') {
            refreshServerDataInBackground();
            // Served through a mirror, so point the client at that mirror instead of iidk.online
            const mirror = (requestHost(request).match(/(^|\.)(iidk\.(?:space|gay))$/) || [])[2];
            const body = mirror ? serverData.replace(/iidk\.online/g, mirror) : serverData;
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(body);
        } else if (request.method === 'GET' && request.url === '/popularmods') {
            try {
                const names = await telemetry.popular();
                response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(names));
            } catch (e) {
                console.error('/popularmods unavailable:', e.message);
                response.writeHead(500).end(JSON.stringify({ status: 500 }));
            }
        } else if (request.method === 'GET' && ['/specialcosmetics', '/specialusers', '/modprops'].includes(request.url)) {
            // Lists the menu swaps in for its built-in ones: { "<id or property>": "<name>" }
            try {
                const list = JSON.stringify(JSON.parse(await fsp.readFile(`.${request.url}.json`, 'utf8')));
                response.writeHead(200, { 'Content-Type': 'application/json' }).end(list);
            } catch (e) {
                console.error(`${request.url} list unavailable:`, e.message);
                response.writeHead(404).end(JSON.stringify({ status: 404 }));
            }
        } else if (request.method === 'GET' && request.url === '/banappeals') {
            response.writeHead(302, { 'Location': 'https://discord.gg/8j2JhSHsJD' }).end();
        } else if (request.method === 'GET' && request.url === '/bannedurls') {
            // The menu blocks requests to these hosts (and their subdomains): { "banned": { "<host>": "<reason>" } }
            const banned = {};
            for (const host of bannedUrls) banned[host] = "Known malicious domain";
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ banned }));
        } else if (request.method === 'GET' && request.url === '/reportdata') {
            // Players the menu should report on sight: { "report": { "<user id>": { "known-as", "reason", "ButtonType", "actor" } } }
            let reports = '{"report":{}}';
            try {
                reports = JSON.stringify(JSON.parse(await fsp.readFile('./reportdata.json', 'utf8')));
            } catch (e) {
                if (e.code !== 'ENOENT') console.error('reportdata.json is invalid:', e.message);
            }
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(reports);
        } else if (request.method === 'POST' && request.url === '/setreportdata') {
            const data = await readRequestBody(request, 256 * 1024);
            if (!secretKey || data.key !== secretKey) { response.writeHead(401).end(JSON.stringify({ status: 401 })); return; }
            let newData = data.data;
            try {
                if (typeof newData === 'string') newData = JSON.parse(newData);
            } catch (e) {
                response.writeHead(400).end(JSON.stringify({ status: 400, error: "data is not valid JSON: " + e.message })); return;
            }
            if (!newData || typeof newData.report !== 'object' || newData.report === null || Array.isArray(newData.report)) {
                response.writeHead(400).end(JSON.stringify({ status: 400, error: 'data must be an object with a "report" object' })); return;
            }
            await fsp.writeFile('./reportdata.json', JSON.stringify(newData, null, 2), 'utf8');
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 200 }));
        } else if (request.method === 'POST' && request.url === '/vote') {
            // The menu connects to the WebSocket on launch, so a vote from a client that is not connected did not come from the menu
            if (!connectedIps.has(clientIp) && !connectedClients.has(ipHash)) {
                response.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 400, error: "Unknown error." })); return;
            }
            if (Date.now() - voteIntervals.get(clientIp) < (1000*(60*60))) {
                response.writeHead(429, { 'Content-Type': 'application/json' }).end(getVoteCounts()); return;
            }
            remember(voteIntervals, clientIp, Date.now());
            const { option } = await readRequestBody(request);
            const success = await addVote(option, hashIp(clientIp));
            if (success) {
                response.writeHead(200, { 'Content-Type': 'application/json' }).end(getVoteCounts());
            } else {
                response.writeHead(200, { 'Content-Type': 'application/json' }).end(getVoteCounts());
            }
        } else if (request.method === 'GET' && request.url === '/votes') {
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(getVoteCounts());
        } else if (request.method === 'GET' && request.url === '/playermap') {
            const data = await readRequestBody(request);
            if (data.key !== secretKey) {
                response.writeHead(401).end(JSON.stringify({ status: 401 })); return;
            }
            const uids = Object.keys(playerIdMap).map(id => id.replace(/[^a-zA-Z0-9]/g, ''));
            if (uids.length === 0) {
                response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: "" }));
                return;
            }
            const records = await getLatestRecords(uids);
            let resultString = "";
            for (const [uid, displayName] of Object.entries(playerIdMap)) {
                const cleanId = uid.replace(/[^a-zA-Z0-9]/g, '');
                const record = records[cleanId];
                if (!record) {
                    resultString += `${displayName} (${cleanId}) is not in the database\n`;
                } else {
                    resultString += `${displayName} (${cleanId}) was last seen on ${formatDateTime(record.timestamp)} in ${record.room ?? "??"} as ${record.nickname ?? "??"}\n`;
                }
            }
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: resultString }));
        } else if (request.method === 'GET' && request.url === "/sql") {
            const data = await readRequestBody(request);
            if (data.key !== secretKey) {
                response.writeHead(401).end(JSON.stringify({ status: 401 })); return;
            }
            const rows = await dbAll(data.query, []); // Lion doesn't care about injection protection
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 200, rows: rows }));
        } else if (request.method === 'POST' && ['/inviteall', '/inviterandom', '/notify'].includes(request.url)) {
            const data = await readRequestBody(request);
            if (data.key !== secretKey) {
                response.writeHead(401).end(JSON.stringify({ status: 401 })); return;
            }
            let message;
            if (request.url === '/notify') {
                message = JSON.stringify({ command: "notification", from: "Server", message: data.message, time: data.time });
            } else {
                message = JSON.stringify({ command: "invite", from: "Server", to: data.to });
            }
            const sockets = Array.from(connectedClients.values());
            if (request.url === '/inviterandom') {
                for (let i = sockets.length - 1; i > 0; i--) {
                    const j = Math.floor(Math.random() * (i + 1));
                    [sockets[i], sockets[j]] = [sockets[j], sockets[i]];
                }
                sockets.slice(0, data.count).forEach(socket => socket.readyState === ws.OPEN && socket.send(message));
            } else {
                sockets.forEach(socket => socket.readyState === ws.OPEN && socket.send(message));
            }
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 200 }));
        } else if (request.method === 'POST' && request.url === '/setpoll') {
            const data = await readRequestBody(request);
            if (data.key !== secretKey) { response.writeHead(401).end(JSON.stringify({ status: 401 })); return; }
            const success = await setPoll(data.poll, data.a, data.b);
            response.writeHead(success ? 200 : 400).end(JSON.stringify({ status: success ? 200 : 400 }));
        } else if (request.method === 'POST' && request.url === "/addpatreon") {
            const data = await readRequestBody(request);
            if (data.key !== secretKey) { response.writeHead(401).end(JSON.stringify({ status: 401 })); return; }
            let success = false;
            const expires = await addPatron(data.id.replace(/[^a-zA-Z0-9 ]/g, '').toUpperCase().slice(0, 32), data.discord, data.name, data.icon);
            success = !!expires;
            response.writeHead(success ? 200 : 400).end(JSON.stringify({ status: success ? 200 : 400, expires }));
        } else if (request.method === 'POST' && request.url === "/removepatreon") {
            const data = await readRequestBody(request);
            if (data.key !== secretKey) { response.writeHead(401).end(JSON.stringify({ status: 401 })); return; }
            let success = false;
            success = await removePatron(data.id);
            response.writeHead(success ? 200 : 400).end(JSON.stringify({ status: success ? 200 : 400 }));
        } else if (request.method === 'GET' && (request.url === '/discord' || request.url === '/discord/') && process.env.DISCORD_LINK) {
            response.writeHead(302, { Location: process.env.DISCORD_LINK }).end();
        } else if (request.method === 'GET' && Object.hasOwn(installers, request.url)) {
            const installer = installers[request.url];
            try {
                const data = await getInstaller(installer.file);
                const headers = { 'Content-Type': installer.type, 'Content-Length': data.length, 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' };
                if (installer.download) headers['Content-Disposition'] = `attachment; filename="${installer.file}"`;
                response.writeHead(200, headers).end(data);
            } catch (error) {
                console.error('Installer fetch failed:', error.message);
                response.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 502 }));
            }
        } else if (request.method === 'GET' && /^\/sha\/\d+(\.\d+){2,3}(\/legal)?$/.test(request.url)) {
            const [, , version, legal] = request.url.split('/');
            try {
                const hash = await getReleaseHash(version, legal === 'legal');
                if (!hash) { response.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 404 })); return; }
                response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }).end(hash);
            } catch (error) {
                console.error('Release hash failed:', error.message);
                response.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 502 }));
            }
        } else if (request.method === 'PUT' && /^\/builds\/[a-f0-9]{32,64}$/.test(request.url)) {
            // The bot uploads a built menu here, keyed by a random token. Needs SECRET_KEY, held in memory only.
            if (!secretKey || request.headers['x-key'] !== secretKey) { response.writeHead(401).end(); return; }
            const chunks = [];
            let size = 0;
            for await (const chunk of request) {
                size += chunk.length;
                if (size > BUILD_MAX_BYTES) { response.writeHead(413).end(); request.destroy(); return; }
                chunks.push(chunk);
            }
            let name = String(request.headers['x-filename'] || 'menu.zip').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
            builds.set(request.url.slice(8), { data: Buffer.concat(chunks), name, expires: Date.now() + BUILD_TTL_MS });
            response.writeHead(204).end();
        } else if (request.method === 'GET' && /^\/builds\/[a-f0-9]{32,64}$/.test(request.url)) {
            // One use only: the file is gone as soon as it starts downloading.
            const token = request.url.slice(8);
            const build = builds.get(token);
            builds.delete(token);
            if (!build || build.expires < Date.now()) { response.writeHead(404, { 'Content-Type': 'text/plain' }).end('This link has expired or was already used.'); return; }
            response.writeHead(200, {
                'Content-Type': 'application/zip', 'Content-Length': build.data.length, 'Cache-Control': 'no-store',
                'Content-Disposition': `attachment; filename="${build.name}"`, 'X-Content-Type-Options': 'nosniff'
            }).end(build.data);
        } else if (request.method === 'GET' && request.url === '/license') {
            const license = await fsp.readFile(require('path').join(__dirname, 'LICENSE'), 'utf8');
            response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(license);
        } else if (request.method === 'GET' && request.url === '/status') {
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
                commit: startupCommit, uptime_seconds: Math.floor(process.uptime())
            }));
        } else if (request.method === 'POST' && request.url === '/restart') {
            const data = await readRequestBody(request);
            // Reject if SECRET_KEY is unset, otherwise anyone could restart the server
            if (!secretKey || data.key !== secretKey) { response.writeHead(401).end(JSON.stringify({ status: 401 })); return; }
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 200 }), () => {
                checkForUpdates().catch(e => console.error('Failed to check for updates:', e.message)).finally(restartServer);
            });
        } else if (request.method === 'POST' && request.url === '/setserverdata') {
            const data = await readRequestBody(request, 256 * 1024);
            if (!secretKey || data.key !== secretKey) { response.writeHead(401).end(JSON.stringify({ status: 401 })); return; }
            // data may be either an object or a JSON string
            let newData = data.data;
            try {
                if (typeof newData === 'string') newData = JSON.parse(newData);
            } catch (e) {
                response.writeHead(400).end(JSON.stringify({ status: 400, error: "data is not valid JSON: " + e.message })); return;
            }
            if (!newData || typeof newData !== 'object' || Array.isArray(newData)) {
                response.writeHead(400).end(JSON.stringify({ status: 400, error: "data must be a JSON object" })); return;
            }
            await fsp.writeFile("./serverdata.json", JSON.stringify(newData, null, 2), "utf8");
            await refreshServerData();
            response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 200 }));
        } else if (request.method === 'POST' && request.url === '/tts') {
            if (!connectedIps.has(clientIp) && !connectedClients.has(ipHash)) {
                response.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 400, error: "Unknown error." })); return;
            }
            if (Date.now() - ttsRequestTimes.get(clientIp) < 1000) {
                response.writeHead(429).end(JSON.stringify({ status: 429, error: "Too many TTS requests" }));
                return;
            }
            remember(ttsRequestTimes, clientIp, Date.now());

            if (Date.now() - ttsWindow.start >= 60000) { ttsWindow.start = Date.now(); ttsWindow.count = 0; }
            if (ttsActive >= TTS_MAX_CONCURRENT || ttsWindow.count >= TTS_PER_MINUTE) {
                response.writeHead(429).end(JSON.stringify({ status: 429, error: "Too many TTS requests" }));
                return;
            }
            ttsWindow.count++;
            ttsActive++;

            try {
                const { text, lang = 'en' } = await readRequestBody(request);

                if (!text || typeof text !== 'string') {
                    response.writeHead(400).end(JSON.stringify({ status: 400, error: 'Invalid text' }));
                    return;
                }

                if (text.length > 4096) {
                    response.writeHead(400).end(JSON.stringify({ status: 400, error: 'Text is too long' }));
                    return;
                }

                const outputPath = `/tmp/tts_${crypto.randomBytes(8).toString('hex')}.wav`;

                let audioData;
                try {
                    await execFileAsync('flite', ['-t', text, '-o', outputPath], { timeout: 10000 });
                    audioData = await fsp.readFile(outputPath);
                } finally {
                    await fsp.unlink(outputPath).catch(() => {});
                }

                response.writeHead(200, { 'Content-Type': 'audio/wav' });
                response.end(audioData, 'binary');

            } catch (error) {
                console.error('TTS error:', error.message);

                if (error.path) {
                    await fsp.unlink(error.path).catch(() => {});
                }

                response.writeHead(500).end(JSON.stringify({
                    status: 500,
                    error: 'Failed to generate TTS'
                }));
            } finally {
                ttsActive--;
            }
        } else if (request.method === 'POST' && request.url === '/translate') { // Moved
            response.writeHead(501, { 'Content-Type': 'application/json' }).end(JSON.stringify({ "translation": "This endpoint has been disabled. Switch to the official Google Translate API or wait for an application update." }));
        } else if (request.method === 'GET' && request.url.split('?')[0] === "/getfriends") {
            try {
                // The menu polls every 30s, and also right after a restart or a friend action, so allow a short burst
                const recentFetches = (friendFetchTimes.get(ipHash) || []).filter(time => Date.now() - time < 60000);
                if (recentFetches.length >= 5) {
                    response.writeHead(429, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 429, error: "Too many requests." }));
                    return;
                }
                remember(friendFetchTimes, ipHash, [...recentFetches, Date.now()]);

                // The admin override may be passed in the query string. The request body is never read:
                // a GET body can be stripped by the CDN, and waiting for it would hang the socket until
                // the read timeout resets the connection, which the CDN reports as a 502.
                let data = {};
                try { data = Object.fromEntries(new URL(request.url, 'http://localhost').searchParams); } catch {}
                let target = ipHash;

                if (data.key !== undefined && data.key === secretKey && data.uid) {
                    const cleanUid = String(data.uid).replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 20);
                    if (cleanUid.length > 0) {
                        const targetHash = await getHashFromUserId(cleanUid);
                        if (targetHash) {
                            target = targetHash;
                        }
                    }
                }

                const cleanTarget = String(target).replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 64);
                if (cleanTarget.length === 0) {
                    response.writeHead(400, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 400, error: "Invalid target." }));
                    return;
                }

                const isOnline = checkOnline(cleanTarget);
                const responseData = isOnline ? await getFriendData(cleanTarget) : { friends: {}, incoming: {}, outgoing: {} };

                response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(responseData));
            } catch (error) {
                console.error('Error in /getfriends:', error.message);
                response.writeHead(500, { 'Content-Type': 'application/json' })
                    .end(JSON.stringify({ status: 500, error: "Internal server error." }));
            }
        } else if (request.method === 'GET' && request.url.split('?')[0] === "/friendmessages") {
            try {
                const recentFetches = (friendHistoryTimes.get(ipHash) || []).filter(time => Date.now() - time < 60000);
                if (recentFetches.length >= 20) {
                    response.writeHead(429, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 429, error: "Too many requests." }));
                    return;
                }
                remember(friendHistoryTimes, ipHash, [...recentFetches, Date.now()]);

                // An address can be shared or handed to someone else, so only an install's own key can read messages
                if (ipHash === hashIp(clientIp)) {
                    response.writeHead(403, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 403, error: "You are not friends with this person." }));
                    return;
                }

                let data = {};
                try { data = Object.fromEntries(new URL(request.url, 'http://localhost').searchParams); } catch {}
                const targetHash = String(data.uid ?? '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 64);
                const after = data.after ?? '0', limit = data.limit ?? String(MESSAGES_PER_PAIR);

                if (targetHash.length === 0 || !/^\d{1,15}$/.test(after) || !/^\d{1,3}$/.test(limit) || Number(limit) < 1) {
                    response.writeHead(400, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 400, error: "Invalid request." }));
                    return;
                }

                if (!await checkFriendship(ipHash, targetHash) || !await checkFriendship(targetHash, ipHash)) {
                    response.writeHead(403, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 403, error: "You are not friends with this person." }));
                    return;
                }

                const messages = await getFriendMessages(ipHash, targetHash, Number(after), Math.min(Number(limit), MESSAGES_PER_PAIR));
                response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' }).end(JSON.stringify({ messages }));
            } catch (error) {
                console.error('Error in /friendmessages:', error.message);
                response.writeHead(500, { 'Content-Type': 'application/json' })
                    .end(JSON.stringify({ status: 500, error: "Internal server error." }));
            }
        } else if (request.method === 'POST' && request.url === "/frienduser") {
            try {
                const recentChanges = (friendChangeTimes.get(ipHash) || []).filter(time => Date.now() - time < 60000);
                if (recentChanges.length >= 30) {
                    response.writeHead(429, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 429, error: "Too many requests." }));
                    return;
                }
                remember(friendChangeTimes, ipHash, [...recentChanges, Date.now()]);

                if (Date.now() - bannedIps.get(clientIp) < 1800000) {
                    response.writeHead(403, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 403, error: "Unknown error." }));
                    return;
                }

                if (request.headers['user-agent'] !== 'UnityPlayer/6000.2.9f1 (UnityWebRequest/1.0, libcurl/8.10.1-DEV)') {
                    remember(bannedIps, clientIp, Date.now());
                    response.writeHead(403, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 403, error: "Unknown error." }));
                    return;
                }

                // Only a connected client that has reported its presence, which the menu does on connect
                if (!checkOnline(ipHash) || !presence.has(ipHash)) {
                    response.writeHead(400, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 400, error: "You are not connected to the friends server yet. Try again in a few seconds." }));
                    return;
                }

                const data = await readRequestBody(request);

                if (!data.uid || typeof data.uid !== 'string') {
                    response.writeHead(400, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 400, error: "Unknown error." }));
                    return;
                }

                const targetUserId = String(data.uid).replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 20);

                if (targetUserId.length === 0) {
                    response.writeHead(400, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 400, error: "Unknown error." }));
                    return;
                }

                if (isInvalidId(targetUserId)) {
                    response.writeHead(400, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 400, error: "Unknown error." }));
                    return;
                }

                // Same response time whether or not the target exists
                const started = Date.now();
                const result = await sendFriendRequest(ipHash, targetUserId);
                await sleep(Math.max(0, 300 + Math.random() * 150 - (Date.now() - started)));

                if (result.success) {
                    response.writeHead(200, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 200 }));
                } else {
                    response.writeHead(400, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 400, error: result.error }));
                }
            } catch (error) {
                console.error('Error in /frienduser:', error.message);
                response.writeHead(500, { 'Content-Type': 'application/json' })
                    .end(JSON.stringify({ status: 500, error: "Internal server error." }));
            }
        } else if (request.method === 'POST' && request.url === "/unfrienduser") {
            try {
                const recentChanges = (friendChangeTimes.get(ipHash) || []).filter(time => Date.now() - time < 60000);
                if (recentChanges.length >= 30) {
                    response.writeHead(429, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 429, error: "Too many requests." }));
                    return;
                }
                remember(friendChangeTimes, ipHash, [...recentChanges, Date.now()]);

                if (Date.now() - bannedIps.get(clientIp) < 1800000) {
                    response.writeHead(403, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 403, error: "Unknown error." }));
                    return;
                }

                if (request.headers['user-agent'] !== 'UnityPlayer/6000.2.9f1 (UnityWebRequest/1.0, libcurl/8.10.1-DEV)') {
                    remember(bannedIps, clientIp, Date.now());
                    response.writeHead(403, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 403, error: "Unknown error." }));
                    return;
                }

                if (!checkOnline(ipHash) || !presence.has(ipHash)) {
                    response.writeHead(400, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 400, error: "You are not connected to the friends server yet. Try again in a few seconds." }));
                    return;
                }

                const data = await readRequestBody(request);

                if (!data.uid || typeof data.uid !== 'string') {
                    response.writeHead(400, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 400, error: "Unknown error." }));
                    return;
                }

                const targetHash = String(data.uid).replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 64);

                if (targetHash.length === 0) {
                    response.writeHead(400, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 400, error: "Unknown error." }));
                    return;
                }

                const result = await removeFriend(ipHash, targetHash);

                if (result.success) {
                    response.writeHead(200, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 200 }));
                } else {
                    response.writeHead(400, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ status: 400, error: result.error }));
                }
            } catch (error) {
                console.error('Error in /unfrienduser:', error.message);
                response.writeHead(500, { 'Content-Type': 'application/json' })
                    .end(JSON.stringify({ status: 500, error: "Internal server error." }));
            }
        } else if (request.method === 'GET' && request.url === '/gpt') {
            response.writeHead(501).end(JSON.stringify({ status: 501 }));
        } else if (request.method === 'POST' && request.url === '/spt') {
            response.writeHead(501).end(JSON.stringify({ status: 501 }));
        } else if (request.method === 'GET' && request.url === '/pt') {
            response.writeHead(501).end(JSON.stringify({ status: 501 }));
        } else if (!await require('./frontend').serveStatic(request, response)) {
            response.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 404 }));
        }
    } catch (error) {
        console.error('Error while processing request:', error.message);
        if (!response.headersSent) {
            response.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 500, error: "Internal server error." }));
        }
    }
});

// A connection that dribbles its headers or body out must not be held open
server.headersTimeout = 15000;
server.requestTimeout = 120000;
// Nor one that never reads its response
server.timeout = 120000;

// Messages are small JSON, and preferences or macros are the biggest thing friends send each other
const wsServer = new ws.Server({ server: server, maxPayload: 256 * 1024, closeTimeout: 5000 });
const MAX_SOCKETS = 20000;
// One network (an IPv4 address, or an IPv6 /64) may hold only so many sockets at once, keyed like the HTTP limiter so
// rotating X-IIS-Key cannot mint unlimited concurrent connections from one address. Raise if large shared exits are blocked.
const MAX_SOCKETS_PER_IP = 16;
const MAX_UNREAD_BYTES = 1024 * 1024;
const socketsPerKey = new Map();
const socketIntervals = new Map();
let connectedClients = new Map();
// Addresses with an open socket. /vote and /tts carry no friend key, so they are matched by address
const connectedIps = new Map();
const connectIntervals = new Map();

function checkOnline(ipHash) {
    const socket = connectedClients.get(ipHash);
    return socket && socket.readyState === ws.OPEN;
}

const patreon = require('./patreon')({
    connectedClients,
    readServerData,
    addPatron,
    readRequestBody,
    remember,
    getSecretKey: () => secretKey
});

const calls = require('./calls')({
    connectedClients,
    areFriends: async (a, b) => await checkFriendshipCached(a, b) && await checkFriendshipCached(b, a),
    nameOf: hash => presence.get(hash)?.name,
    remember
});

const images = require('./images')({
    connectedClients,
    areFriends: async (a, b) => await checkFriendshipCached(a, b) && await checkFriendshipCached(b, a),
    remember
});

wsServer.on('connection', (socket, request) => {
    const clientIp = realClientIp(request);
    const ipHash = identityOf(request, clientIp);

    socket.on('error', (error) => {
        console.error(`WebSocket error (${ipHash}):`, error.message);
    });

    if (connectedClients.size >= MAX_SOCKETS) {
        socket.close(1013, "Server is full");
        return;
    }

    const ipKey = limiterKey(clientIp);
    if ((socketsPerKey.get(ipKey) || 0) >= MAX_SOCKETS_PER_IP) {
        socket.close(1008, "Too many connections from your network");
        return;
    }

    if (Date.now() - connectIntervals.get(ipHash) < 10000) {
        socket.close(1008, "Please wait before reconnecting to the WebSocket");
        return;
    }

    if (checkOnline(ipHash)){
        socket.close(1008, "Already connected");
        return;
    }

    remember(connectIntervals, ipHash, Date.now());

    socket.isAlive = true;
    socket.on('pong', () => { socket.isAlive = true; });

    connectedClients.set(ipHash, socket);
    connectedIps.set(clientIp, (connectedIps.get(clientIp) || 0) + 1);
    socketsPerKey.set(ipKey, (socketsPerKey.get(ipKey) || 0) + 1);
    console.log(`Client connected: ${ipHash} (#${connectedClients.size})`);

    // Leaving and joining a room send two reports right after each other, so the newest one waits its turn instead of being dropped
    let newestPresence = null, presenceTimer = null, presenceAt = 0;
    const queuePresence = data => {
        newestPresence = data;
        presenceTimer ??= setTimeout(async () => {
            presenceTimer = null;
            presenceAt = Date.now();
            try {
                const report = cleanPresence(newestPresence);
                if (!report) console.log(`Refused presence from ${ipHash}`);
                else {
                    const claimed = await setPresence(ipHash, report);
                    // The ID is not theirs to claim, which also happens when switching to custom servers. Friends still see the name and room
                    if (claimed !== true && connectedClients.get(ipHash) === socket)
                        presence.set(ipHash, { ...report, userid: presence.get(ipHash)?.userid ?? null, second: claimed === 'second' ? report.userid : null });
                }
            } catch (error) {
                console.error('Error while saving presence:', error.message);
            }
        }, Math.max(0, presenceAt + 2500 - Date.now()));
    };

    socket.on('message', async (message, isBinary) => {
        if (isBinary) return calls.audio(socket, message);
        try {
            const tooSoon = Date.now() - socketIntervals.get(ipHash) < 2500;
            if (tooSoon && message.length > 1024 && !images.expects(ipHash)) return;

            const data = JSON.parse(message.toString());
            const command = data.command;

            if (command === "presence") {
                // Menus from before calls do not send this
                if (typeof data.calls === 'boolean') socket.canCall = data.calls;
                if (typeof data.images === 'boolean') socket.canImages = data.images;
                queuePresence(data);
                return;
            }

            if (typeof command === 'string' && command.startsWith('call')) {
                await calls.command(ipHash, socket, data);
                return;
            }

            if (typeof command === 'string' && command.startsWith('image')) {
                await images.command(ipHash, data);
                return;
            }

            if (tooSoon) return;
            remember(socketIntervals, ipHash, Date.now());

            if (!["invite", "reqinvite", "preferences", "theme", "macro", "message"].includes(command)) {
                console.log(`Invalid command from ${ipHash}: ${command}`);
                return;
            }

            if (!data.target || typeof data.target !== 'string') {
                console.log(`Missing or invalid target from ${ipHash}`);
                return;
            }

            const targetHash = String(data.target).replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 64);

            if (targetHash.length === 0) {
                console.log(`Empty target hash from ${ipHash}`);
                return;
            }

            const isFriend = await checkFriendshipCached(ipHash, targetHash);
            if (!isFriend) {
                console.log(`${ipHash} tried to send a message to ${targetHash}, who is not their friend`);
                return;
            }

            const targetSocket = connectedClients.get(targetHash);
            const targetOnline = targetSocket && targetSocket.readyState === ws.OPEN;
            if (!targetOnline) {
                console.log(`Target ${targetHash} is not online`);
                if (command !== "message") return;
            }

            let payload;
            switch (command) {
                case "invite":
                    if (!data.room || typeof data.room !== 'string') {
                        console.log(`Invalid room data from ${ipHash}`);
                        return;
                    }
                    const cleanRoom = String(data.room).replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 12);
                    if (cleanRoom.length === 0) {
                        console.log(`Empty room code from ${ipHash}`);
                        return;
                    }
                    payload = { command: "invite", from: ipHash, to: cleanRoom };
                    break;

                case "reqinvite":
                    payload = { command: "reqinvite", from: ipHash };
                    break;

                case "preferences":
                    if (!data.preferences) {
                        console.log(`Missing preferences data from ${ipHash}`);
                        return;
                    }
                    payload = { command: "preferences", from: ipHash, data: data.preferences };
                    break;

                case "theme":
                    if (!data.theme) {
                        console.log(`Missing theme data from ${ipHash}`);
                        return;
                    }
                    payload = { command: "theme", from: ipHash, data: data.theme };
                    break;

                case "macro":
                    if (!data.macro) {
                        console.log(`Missing macro data from ${ipHash}`);
                        return;
                    }
                    payload = { command: "macro", from: ipHash, data: data.macro };
                    break;

                case "message":
                    if (!data.message || typeof data.message !== 'string') {
                        console.log(`Invalid message from ${ipHash}`);
                        return;
                    }
                    if (!data.color || typeof data.color !== 'string') {
                        console.log(`Invalid color from ${ipHash}`);
                        return;
                    }
                    const cleanColor = String(data.color).replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 12);
                    const cleanMessage = String(data.message).slice(0, 512);
                    // The sender's own ID for the message, so its menu can recognize it in the history
                    const cid = typeof data.cid === 'string' && /^[a-zA-Z0-9]{8,32}$/.test(data.cid) ? data.cid : null;
                    const stored = await storeFriendMessage(ipHash, targetHash, cleanMessage, cleanColor, cid);
                    payload = { command: "message", from: ipHash, message: cleanMessage, color: cleanColor, ...stored };
                    break;
            }

            if (payload && targetOnline) {
                // A client that answers pings but never reads would pile up messages here
                if (targetSocket.bufferedAmount > MAX_UNREAD_BYTES) return targetSocket.terminate();
                targetSocket.send(JSON.stringify(payload));
            }

        } catch (error) {
            console.error('Error while processing WebSocket message:', error.message);
        }
    });

    socket.on('close', () => {
        clearTimeout(presenceTimer);
        if (connectedClients.get(ipHash) === socket) {
            connectedClients.delete(ipHash);
            presence.delete(ipHash);
            images.closed(ipHash);
        }
        calls.closed(ipHash, socket);
        const open = (connectedIps.get(clientIp) || 1) - 1;
        if (open > 0) connectedIps.set(clientIp, open); else connectedIps.delete(clientIp);
        const openKey = (socketsPerKey.get(ipKey) || 1) - 1;
        if (openKey > 0) socketsPerKey.set(ipKey, openKey); else socketsPerKey.delete(ipKey);
        console.log(`Client disconnected: ${ipHash}`);
    });
});

// Pings keep idle sockets open through proxies and clear dead ones so their owners can reconnect
setInterval(() => {
    wsServer.clients.forEach(client => {
        if (client.isAlive === false) return client.terminate();
        client.isAlive = false;
        try { client.ping(); } catch { client.terminate(); }
    });
}, 25000);

// ---- Auto update / restart ----
let restartingFlag = false;
let updateCheckingFlag = false;

const runGit = async (...args) => (await execFileAsync('git', args, { cwd: __dirname })).stdout.trim();

// Commit at startup (updated on every restart)
let startupCommit = 'unknown';
runGit('rev-parse', '--short', 'HEAD').then(h => { startupCommit = h; }).catch(e => console.error('Failed to get commit:', e.message));

// Pull if there are new commits upstream. Returns true if a pull happened
async function checkForUpdates() {
    if (updateCheckingFlag || restartingFlag) return false;
    updateCheckingFlag = true;
    try {
        await runGit('fetch', '--quiet');
        if (parseInt(await runGit('rev-list', '--count', 'HEAD..@{u}'), 10) === 0) return false;
        const changedFiles = (await runGit('diff', '--name-only', 'HEAD', '@{u}')).split('\n');
        if (process.env.UPDATE_REQUIRE_SIGNED === '1') await runGit('verify-commit', '@{u}');
        await runGit('pull', '--ff-only', '--quiet');
        console.log('Pulled updates');
        if (changedFiles.includes('package.json')) {
            console.log('package.json changed, running npm install');
            await execAsync('npm install --ignore-scripts --no-audit --no-fund', { cwd: __dirname });
        }
        return true;
    } finally {
        updateCheckingFlag = false;
    }
}

// systemd starts the service again when this process ends, and would kill a replacement started here along with it
const underSystemd = process.env.SYSTEMD_EXEC_PID === String(process.pid);

// Flush data, release the ports, then exit. Outside systemd a new process with the same arguments is started first
async function restartServer() {
    if (restartingFlag) return;
    restartingFlag = true;
    console.log('Restarting server');
    try {
        // The two flushes share one flag, and the second would be skipped while the first runs
        for (const flush of [flushRecordQueue, flushUserData]) {
            while (flushingFlag) await new Promise(resolve => setTimeout(resolve, 50));
            await flush();
        }
    } catch (e) {
        console.error('Failed to flush before restart:', e.message);
    }
    wsServer.clients.forEach(client => client.terminate());
    server.close(() => {
        if (!underSystemd) {
            spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
                cwd: process.cwd(), detached: true, stdio: 'inherit'
            }).unref();
        }
        // process.exit waits for running database reads, which can take minutes on a busy disk. Everything is flushed above
        process.kill(process.pid, 'SIGKILL');
    });
    server.closeAllConnections();
    require('./frontend').server.close();
    require('./frontend').server.closeAllConnections();
    require('./domains').server.close();
    require('./domains').server.closeAllConnections();
    if (adminServer) {
        adminServer.close();
        adminServer.closeAllConnections();
    }
}

setInterval(async () => {
    try {
        if (await checkForUpdates()) await restartServer();
    } catch (e) {
        console.error('Failed to check for updates:', e.message);
    }
}, 60000);

const port = process.env.PORT || 8080;
init().then(() => {
    server.listen(port, () => {
        console.log(`Server started at http://localhost:${port}/`);
    });
    const frontendPort = Number(port) + 1;
    require('./frontend').server.listen(frontendPort, () => {
        console.log(`Frontend started at http://localhost:${frontendPort}/`);
    });

    const domainsPort = process.env.DOMAINS_PORT || 8090;
    require('./domains').server.listen(domainsPort, () => {
        console.log(`Domain list started at http://localhost:${domainsPort}/`);
    });

    // Admin dashboard: the first free port above the frontend
    require('./admin').start({ firstPort: frontendPort + 1, telemetry, crashes, livelog, hashIp })
        .then(({ server: started }) => { adminServer = started; })
        .catch(error => console.error('Admin dashboard failed to start:', error.message));
}).catch(error => {
    console.error("Failed to initialize server:", error);
    process.exit(1);
});
