export const DEEP_LINK_SCHEME = 'penpaanywhere';
const CANONICAL_PENPA_BASE = 'https://swaroopg92.github.io/penpa-edit/';
const PUZZLINK_PATTERN = /\/puzz\.link\/p\?|pzprxs\.vercel\.app\/p\?|\/pzv\.jp\/p(\.html)?\?/i;
const PENPA_MODE_PATTERN = /(?:^|[?&#])m=(?:edit|solve)(?:&|$)/i;

function normalizeHttpOrParam(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (PUZZLINK_PATTERN.test(trimmed)) {
    const match = trimmed.match(/https?:\/\/\S+/i);
    return match ? match[0] : trimmed;
  }

  // Extract Penpa+ query/hash portion containing m=edit|solve
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx >= 0) {
    const hashPart = trimmed.slice(hashIdx + 1);
    if (PENPA_MODE_PATTERN.test(hashPart)) {
      return `${CANONICAL_PENPA_BASE}#${hashPart}`;
    }
  }
  const queryIdx = trimmed.indexOf('?');
  if (queryIdx >= 0) {
    const queryPart = trimmed.slice(queryIdx + 1).split('#')[0];
    if (PENPA_MODE_PATTERN.test(queryPart)) {
      return `${CANONICAL_PENPA_BASE}#${queryPart}`;
    }
  }
  if (PENPA_MODE_PATTERN.test(trimmed)) {
    return `${CANONICAL_PENPA_BASE}#${trimmed.replace(/^[?#]+/, '')}`;
  }

  return null;
}

/**
 * Parses an incoming `penpaanywhere://` deep link or Android share text into a canonical
 * URL string compatible with Penpa+'s built-in `import_url()` loader.
 */
export function extractImportableUrlFromDeepLink(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const schemePrefix = `${DEEP_LINK_SCHEME}://`;
  if (trimmed.toLowerCase().startsWith(schemePrefix)) {
    const rest = trimmed.slice(schemePrefix.length);
    if (!rest) return null;

    // 1. Direct nested URL: penpaanywhere://https://...
    if (/^https?:\/\//i.test(rest)) {
      return normalizeHttpOrParam(rest);
    }

    // 2. Wrapper query: penpaanywhere://open?url=<encoded> or penpaanywhere://?url=<encoded>
    const qIdx = rest.indexOf('?');
    if (qIdx >= 0) {
      const qs = rest.slice(qIdx + 1).split('#')[0];
      try {
        const params = new URLSearchParams(qs);
        const nestedUrl = params.get('url') ?? params.get('u');
        if (nestedUrl) {
          return normalizeHttpOrParam(nestedUrl);
        }
      } catch {
        // fall through to direct param parsing
      }
    }

    // 3. Direct Penpa+ params: penpaanywhere://?m=solve&p=... or penpaanywhere://penpa#m=solve&p=...
    return normalizeHttpOrParam(rest);
  }

  // 4. Plain text or direct URL (e.g. from Android Share menu EXTRA_TEXT)
  const embeddedUrl = trimmed.match(/https?:\/\/\S+/i);
  if (embeddedUrl) {
    const fromEmbedded = normalizeHttpOrParam(embeddedUrl[0]);
    if (fromEmbedded) return fromEmbedded;
  }

  return normalizeHttpOrParam(trimmed);
}
