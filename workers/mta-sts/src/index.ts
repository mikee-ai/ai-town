const POLICY = [
  'version: STSv1',
  'mode: testing',
  'mx: route1.mx.cloudflare.net',
  'mx: route2.mx.cloudflare.net',
  'mx: route3.mx.cloudflare.net',
  'max_age: 86400',
  '',
].join('\n');

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/.well-known/mta-sts.txt') {
      return new Response(POLICY, {
        status: 200,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
        },
      });
    }
    return new Response('Not Found', { status: 404 });
  },
};
