const path = require('path');

let library;
try {
    library = require('html-minifier-terser');
} catch (error) {
    console.error('Minifier unavailable, serving files as they are:', error.message);
}

const options = {
    collapseWhitespace: true,
    conservativeCollapse: true,
    removeComments: true,
    minifyCSS: true,
    minifyJS: true
};

const wrappers = {
    '.html': ['', ''],
    '.css': ['<style>', '</style>'],
    '.js': ['<script>', '</script>']
};

const cache = new Map();

async function run(file, source) {
    const [open, close] = wrappers[path.extname(file).toLowerCase()];
    const text = source.toString('utf8');
    // The wrapper tag would end early at a closing tag inside the file
    if (open && text.toLowerCase().includes(close.slice(0, -1))) return source;
    try {
        const output = await library.minify(open + text + close, options);
        return Buffer.from(output.slice(open.length, output.length - close.length));
    } catch (error) {
        console.error(`Could not minify ${path.basename(file)}:`, error.message);
        return source;
    }
}

const canMinify = file => Boolean(library) && path.extname(file).toLowerCase() in wrappers;

function minify(file, source) {
    if (!canMinify(file)) return Promise.resolve(source);
    const cached = cache.get(file);
    if (cached && cached.source.equals(source)) return cached.output;
    const output = run(file, source);
    cache.set(file, { source, output });
    return output;
}

module.exports = { minify, canMinify };
