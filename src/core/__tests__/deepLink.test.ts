import { describe, expect, it } from 'vitest';
import { extractImportableUrlFromDeepLink } from '../deepLink';

describe('extractImportableUrlFromDeepLink', () => {
  it('parses penpaanywhere://open?url=<encoded> Penpa+ links', () => {
    const raw =
      'penpaanywhere://open?url=' +
      encodeURIComponent('https://swaroopg92.github.io/penpa-edit/?m=solve&p=abc123');
    expect(extractImportableUrlFromDeepLink(raw)).toBe(
      'https://swaroopg92.github.io/penpa-edit/#m=solve&p=abc123',
    );
  });

  it('parses simplest penpaanywhere://?m=solve&p=... and penpaanywhere://https://...', () => {
    expect(extractImportableUrlFromDeepLink('penpaanywhere://?m=solve&p=xyz')).toBe(
      'https://swaroopg92.github.io/penpa-edit/#m=solve&p=xyz',
    );
    expect(
      extractImportableUrlFromDeepLink('penpaanywhere://https://example.com/custom/#m=edit&p=999'),
    ).toBe('https://swaroopg92.github.io/penpa-edit/#m=edit&p=999');
  });

  it('preserves puzz.link and pzprxs URLs verbatim (both scheme-wrapped and Android share text)', () => {
    const puzz = 'https://puzz.link/p?nurikabe/6/6/g3g2';
    expect(
      extractImportableUrlFromDeepLink(`penpaanywhere://open?url=${encodeURIComponent(puzz)}`),
    ).toBe(puzz);
    expect(extractImportableUrlFromDeepLink(`Try this puzzle! ${puzz}`)).toBe(puzz);
  });

  it('returns null for empty or unrelated strings', () => {
    expect(extractImportableUrlFromDeepLink('')).toBeNull();
    expect(extractImportableUrlFromDeepLink('penpaanywhere://')).toBeNull();
    expect(extractImportableUrlFromDeepLink('https://google.com')).toBeNull();
  });
});
