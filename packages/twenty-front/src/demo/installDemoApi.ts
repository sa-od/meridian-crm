// Showcase build: answers Twenty's API from inside the page, so the real front end runs with no server.
// Turn it on with REACT_APP_DEMO=true. Every response here was recorded from a Twenty server and scrubbed of tokens.

import { loadEngine, runOperation } from './engine';
import { runWorkflowOperation } from './workflows';

const fixtureModules = import.meta.glob('./fixtures/*.json', {
  eager: true,
  import: 'default',
}) as Record<string, unknown>;

const fixtures: Record<string, any> = {};
for (const [path, value] of Object.entries(fixtureModules)) {
  fixtures[path.replace('./fixtures/', '').replace('.json', '')] = value;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

type GraphqlRequest = {
  operationName?: string;
  query?: string;
  variables?: Record<string, unknown>;
};

const answer = async (request: GraphqlRequest, path: string) => {
  const name = request.operationName ?? '';
  console.debug('[demo-op]', name);
  if (name) {
    try {
      const workflowResult = await runWorkflowOperation(name, request.variables ?? {});
      if (workflowResult) return workflowResult;
    } catch (error) {
      console.warn('[demo] workflow store failed on', name, error);
    }
  }
  if (path === '/graphql' && request.query) {
    try {
      const result = await runOperation(request.query, request.variables ?? {});
      if (result) return result;
    } catch (error) {
      console.warn('[demo] engine failed on', name, error);
    }
  }
  const recorded = name ? fixtures[name] : undefined;
  if (recorded) {
    if (!recorded.__variants) return recorded;
    const variants = recorded.__variants as Record<string, unknown>;
    const wanted = JSON.stringify(
      Object.fromEntries(
        Object.entries(request.variables ?? {})
          .filter(([, v]) => v !== undefined && v !== null)
          .sort(([a], [b]) => a.localeCompare(b)),
      ),
    );
    if (variants[wanted]) return variants[wanted];
    console.warn('[demo] no recorded variant for', name, wanted.slice(0, 120));
    return Object.values(variants)[0];
  }
  // Not recorded yet: say so in the console and return an empty answer rather than an error.
  console.warn('[demo] no recorded answer for', name || request.query?.slice(0, 80));
  return { data: {} };
};

const eventStream = () => {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(': connected\n\n'));
      timer = setInterval(() => controller.enqueue(encoder.encode(': keep-alive\n\n')), 15_000);
    },
    cancel() {
      if (timer) clearInterval(timer);
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

export const installDemoApi = () => {
  // The session lives in an httpOnly cookie on a real server. Here we just say a session exists.
  localStorage.setItem('isCookieAuthActiveState', 'true');
  loadEngine(fixtures['ObjectMetadataItems']);

  const realFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined;
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : (request as Request).url;
    const url = new URL(href, window.location.href);

    if (url.pathname === '/client-config') return json(fixtures['client-config']);
    if (url.pathname !== '/graphql' && url.pathname !== '/metadata') return realFetch(input, init);

    const headers = new Headers(init?.headers ?? request?.headers);
    if ((headers.get('accept') ?? '').includes('text/event-stream')) return eventStream();

    const raw = init?.body ?? (request ? await request.clone().text() : '');
    let parsed: GraphqlRequest | GraphqlRequest[];
    try {
      parsed = JSON.parse(typeof raw === 'string' ? raw : '{}');
    } catch {
      return json({ errors: [{ message: 'Unreadable request' }] }, 400);
    }
    const path = url.pathname;
    return json(Array.isArray(parsed) ? await Promise.all(parsed.map((r) => answer(r, path))) : await answer(parsed, path));
  };
};
