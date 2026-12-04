'use strict';
const { cmd } = require('../command');
const menuMode = require('../lib/menuMode');

function ownerOnly(c) {
  if (!c.isOwner) {
    c.reply('⛔ Owner only.');
    return false;
  }
  return true;
}

cmd({ pattern: 'buttons', desc: 'Owner: enable interactive button/list menus', category: 'owner', fromMe: true }, async (_s, _m, _msg, c) => {
  if (!ownerOnly(c)) return;
  const accountId = c.accountId || 'default';
  try {
    menuMode.set(accountId, 'interactive');
  } catch (err) {
    return c.reply(`❌ Could not save menu mode: ${err.message}`);
  }
  const env = menuMode.envState();
  if (!env.enabled) {
    return c.reply([
      '✅ *Interactive Mode preference saved*',
      '',
      '⚠️ Menus are still text-only because the operator set *INTERACTIVE_ENABLED=false*.',
      'This is a deliberate global safety switch; .buttons does not override it.',
      `👤 Account: ${accountId}`,
    ].join('\n'));
  }
  if (env.textOnly) {
    return c.reply([
      '✅ *Interactive Mode preference saved*',
      '',
      '⚠️ Menus are still text-only because the operator set *INTERACTIVE_TEXT_ONLY=true*.',
      'This global override is stronger than per-account mode.',
      `👤 Account: ${accountId}`,
    ].join('\n'));
  }
  return c.reply([
    '✅ *Native buttons enabled*',
    'Menus will try WhatsApp buttons and lists first.',
    '',
    `👤 Account: ${accountId}`,
    '⚠️ Some WhatsApp versions silently drop native buttons. If a menu does not appear,',
    `send *${c.prefix || '.'}auto* to go back to the numbered text menu.`,
  ].join('\n'));
});

cmd({ pattern: 'text', desc: 'Owner: print the full command list for .menu', category: 'owner', fromMe: true }, async (_s, _m, _msg, c) => {
  if (!ownerOnly(c)) return;
  const accountId = c.accountId || 'default';
  try {
    menuMode.set(accountId, 'text');
  } catch (err) {
    return c.reply(`❌ Could not save menu mode: ${err.message}`);
  }
  return c.reply([
    '✅ *Classic text mode enabled*',
    `*${c.prefix || '.'}menu* will print the full command list.`,
    '',
    `👤 Account: ${accountId}`,
    `💡 Send *${c.prefix || '.'}auto* for the numbered menu.`,
  ].join('\n'));
});

cmd({ pattern: 'auto', alias: ['uinormal'], desc: 'Owner: use the numbered text menu (default)', category: 'owner', fromMe: true }, async (_s, _m, _msg, c) => {
  if (!ownerOnly(c)) return;
  const accountId = c.accountId || 'default';
  try {
    menuMode.set(accountId, 'auto');
  } catch (err) {
    return c.reply(`❌ Could not save menu mode: ${err.message}`);
  }
  return c.reply([
    '✅ *Numbered text menu enabled*',
    `Send *${c.prefix || '.'}menu* and reply with a number.`,
    '',
    `👤 Account: ${accountId}`,
  ].join('\n'));
});
