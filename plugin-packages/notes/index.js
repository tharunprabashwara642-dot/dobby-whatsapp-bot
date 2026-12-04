'use strict';
/**
 * Personal notes plugin (optional, storage permission only).
 * Install with: .plugins install notes
 */
module.exports = function register(api) {
  const fs = require('fs');
  const path = require('path');
  const file = path.join(api.dataDir, 'notes.json');

  function read() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return data && typeof data === 'object' ? data : {};
    } catch { return {}; }
  }

  function write(data) {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  api.cmd({
    pattern: 'note',
    alias: ['notes'],
    desc: 'Personal notes: save, list or delete',
    category: 'personal',
  }, async (_sock, _mek, _msg, c) => {
    const action = String(c.args[0] || 'list').toLowerCase();
    const owner = String(c.sender || c.from);
    const data = read();
    const notes = Array.isArray(data[owner]) ? data[owner] : [];

    if (action === 'save' || action === 'add') {
      const text = c.args.slice(1).join(' ').trim();
      if (!text) return c.reply(`Usage: ${c.prefix}note save <text>`);
      notes.push({ id: Date.now().toString(36), text: text.slice(0, 2000), at: Date.now() });
      data[owner] = notes.slice(-200);
      write(data);
      return c.reply(`✅ Note saved (${data[owner].length} total).`);
    }

    if (action === 'delete' || action === 'remove') {
      const id = String(c.args[1] || '').trim();
      const index = notes.findIndex(note => note.id === id);
      if (index < 0) return c.reply('No note with that id.');
      notes.splice(index, 1);
      data[owner] = notes;
      write(data);
      return c.reply('🗑️ Note deleted.');
    }

    if (!notes.length) return c.reply(`📝 No notes yet.\nUsage: ${c.prefix}note save <text>`);
    return c.reply([
      '📝 *Your notes*',
      ...notes.slice(-20).map(note => `• ${note.id} — ${note.text}`),
      '',
      `Delete: ${c.prefix}note delete <id>`,
    ].join('\n'));
  });
};
