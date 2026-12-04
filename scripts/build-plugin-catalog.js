'use strict';
/**
 * Rebuild plugin-packages/catalog.json with SHA-256 hashes.
 * Run after changing anything in plugin-packages/: npm run plugins:catalog
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', 'plugin-packages');
const output = path.join(root, 'catalog.json');
const plugins = [];

for (const name of fs.readdirSync(root).sort()) {
  const dir = path.join(root, name);
  if (!fs.statSync(dir).isDirectory()) continue;
  const manifestPath = path.join(dir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) continue;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const files = Array.isArray(manifest.files) && manifest.files.length ? manifest.files : ['manifest.json', manifest.main || 'index.js'];
  const integrity = {};
  for (const file of files) {
    const full = path.join(dir, file);
    if (!fs.existsSync(full)) throw new Error(`${name}: missing ${file}`);
    integrity[file] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
  }
  plugins.push({
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    permissions: manifest.permissions || [],
    dir: name,
    files,
    integrity,
  });
}

fs.writeFileSync(output, JSON.stringify({ generatedAt: new Date().toISOString(), plugins }, null, 2) + '\n');
console.log(`Wrote ${output} with ${plugins.length} plugin(s).`);
