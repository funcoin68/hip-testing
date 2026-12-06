// Server shell for the home page (HIP-111): fetches the last 8 whale trades
// at request time so the SSR HTML contains real ticker rows alongside the
// hero and explainer copy. force-dynamic keeps the fetch request-time (never
// build-time cached) and makes `/` a dynamic route, which structurally
// eliminates any prerender client-side-rendering bailout for `/`.

import { fetchRecentWhaleTrades, type WhaleFeedItem } from '@/lib/whale-feed';
import HomeApp from './home-app';

export const dynamic = 'force-dynamic';

export default async function Page() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  let initialTrades: WhaleFeedItem[] = [];
  if (!supabaseUrl || !anonKey) {
    // Same warn-and-skip pattern as the client feed: a missing Vercel env
    // must be visible in the logs, not silently dead. The page still renders
    // hero + explainer with an empty tape.
    const missing = [
      !supabaseUrl && 'NEXT_PUBLIC_SUPABASE_URL',
      !anonKey && 'NEXT_PUBLIC_SUPABASE_ANON_KEY',
    ].filter(Boolean);
    console.warn(`server whale-trade seed disabled — missing: ${missing.join(', ')}`);
  } else {
    try {
      initialTrades = (await fetchRecentWhaleTrades(supabaseUrl, anonKey)).slice(0, 8);
    } catch (err) {
      // Fail soft: a whale-trades outage must never 500 the home page — the
      // client mount effect refetches and fills the tape after hydration.
      console.error('server whale trades fetch failed — rendering with empty tape', err);
    }
  }
  return <HomeApp initialTrades={initialTrades} />;
}
