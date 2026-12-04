'use strict';
/**
 * `.plugins` — private plugin marketplace commands (owner only).
 */
const { cmd } = require('../command');
const manager = require('../lib/pluginManager');

function permissionLabel(permissions) {
  return permissions.length ? permissions.join(', ') : 'none';
}

function listText(items) {
  if (!items.length) return 'No plugins are installed.\n\nUse .plugins search to browse the curated catalogue.';
  return [
    '🧩 *Installed plugins*',
    ...items.map(item => [
      `• *${item.name}* v${item.version} — ${item.enabled ? 'enabled' : 'disabled'}`,
      `  ${item.description || ''}`,
      `  Permissions: ${permissionLabel(item.permissions)}`,
      item.pendingApproval ? '  ⚠️ Waiting for approval' : '',
      item.updateAvailable ? '  ⬆️ Update available' : '',
      item.error ? `  ❌ ${item.error}` : '',
    ].filter(Boolean).join('\n')),
    '',
    'Info: .plugins info <name>',
  ].join('\n');
}

function catalogText(items) {
  if (!items.length) return 'No matching plugins in the catalogue.';
  return [
    '🧩 *Plugin catalogue*',
    ...items.map(item => [
      `• *${item.name}* v${item.version}${item.installed ? ` — ${item.enabled ? 'enabled' : 'installed'}` : ''}`,
      `  ${item.description}`,
      `  Permissions: ${permissionLabel(item.permissions)}`,
    ].join('\n')),
    '',
    'Install: .plugins install <name>',
  ].join('\n');
}

cmd({
  pattern: 'plugins',
  alias: ['plugin'],
  desc: 'Private plugin marketplace: list, search, install, enable, disable, update',
  category: 'owner',
  fromMe: true,
}, async (_sock, _mek, _msg, c) => {
  if (!c.isOwner) return c.reply('⛔ This is an owner-only command.');
  const action = String(c.args[0] || 'list').toLowerCase();
  const name = String(c.args[1] || '').trim();

  try {
    if (['list', 'installed'].includes(action)) return c.reply(listText(manager.list()));

    if (action === 'search') return c.reply(catalogText(manager.search(c.args.slice(1).join(' '))));

    if (action === 'status') {
      const status = manager.status();
      return c.reply([
        '🧩 *Plugin marketplace status*',
        `App version: ${status.appVersion}`,
        `Catalogue: ${status.catalogue} plugin(s)`,
        `Installed: ${status.installed} • Enabled: ${status.enabled}`,
        `Optional directory: ${status.optionalDir}`,
        '',
        '_Plugins run in the bot process. Only install packages you trust._',
      ].join('\n'));
    }

    if (action === 'info') {
      if (!name) return c.reply('Usage: .plugins info <name>');
      const info = manager.info(name);
      return c.reply([
        `🧩 *${name}*`,
        info.manifest ? info.manifest.description : (info.catalogue?.description || ''),
        `Version: ${info.installed?.version || info.catalogue?.version || '?'}`,
        `Installed: ${info.installed ? 'yes' : 'no'} • Enabled: ${info.enabled ? 'yes' : 'no'}`,
        `Permissions: ${permissionLabel(info.installed?.permissions || info.catalogue?.permissions || [])}`,
        info.manifest?.dobby?.minVersion ? `Requires Dobby ${info.manifest.dobby.minVersion}+` : '',
        info.missingDependencies?.length ? `Missing dependencies: ${info.missingDependencies.join(', ')}` : '',
        info.pendingApproval ? '⚠️ Waiting for owner approval' : '',
        info.error ? `❌ ${info.error}` : '',
        '',
        info.installed ? 'Enable: .plugins enable ' + name : 'Install: .plugins install ' + name,
      ].filter(Boolean).join('\n'));
    }

    if (action === 'install') {
      if (!name) return c.reply('Usage: .plugins install <name>');
      const result = await manager.install(name);
      const lines = [
        `✅ *${result.name}* v${result.version} installed.`,
        `Permissions: ${permissionLabel(result.permissions)}`,
      ];
      if (result.missingDependencies.length) lines.push(`⚠️ Missing dependencies: ${result.missingDependencies.join(', ')}`);
      if (result.needsApproval) {
        lines.push('', '⚠️ This plugin requests sensitive permissions and needs explicit approval.', `Run: .plugins approve ${result.name} ${result.approvalToken}`);
      } else {
        lines.push('', `Enable it with: .plugins enable ${result.name}`);
      }
      lines.push('', '_Only install plugins from sources you trust. Plugins run in the bot process._');
      return c.reply(lines.join('\n'));
    }

    if (action === 'approve') {
      const token = String(c.args[2] || '').trim();
      if (!name || !token) return c.reply('Usage: .plugins approve <name> <token>');
      manager.approve(name, token);
      return c.reply(`✅ *${name}* approved. Enable it with .plugins enable ${name}`);
    }

    if (action === 'enable') {
      if (!name) return c.reply('Usage: .plugins enable <name>');
      await manager.enable(name);
      return c.reply(`✅ *${name}* enabled.`);
    }

    if (action === 'disable') {
      if (!name) return c.reply('Usage: .plugins disable <name>');
      manager.disable(name);
      return c.reply(`⏸️ *${name}* disabled. Its commands are ignored until it is enabled again or the bot restarts.`);
    }

    if (action === 'uninstall') {
      if (!name) return c.reply('Usage: .plugins uninstall <name>');
      manager.uninstall(name);
      return c.reply(`🗑️ *${name}* uninstalled.`);
    }

    if (action === 'update') {
      if (name) {
        const result = await manager.update(name);
        return c.reply(result.updated ? `✅ *${name}* updated to v${result.version}.` : `*${name}* is already up to date (v${result.version}).`);
      }
      const results = [];
      for (const plugin of manager.list()) {
        try {
          const result = await manager.update(plugin.name);
          results.push(result.updated ? `• ${plugin.name} → v${result.version}` : `• ${plugin.name} — up to date`);
        } catch (err) {
          results.push(`• ${plugin.name} — ❌ ${err.message}`);
        }
      }
      return c.reply(['🔄 *Plugin updates*', ...(results.length ? results : ['No plugins installed.'])].join('\n'));
    }

    return c.reply([
      '🧩 *Plugin marketplace*',
      '',
      '.plugins list',
      '.plugins search [query]',
      '.plugins info <name>',
      '.plugins install <name>',
      '.plugins approve <name> <token>',
      '.plugins enable <name>',
      '.plugins disable <name>',
      '.plugins update [name]',
      '.plugins uninstall <name>',
      '.plugins status',
    ].join('\n'));
  } catch (err) {
    return c.reply(`❌ ${err?.message || err}`);
  }
});
