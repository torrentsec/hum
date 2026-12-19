// Placeholder Worker so `wrangler types` and `wrangler deploy --dry-run` work.
// The Durable Object, alarm and routes arrive in Phase 2 (docs/SPEC.md §4).
export default {
  fetch(): Response {
    return new Response('Not found', { status: 404 });
  },
} satisfies ExportedHandler;
