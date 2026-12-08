import type { MetadataRoute } from 'next';

// HIP-111: served at /robots.txt — fully open crawl, no Disallow rules.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: '*', allow: '/' }],
    sitemap: 'https://www.oddsbuddy.us/sitemap.xml',
  };
}
