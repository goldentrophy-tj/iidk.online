// Voice calls between friends. Each call is a small group held in memory; audio is only passed on, never kept or logged
const crypto = require('crypto');
const ws = require('ws');

const CALL_SIZE = 8; // People in a call and people it is ringing, together
const MAX_CALLS = 50;
const MAX_RINGS_AT_ONCE = 3;
const RING_MS = Number(process.env.CALL_RING_MS) || 30000;
// A dropped socket keeps its place this long, because reconnecting takes the menu 15 seconds or more
const AWAY_MS = Number(process.env.CALL_AWAY_MS) || 45000;
const RING_WINDOW_MS = 120000;
const RINGS_PER_CALLER = 12;
const RINGS_PER_PAIR = 4;

// Audio: [kind, slot, sequence (2 bytes), opus]. The menu sends 12.5 frames of about 150 bytes a second while someone talks,
// with how loud it is in place of the slot. The first menus with calls send 25 of about 120 bytes, with a 0 there
const HEADER = 4;
const MAX_FRAME = 300;
const FRAMES_PER_SECOND = 30, FRAME_BURST = 20;
const BYTES_PER_SECOND = 3500, BYTE_BURST = 4500;
// Nobody follows more than this many people at once, so the quieter ones are not passed on
const MAX_HEARD = 3;
const LOUDER = 6; // Decibels it takes to replace someone
const USUAL_LOUDNESS = 70;
const PAUSE_MS = 300;
const COLOR_MS = Number(process.env.CALL_COLOR_MS) || 5000;
// More than this unsent means the receiver is behind, and old audio is worth nothing
const MAX_UNSENT = 4096;
// Everything calls may send out, so they can never use up the connection the rest of the server needs
const TOTAL_BYTES_PER_SECOND = 500000;
const FRAME_OVERHEAD = 66;
const MAX_REFUSED = 100;

const BINARY = { binary: true };

function createBucket(rate, burst) {
    let left = burst, at = Date.now();
    return cost => {
        const now = Date.now();
        left = Math.min(burst, left + (now - at) * rate / 1000);
        at = now;
        if (left < cost) return false;
        left -= cost;
        return true;
    };
}

module.exports = ({ connectedClients, areFriends, nameOf, remember }) => {
    const calls = new Map(); // Call ID -> { id, seats: who is in it, rings: who it is ringing }
    const seated = new Map(); // Who -> their seat
    const ringing = new Map(); // Who -> the rings they can answer, by call ID
    const ringTimes = new Map();
    const totalBytes = createBucket(TOTAL_BYTES_PER_SECOND, TOTAL_BYTES_PER_SECOND);

    function send(hash, payload) {
        const socket = connectedClients.get(hash);
        if (socket?.readyState !== ws.OPEN) return;
        if (socket.bufferedAmount > 1024 * 1024) return socket.terminate();
        socket.send(JSON.stringify({ from: 'Server', ...payload }));
    }

    const cleanColor = color => /^[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : 'ffffff';

    function allowRing(key, limit) {
        const recent = (ringTimes.get(key) || []).filter(time => Date.now() - time < RING_WINDOW_MS);
        if (recent.length >= limit) return false;
        remember(ringTimes, key, [...recent, Date.now()]);
        return true;
    }

    // Who is in the call, without their hashes: they do not all have to be friends with each other
    function broadcast(call) {
        clearTimeout(call.colorTimer);
        call.colorTimer = null;
        const members = [...call.seats.values()].map(seat => ({ slot: seat.slot, key: seat.key, name: seat.name = nameOf(seat.hash) || seat.name, color: seat.color, away: !seat.socket }));
        for (const seat of call.seats.values())
            send(seat.hash, { command: 'callstate', call: call.id, you: seat.slot, ringing: call.rings.size, members });
    }

    // Ends a call nobody else is in or can still answer, otherwise shows everyone in it how it changed
    function settle(call) {
        if (!calls.has(call.id)) return;
        if (call.seats.size > 1 || (call.seats.size === 1 && call.rings.size > 0)) return broadcast(call);
        calls.delete(call.id);
        clearTimeout(call.colorTimer);
        for (const seat of call.seats.values()) removeSeat(seat);
    }

    function sit(call, hash, socket, color, inviter) {
        let slot = call.nextSlot;
        const taken = new Set([...call.seats.values()].map(seat => seat.slot));
        while (taken.has(slot)) slot = (slot + 1) % CALL_SIZE;
        call.nextSlot = (slot + 1) % CALL_SIZE;
        const seat = {
            call, hash, socket, slot, inviter, key: ++call.joins, name: nameOf(hash) || '', color: cleanColor(color), timer: null, heard: false, loudness: 0, talkedAt: 0,
            frames: createBucket(FRAMES_PER_SECOND, FRAME_BURST), bytes: createBucket(BYTES_PER_SECOND, BYTE_BURST)
        };
        call.seats.set(hash, seat);
        seated.set(hash, seat);
        socket.callSeat = seat;
    }

    function removeSeat(seat) {
        clearTimeout(seat.timer);
        seat.call.seats.delete(seat.hash);
        if (seated.get(seat.hash) === seat) seated.delete(seat.hash);
        if (seat.socket?.callSeat === seat) seat.socket.callSeat = null;
        send(seat.hash, { command: 'callover', call: seat.call.id });
    }

    function removeRing(ring) {
        clearTimeout(ring.timer);
        ring.call.rings.delete(ring.to);
        const rings = ringing.get(ring.to);
        rings?.delete(ring.call.id);
        if (rings?.size === 0) ringing.delete(ring.to);
    }

    function endRing(ring, reason) {
        removeRing(ring);
        send(ring.to, { command: 'callend', call: ring.call.id, reason });
        send(ring.from, { command: 'callreply', target: ring.to, reason });
        settle(ring.call);
    }

    function leave(hash) {
        const seat = seated.get(hash);
        if (!seat) return;
        removeSeat(seat);
        for (const ring of [...seat.call.rings.values()]) {
            if (ring.from !== hash) continue;
            removeRing(ring);
            send(ring.to, { command: 'callend', call: seat.call.id, reason: 'cancelled' });
        }
        settle(seat.call);
    }

    function accept(hash, socket, ring, color) {
        leave(hash);
        if (ring.call.rings.get(hash) !== ring) return;
        removeRing(ring);
        sit(ring.call, hash, socket, color, ring.from);
        for (const other of [...(ringing.get(hash)?.values() || [])]) endRing(other, 'busy');
        broadcast(ring.call);
    }

    async function invite(hash, socket, data) {
        const target = typeof data.target === 'string' ? data.target.toLowerCase() : '';
        if (!/^[a-f0-9]{64}$/.test(target) || target === hash) return;

        const reply = reason => send(hash, { command: 'callreply', target, reason });
        if (!allowRing(hash, RINGS_PER_CALLER) || !allowRing(hash + target, RINGS_PER_PAIR)) return reply('limit');

        const turn = socket.callTurn;
        const friends = await areFriends(hash, target);
        // They may have hung up or dropped while the database was asked
        if (connectedClients.get(hash) !== socket || socket.callTurn !== turn) return;
        if (!friends) return reply('notfriends');

        // Both calling each other at once is the same as answering
        const back = [...(ringing.get(hash)?.values() || [])].find(ring => ring.from === target);
        if (back) return accept(hash, socket, back, data.color);

        const targetSocket = connectedClients.get(target);
        if (targetSocket?.readyState !== ws.OPEN) return reply('offline');
        if (targetSocket.canCall === undefined) return reply('old');
        if (!targetSocket.canCall) return reply('unavailable');

        // A seat kept for an earlier connection
        if (seated.has(hash) && seated.get(hash).socket !== socket) leave(hash);
        let call = seated.get(hash)?.call;
        if (call && (call.seats.has(target) || call.rings.has(target))) return reply('already');
        if (seated.has(target) || ringing.get(target)?.size >= MAX_RINGS_AT_ONCE) return reply('busy');
        if (call && call.seats.size + call.rings.size >= CALL_SIZE) return reply('full');

        if (!call) {
            if (calls.size >= MAX_CALLS) return reply('crowded');
            call = { id: crypto.randomBytes(8).toString('hex'), seats: new Map(), rings: new Map(), joins: 0, nextSlot: 0, colorTimer: null };
            calls.set(call.id, call);
            sit(call, hash, socket, data.color, null);
        }

        const ring = { call, from: hash, to: target, timer: null };
        ring.timer = setTimeout(() => endRing(ring, 'timeout'), RING_MS);
        call.rings.set(target, ring);
        if (!ringing.has(target)) ringing.set(target, new Map());
        ringing.get(target).set(call.id, ring);

        send(target, { command: 'callring', call: call.id, caller: hash, others: call.seats.size - 1 });
        reply('ringing');
        broadcast(call);
    }

    async function command(hash, socket, data) {
        // Separate from the wait between other commands, so hanging up always works
        socket.callCommands ??= createBucket(1, 6);
        if (!socket.callCommands(1)) return;

        const ring = ringing.get(hash)?.get(data.call);
        const seat = seated.get(hash);
        switch (data.command) {
            case 'call':
                return invite(hash, socket, data);
            case 'callaccept':
                // A call they started just before is not wanted anymore
                socket.callTurn = (socket.callTurn || 0) + 1;
                if (ring) accept(hash, socket, ring, data.color);
                else send(hash, { command: 'callover', call: String(data.call).slice(0, 16) });
                return;
            case 'calldecline':
                if (ring) endRing(ring, data.unavailable === true ? 'unavailable' : 'declined');
                return;
            case 'callleave':
                socket.callTurn = (socket.callTurn || 0) + 1;
                return leave(hash);
            case 'callcolor':
                if (!seat || seat.color === cleanColor(data.color)) return;
                seat.color = cleanColor(data.color);
                // Some colors never stop changing, and every change goes to everyone
                seat.call.colorTimer ??= setTimeout(broadcast, COLOR_MS, seat.call);
                return;
            case 'callrejoin':
                if (!seat || seat.call.id !== data.call) return send(hash, { command: 'callover', call: String(data.call).slice(0, 16) });
                clearTimeout(seat.timer);
                seat.socket = socket;
                socket.callSeat = seat;
                return broadcast(seat.call);
        }
    }

    function isHeard(seat, frame) {
        const now = Date.now();
        const loudness = Math.min(frame[1] || USUAL_LOUDNESS, 100);
        if (now - seat.talkedAt > PAUSE_MS) {
            seat.heard = false;
            seat.loudness = loudness;
        }
        seat.loudness += (loudness - seat.loudness) * 0.3;
        seat.talkedAt = now;

        if (!seat.heard) {
            const others = [...seat.call.seats.values()].filter(other => other.heard && now - other.talkedAt <= PAUSE_MS);
            if (others.length >= MAX_HEARD) {
                const quietest = others.reduce((a, b) => b.loudness < a.loudness ? b : a);
                if (seat.loudness < quietest.loudness + LOUDER) return false;
                quietest.heard = false;
            }
        }
        seat.heard = frame[0] === 1;
        return true;
    }

    // Runs for every audio frame, so nothing is parsed or looked up before the cheap checks are done
    function audio(socket, frame) {
        const seat = socket.callSeat;
        if (!seat || seat.call.seats.size < 2 || frame.length <= HEADER || frame.length > MAX_FRAME || frame[0] < 1 || frame[0] > 2
            || !seat.frames(1) || !seat.bytes(frame.length)) {
            // Frames already on their way when a call ends are normal, a stream of them is not
            socket.callRefused ??= createBucket(MAX_REFUSED / 10, MAX_REFUSED);
            if (!socket.callRefused(frame.length > 4096 ? 10 : 1)) socket.terminate();
            return;
        }

        if (!isHeard(seat, frame)) return;
        frame[1] = seat.slot;
        for (const other of seat.call.seats.values())
            if (other !== seat && other.socket?.readyState === ws.OPEN && other.socket.bufferedAmount < MAX_UNSENT && totalBytes(frame.length + FRAME_OVERHEAD))
                other.socket.send(frame, BINARY);
    }

    // A newer connection of the same person may already have taken over
    function closed(hash, socket) {
        if (!connectedClients.has(hash)) for (const ring of [...(ringing.get(hash)?.values() || [])]) endRing(ring, 'offline');
        const seat = seated.get(hash);
        if (seat?.socket !== socket) return;
        if (seat.call.seats.size < 2) return leave(hash);
        seat.socket = null;
        clearTimeout(seat.timer);
        seat.timer = setTimeout(() => leave(hash), AWAY_MS);
        broadcast(seat.call);
    }

    // Everyone in a call was invited by a friend, so whoever was invited by the other one goes
    function unfriended(a, b) {
        for (const [from, to] of [[a, b], [b, a]]) {
            for (const ring of [...(ringing.get(to)?.values() || [])]) if (ring.from === from) endRing(ring, 'notfriends');
        }
        const first = seated.get(a), second = seated.get(b);
        if (!first || first.call !== second?.call) return;
        if (first.inviter === b) leave(a);
        else if (second.inviter === a || first.call.seats.size === 2) leave(b);
    }

    return { command, audio, closed, unfriended, ringTimes, RING_WINDOW_MS };
};
