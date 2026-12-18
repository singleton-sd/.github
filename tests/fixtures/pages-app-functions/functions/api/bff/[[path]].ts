// Self-test stand-in for the ADR-033 /api/bff proxy (#66). The real proxy is
// react-app-template#20; this one only echoes the path, so the compiled
// worker and its _routes.json can be checked without a BFF.
export const onRequest = async ({ request }: { request: Request }): Promise<Response> =>
  new Response(JSON.stringify({ path: new URL(request.url).pathname }), {
    headers: { "content-type": "application/json" },
  });
