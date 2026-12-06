import type { MetadataRoute } from 'next';

// HIP-111: served at /sitemap.xml — the four public pages only. League deep
// links (?league=...) are SPA view state, not pages, so they are excluded.
export default function sitemap(): MetadataRoute.Sitemap {
  return [
    { url: 'https://www.oddsbuddy.us/' },
    { url: 'https://www.oddsbuddy.us/methodology' },
    { url: 'https://www.oddsbuddy.us/terms' },
    { url: 'https://www.oddsbuddy.us/privacy' },
  ];
}
