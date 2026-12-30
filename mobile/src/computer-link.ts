/** Only classify the link. Desktop authorization and native URL validation are independent. */
export function computerLink(href: string): { url: string; port: string } | null {
  if (!/^https?:\/\//i.test(href)) return null;
  try {
    const url = new URL(href);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null;
    const explicit = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):[1-9]\d{3,4}(?:[/?#]|$)/i;
    const valid = explicit.test(href) && !url.username && !url.password && !href.includes('\\') &&
      Number(url.port) >= 1024 && url.href.length <= 8192;
    return { url: valid ? url.href : '', port: url.port };
  } catch { return null; }
}
