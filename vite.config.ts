import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

// Injects a conditional modulepreload for the lazy 3D engine chunk: TV mode is the
// default view, so its download should start in parallel with the entry chunk instead
// of waiting for React to mount (saves the serialized fetch on every visit). Skipped
// for the modes that never mount the stage (admin, forum, web, guide).
function preloadStageChunk() {
  return {
    name: 'preload-stage-chunk',
    apply: 'build' as const,
    transformIndexHtml: {
      order: 'post' as const,
      handler(html: string, ctx: { bundle?: Record<string, unknown> }) {
        // Vite 4 passes the rollup output bundle in ctx during build.
        const bundle = ctx.bundle ?? {};
        const stage = Object.keys(bundle).find(
          (n) => n.includes('StageNextRenderer') && n.endsWith('.js'),
        );
        if (!stage) {
          console.warn('[preload-stage-chunk] StageNextRenderer chunk not found in bundle');
          return html;
        }
        const href = `/${stage.replace(/^\.\//, '')}`;
        const guard = `    <script>
      (function () {
        var p = new URLSearchParams(location.search).get('mode');
        if (location.pathname.indexOf('/admin') === 0 || p === 'admin' || p === 'forum' || p === 'web' || p === 'guide') return;
        var l = document.createElement('link');
        l.rel = 'modulepreload';
        l.href = '${href}';
        l.crossOrigin = '';
        document.head.appendChild(l);
      })();
    </script>`;
        return html.replace('</head>', `${guard}\n  </head>`);
      },
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
  // Served at the root of aitown.tv (the tunnel maps /api to Convex).
  base: '/',
  plugins: [react(), preloadStageChunk()],
  build: {
    target: 'es2020',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react/') || id.includes('node_modules/react-dom/')) {
            return 'vendor-react';
          }
          if (id.includes('node_modules/convex/')) {
            return 'vendor-convex';
          }
        },
      },
    },
  },
  server: {
    allowedHosts: ['ai-town-your-app-name.fly.dev', 'localhost', '127.0.0.1'],
    // The ads panel and the in-world surfaces call `/api/ads/*`. In production the
    // tunnel maps `/api` to Convex HTTP actions; in dev, forward it to the same
    // deployment's site URL so the panel works without a tunnel.
    proxy: {
      '/api': {
        target: env.VITE_CONVEX_SITE_URL || 'http://127.0.0.1:3211',
        changeOrigin: true,
      },
    },
  },
  };
});
