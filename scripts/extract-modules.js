// Rebuilds knownModules.json from the menu source: node scripts/extract-modules.js "<path to the menu repo>"
// Telemetry only counts module names found in this list, so a client cannot claim to use a mod that does not exist.
// Run it again whenever the menu gains modules, and commit the result.
const fs = require('fs');
const path = require('path');

const root = process.argv[2];
if (!root) { console.error('Usage: node scripts/extract-modules.js <menu repo>'); process.exit(1); }

const names = new Set();
const cleanName = text => text.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
const add = name => { name = cleanName(name || ''); if (name && name.length <= 64 && !/[\r\n]/.test(name)) names.add(name); };

// Reads an interpolated string that starts right after `$"`, quotes inside {} included
function readInterpolated(source, start) {
  let i = start, depth = 0, text = '';
  while (i < source.length) {
    const c = source[i];
    if (c === '\\') { text += source.slice(i, i + 2); i += 2; continue; }
    if (depth === 0 && c === '"') return { text, end: i + 1 };
    if (c === '{') depth++;
    else if (c === '}') depth--;
    text += c; i++;
  }
  return null;
}

const manager = fs.readFileSync(path.join(root, 'Modules', 'Manager.cs'), 'utf8');
for (const m of manager.matchAll(/\bname = "((?:[^"\\]|\\.)+)"/g)) add(m[1]);
for (const m of manager.matchAll(/\bname = \$"/g)) {
  const found = readInterpolated(manager, m.index + m[0].length);
  if (!found) continue;
  const text = found.text.replace(/\{(?:Strings\.)?Bracket\("[a-z]+", "([^"]+)"\)\}/g, '[$1]');
  if (!text.includes('{')) add(text);
}
for (const m of manager.matchAll(/ButtonHelper\.Create(?:Numeric)?(?:<[^>]*>)?\(\s*"((?:[^"\\]|\\.)+)"/g)) add(m[1]);

// Emotes are built in a loop: "Emote <TITLE>"
const movement = fs.readFileSync(path.join(root, 'Modules', 'Categories', 'Movement.cs'), 'utf8');
const emotes = movement.slice(movement.indexOf('class FortniteEmotes'));
for (const m of emotes.matchAll(/\bE\("((?:[^"\\]|\\.)+)"/g)) add('Emote ' + m[1]);
add('Exit Fortnite Emotes');
add('Stop Emote');

const sorted = [...names].sort((a, b) => a.localeCompare(b));
fs.writeFileSync(path.join(__dirname, '..', 'knownModules.json'), JSON.stringify(sorted, null, 1) + '\n');
console.log(sorted.length + ' module names written');
