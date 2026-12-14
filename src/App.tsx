import GeoApp from './geo/GeoApp.tsx';

/**
 * AI Town · Carolinas.
 *
 * Upstream ai-town renders a hand-drawn pixel town in PixiJS. This fork keeps
 * ai-town's Convex backend (agents, conversations, simulation) but puts the
 * town on real OpenStreetMap geography: 15 real towns, real named
 * places around each one, real pedestrian routes between them, and residents
 * who live out a full walking day. The pixel world is still in the repo under
 * src/components for reference; this app is the map.
 */
export default function Home() {
  return <GeoApp />;
}
