// The module names that exist in the menu (knownModules.json, rebuilt with scripts/extract-modules.js).
// Telemetry and crash reports can only mention modules from this list, so nobody can fill the most or least used
// lists with mods that do not exist.
const fs = require('fs');
const path = require('path');

// Case, spacing and punctuation do not matter when matching, but the official spelling is what gets stored
const canon = name => name.replace(/<[^>]*>/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');

const known = new Map();
try {
    for (const name of JSON.parse(fs.readFileSync(path.join(__dirname, 'knownModules.json'), 'utf8')))
        if (typeof name === 'string') known.set(canon(name), name);
} catch (error) {
    console.error('knownModules.json could not be read, module names will be rejected:', error.message);
}

// The official name for a reported module, or null when no such module exists
function resolve(name) {
    if (typeof name !== 'string' || name.length > 80) return null;
    const key = canon(name);
    return key ? known.get(key) || null : null;
}

module.exports = { resolve, size: () => known.size };
