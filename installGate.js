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

// Decides whether a report from an install is believable, so one address cannot invent a crowd of installs.
// Runs after the report has been validated, in memory only: nothing here is written anywhere, and a restart clears it.
// An install ID is chosen by the client, so the limits are on how many of them one address can use, how often one of them can
// report, and how many new ones the whole server will accept per hour.
const HOUR = 3600000, DAY = 86400000;

const LIMITS = {
    installsPerAddressHour: 2,   // different installs one address may report as in an hour
    installsPerAddressDay: 4,    // and in a day (a household, not a farm)
    addressesPerInstallDay: 3,   // one install is one device; it does not hop between many addresses
    reportsPerInstallHour: { telemetry: 8, crash: 4 },
    newInstallsPerHour: 600,     // all addresses together
    maxAddresses: 50000,         // tracked at once, so the tables cannot be grown without limit
    maxInstalls: 100000
};

function createInstallGate() {
    const addresses = new Map(); // address -> Map(install -> first seen)
    const installs = new Map();  // install -> { addresses: Set, first, reports: { channel: [timestamps] } }
    const fresh = [];            // timestamps of installs first seen, for the server-wide cap

    function prune() {
        const now = Date.now();
        for (const [address, seen] of addresses) {
            for (const [install, t] of seen) if (now - t >= DAY) seen.delete(install);
            if (!seen.size) addresses.delete(address);
        }
        for (const [install, info] of installs)
            if (now - info.first >= DAY) installs.delete(install);
            else for (const channel of Object.keys(info.reports))
                info.reports[channel] = info.reports[channel].filter(t => now - t < HOUR);
        while (fresh.length && now - fresh[0] >= HOUR) fresh.shift();
    }
    setInterval(prune, 10 * 60 * 1000).unref();

    // True if this report may be stored. `channel` is 'telemetry' or 'crash'.
    function admit(address, install, channel) {
        const now = Date.now();
        while (fresh.length && now - fresh[0] >= HOUR) fresh.shift();

        let seen = addresses.get(address);
        let info = installs.get(install);
        const known = seen !== undefined && seen.has(install);

        if (!known) {
            // A new pairing of this address and this install
            if (!seen && addresses.size >= LIMITS.maxAddresses) return false;
            if (!info && installs.size >= LIMITS.maxInstalls) return false;

            let lastHour = 0, lastDay = 0;
            if (seen) for (const t of seen.values()) { lastDay++; if (now - t < HOUR) lastHour++; }
            if (lastHour >= LIMITS.installsPerAddressHour || lastDay >= LIMITS.installsPerAddressDay) return false;

            if (info && !info.addresses.has(address) && info.addresses.size >= LIMITS.addressesPerInstallDay) return false;
            if (!info && fresh.length >= LIMITS.newInstallsPerHour) return false;
        }

        if (!info) {
            info = { addresses: new Set(), first: now, reports: {} };
            installs.set(install, info);
            fresh.push(now);
        }

        const list = (info.reports[channel] || []).filter(t => now - t < HOUR);
        if (list.length >= (LIMITS.reportsPerInstallHour[channel] || 4)) { info.reports[channel] = list; return false; }
        list.push(now);
        info.reports[channel] = list;

        if (!seen) { seen = new Map(); addresses.set(address, seen); }
        if (!known) seen.set(install, now);
        info.addresses.add(address);
        return true;
    }

    return { admit, LIMITS };
}

module.exports = { createInstallGate, LIMITS };
