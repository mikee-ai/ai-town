/**
 * AI Town · Carolinas — in-world internet, unit 1.
 *
 * `?mode=web`             → the town's publications (one, for now)
 * `?mode=web&site=<slug>` → that publication's posts, with byline and dateline
 *
 * Read-only. Nothing here generates content; the store is seeded by
 * `convex/web/web.ts seedPorch`.
 */
import { useMemo } from 'react';
import { useQuery } from 'convex/react';
import { makeFunctionReference } from 'convex/server';
import { excerpt, formatDateline } from '../../convex/web/webLogic';
import './web.css';

type SiteSummary = {
  slug: string;
  kind: string;
  title: string;
  tagline: string;
  hubSlug: string;
  hubName: string;
  ownerName: string | null;
  postCount: number;
  latestSimMinute: number | null;
};

type PostRow = {
  _id: string;
  title?: string;
  body: string;
  authorName: string;
  authorHandle: string;
  authorChannelNumber: number;
  placeName?: string;
  hubName: string;
  simMinute: number;
  sourceKind?: string;
  sourceId?: string;
  commentCount: number;
  score: number;
};

const sitesRef = makeFunctionReference<'query', Record<string, never>, SiteSummary[]>(
  'web/web:listSites',
);
const postsRef = makeFunctionReference<'query', { slug: string; limit?: number }, PostRow[]>(
  'web/web:sitePosts',
);

type FeedStatus = {
  hubSlug: string;
  source: string;
  total: number;
  activeCount: number;
  networkActive: number;
  latest: { title: string; externalId: string; publishedAt: number; severity: string } | null;
};

const feedRef = makeFunctionReference<'query', { hubSlug?: string }, FeedStatus>(
  'web/web:feedStatus',
);

function readSlug(): string | null {
  if (typeof window === 'undefined') return null;
  const raw = new URLSearchParams(window.location.search).get('site');
  return raw && raw.trim() ? raw.trim() : null;
}

function Loading({ label }: { label: string }) {
  return (
    <div className="web-shell">
      <div className="web-loading">{label}</div>
    </div>
  );
}

function Post({ post, index }: { post: PostRow; index: number }) {
  const paragraphs = post.body.split('\n\n').filter(Boolean);
  return (
    <article className="web-post" data-testid="web-post">
      <details open={index === 0}>
        <summary>
          <span className="web-post-title">{post.title ?? 'Untitled'}</span>
          <span className="web-post-meta mono">
            {formatDateline({
              hubName: post.hubName,
              placeName: post.placeName,
              simMinute: post.simMinute,
            })}
          </span>
        </summary>
        <p className="web-byline" data-testid="web-byline">
          by <strong>{post.authorName}</strong>{' '}
          <span className="mono">@{post.authorHandle}</span>
          <span className="web-pin mono"> · ch {post.authorChannelNumber ?? '—'}</span>
        </p>
        {paragraphs.map((text, i) => (
          <p key={i}>{text}</p>
        ))}
        {post.sourceKind === 'localFeed' ? (
          <p className="web-provenance mono" data-testid="web-grounding">
            Grounded in the local weather feed · source {post.sourceId}
          </p>
        ) : null}
      </details>
    </article>
  );
}

export default function WebApp() {
  const slug = useMemo(readSlug, []);
  const sites = useQuery(sitesRef, {});
  const posts = useQuery(postsRef, slug ? { slug, limit: 20 } : 'skip');
  // Hub defaults to the pinned one server-side; the page never hardcodes an identity.
  const feed = useQuery(feedRef, slug ? {} : 'skip');

  const site = slug ? sites?.find((s) => s.slug === slug) ?? null : null;

  if (!slug) {
    if (!sites) return <Loading label="Loading the town's internet…" />;
    return (
      <div className="web-shell">
        <header className="web-head">
          <h1>The town's internet</h1>
          <span className="web-sim mono">SIMULATED</span>
        </header>
        <p className="web-sub">
          Publications written by residents of the Carolinas simulation. Nothing here is a real
          website and nothing here is posted anywhere else.
        </p>
        {sites.length === 0 ? (
          <div className="web-empty" data-testid="web-empty">
            No publications yet. Seed one with{' '}
            <span className="mono">npx convex run web/web:seedPorch</span>.
          </div>
        ) : (
          <div className="web-grid">
            {sites.map((s) => (
              <a
                key={s.slug}
                className="web-card"
                href={`?mode=web&site=${encodeURIComponent(s.slug)}`}
                data-testid="web-site-card"
              >
                <div className="web-card-kind mono">{s.kind}</div>
                <div className="web-card-title">{s.title}</div>
                <div className="web-card-tag">{s.tagline}</div>
                <div className="web-card-foot mono">
                  {s.hubName} · {s.postCount} posts
                  {s.ownerName ? ` · ${s.ownerName}` : ''}
                </div>
              </a>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (!sites || !posts) return <Loading label="Loading the publication…" />;

  if (!site) {
    return (
      <div className="web-shell">
        <header className="web-head">
          <h1>Not found</h1>
          <span className="web-sim mono">SIMULATED</span>
        </header>
        <div className="web-empty" data-testid="web-empty">
          No publication at <span className="mono">{slug}</span>.{' '}
          <a href="?mode=web">Back to the index</a>
        </div>
      </div>
    );
  }

  return (
    <div className="web-shell">
      <header className="web-head">
        <h1 data-testid="web-site-title">{site.title}</h1>
        <span className="web-sim mono">SIMULATED</span>
      </header>
      <p className="web-sub">
        <a href="?mode=web">← all publications</a> · {site.hubName}
        {site.ownerName ? ` · written by ${site.ownerName}` : ''}
      </p>
      {feed ? (
        <p className="web-desk mono" data-testid="web-desk">
          Weather desk · {feed.source.toUpperCase()} ·{' '}
          {feed.latest
            ? `${excerpt(feed.latest.title, 72)} · ${feed.activeCount} active here · source ${feed.latest.externalId}`
            : `no active advisory for ${site.hubName}`}{' '}
          · {feed.networkActive} active across the Carolinas
        </p>
      ) : null}
      {posts.length === 0 ? (
        <div className="web-empty" data-testid="web-empty">
          Nothing published here yet.
        </div>
      ) : (
        <div className="web-posts">
          {posts.map((post, i) => (
            <Post key={post._id} post={post} index={i} />
          ))}
        </div>
      )}
    </div>
  );
}
