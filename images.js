// Images between friends. One only goes through after the other person said yes, and it is only passed on, never kept or logged
const ws = require('ws');

const ANSWER_MS = Number(process.env.IMAGE_ANSWER_MS) || 65000;
const MAX_DATA = 200000; // Base64, so about 150 KB
const WINDOW_MS = 60000;
const OFFERS_PER_SENDER = 10;
const OFFERS_PER_PAIR = 6;
// Everything images may send out in a minute, so they can never use up the connection the rest of the server needs
const TOTAL_BYTES = Number(process.env.IMAGE_TOTAL_BYTES) || 15000000;

module.exports = ({ connectedClients, areFriends, remember }) => {
    const offers = new Map(); // Who sends -> { id, to, accepted, until }
    const offerTimes = new Map();
    let windowStart = 0, windowBytes = 0;

    function send(hash, payload) {
        const socket = connectedClients.get(hash);
        if (socket?.readyState !== ws.OPEN) return false;
        if (socket.bufferedAmount > 1024 * 1024) { socket.terminate(); return false; }
        socket.send(JSON.stringify(payload));
        return true;
    }

    function allow(key, limit) {
        const recent = (offerTimes.get(key) || []).filter(time => Date.now() - time < WINDOW_MS);
        if (recent.length >= limit) return false;
        remember(offerTimes, key, [...recent, Date.now()]);
        return true;
    }

    function current(from) {
        const offer = offers.get(from);
        if (offer && Date.now() > offer.until) offers.delete(from);
        return offers.get(from);
    }

    async function offer(hash, target, id) {
        const reply = reason => send(hash, { command: 'imagereply', from: 'Server', id, reason });
        if (!allow(hash, OFFERS_PER_SENDER) || !allow(hash + target, OFFERS_PER_PAIR)) return reply('limit');
        if (!await areFriends(hash, target)) return reply('notfriends');
        const socket = connectedClients.get(target);
        if (socket?.readyState !== ws.OPEN) return reply('offline');
        if (socket.canImages === undefined) return reply('old');
        if (!socket.canImages) return reply('declined');
        remember(offers, hash, { id, to: target, accepted: false, until: Date.now() + ANSWER_MS });
        send(target, { command: 'imageoffer', from: hash, id });
    }

    function answer(hash, target, id, accept) {
        const offer = current(target);
        if (offer?.id !== id || offer.to !== hash || offer.accepted) return;
        if (accept === true) {
            offer.accepted = true;
            offer.until = Date.now() + ANSWER_MS;
        } else offers.delete(target);
        send(target, { command: 'imagereply', from: 'Server', id, reason: accept === true ? 'accepted' : 'declined' });
    }

    async function image(hash, target, id, data) {
        const offer = current(hash);
        if (offer?.id !== id || offer.to !== target || !offer.accepted) return;
        offers.delete(hash);
        const fail = reason => {
            for (const who of [hash, target]) send(who, { command: 'imagereply', from: 'Server', id, reason });
        };
        if (typeof data !== 'string' || data.length > MAX_DATA || !data.startsWith('/9j/') || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return fail('failed');
        if (!await areFriends(hash, target)) return fail('notfriends');
        if (Date.now() - windowStart > WINDOW_MS) { windowStart = Date.now(); windowBytes = 0; }
        if (windowBytes + data.length > TOTAL_BYTES) return fail('busy');
        windowBytes += data.length;
        send(hash, { command: 'imagereply', from: 'Server', id, reason: send(target, { command: 'image', from: hash, id, data }) ? 'sent' : 'offline' });
    }

    return {
        // Images are bigger than what may come right after another message, so they are only let through when someone waits for one
        expects: hash => current(hash)?.accepted === true,
        closed: hash => offers.delete(hash),
        async command(hash, data) {
            const { command, target, id } = data;
            if (typeof target !== 'string' || !/^[a-f0-9]{64}$/.test(target) || target === hash || typeof id !== 'string' || !/^[a-z0-9]{8,32}$/i.test(id)) return;
            if (command === 'imageoffer') await offer(hash, target, id);
            else if (command === 'imageanswer') answer(hash, target, id, data.accept);
            else if (command === 'image') await image(hash, target, id, data.data);
        }
    };
};
