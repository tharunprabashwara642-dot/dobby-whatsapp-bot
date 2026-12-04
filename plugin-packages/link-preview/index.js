'use strict';
/**
 * Link preview plugin (optional).
 * Requires the `network` permission and explicit owner approval.
 * Install with: .plugins install link-preview
 */
module.exports = function register(api) {
  api.cmd({
    pattern: 'preview',
    alias: ['linkpreview'],
    desc: 'Fetch a public link title and description',
    category: 'tools',
  }, async (_sock, _mek, _msg, c) => {
    const raw = String(c.q || '').trim();
    if (!/^https?:\/\//i.test(raw)) return c.reply(`Usage: ${c.prefix}preview https://example.com`);
    try {
      const { text, url } = await api.security.safeFetchText(raw, {
        timeoutMs: 12000,
        maxBytes: 512 * 1024,
      });
      const decode = value => String(value || '')
        .replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#0?39;/g, "'")
        .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/\s+/g, ' ').trim();
      const title = decode((text.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]) || 'Untitled';
      const description = decode((text.match(/<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]+content=["']([^"']*)/i) || [])[1]);
      return c.reply([
        '🔗 *Link preview*',
        `*${title.slice(0, 200)}*`,
        description ? description.slice(0, 500) : '',
        url,
      ].filter(Boolean).join('\n'));
    } catch (err) {
      return c.reply(`❌ ${api.security.userMessage(err, 'The link could not be fetched.')}`);
    }
  });
};
