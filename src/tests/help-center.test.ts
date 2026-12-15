import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { handlers, htmlToText } from '../tools/help-center.js';

const originalFetch = globalThis.fetch;
let calls: string[] = [];
function serve(route: (url: URL) => { status?: number; body?: unknown }) {
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    calls.push(url.toString());
    const { status = 200, body = {} } = route(url);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}
const json = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text);
afterEach(() => { globalThis.fetch = originalFetch; });

test('search_help_center asks the live help center and returns ids, titles, addresses and snippets', async () => {
  serve(() => ({ body: { count: 1, page_count: 1, results: [{ id: 38743189635604, title: 'Add a Labor Matrix', html_url: 'https://support.shopmonkey.io/hc/en-us/articles/38743189635604', section_id: 1, updated_at: '2026-10-01T00:00:00Z', snippet: 'Set a <em>labor</em> matrix' }] } }));
  const result = await handlers.search_help_center({ query: 'labor matrix', perPage: 5 });
  const url = new URL(calls[0]);
  assert.equal(url.origin, 'https://support.shopmonkey.io');
  assert.equal(url.pathname, '/api/v2/help_center/articles/search.json');
  assert.equal(url.searchParams.get('query'), 'labor matrix');
  assert.equal(url.searchParams.get('locale'), 'en-us');
  assert.equal(url.searchParams.get('per_page'), '5');
  const body = json(result);
  assert.equal(body.total, 1);
  assert.deepEqual(body.results[0], { id: '38743189635604', title: 'Add a Labor Matrix', url: 'https://support.shopmonkey.io/hc/en-us/articles/38743189635604', updated: '2026-10-01T00:00:00Z', snippet: 'Set a labor matrix' });
});

test('search_help_center refuses a bad query or page before calling out', async () => {
  serve(() => ({}));
  assert.equal((await handlers.search_help_center({ query: 'x' })).isError, true);
  assert.equal((await handlers.search_help_center({ query: 'labor', perPage: 100 })).isError, true);
  assert.equal(calls.length, 0);
});

test('get_help_article returns the article as text with its section', async () => {
  serve((url) => url.pathname.includes('/sections/')
    ? { body: { section: { id: 7, name: 'Inventory', category_id: 1, html_url: 'h' } } }
    : { body: { article: { id: 42, title: 'Track Core Returns', html_url: 'https://support.shopmonkey.io/hc/en-us/articles/42', section_id: 7, updated_at: 'u', body: '<h2>Steps</h2><ol><li><p>Open the order</p></li><li>Click <b>Return</b> &amp; save</li></ol>' } } });
  const body = json(await handlers.get_help_article({ id: '42' }));
  assert.equal(new URL(calls[0]).pathname, '/api/v2/help_center/en-us/articles/42.json');
  assert.equal(body.title, 'Track Core Returns');
  assert.equal(body.section, 'Inventory');
  assert.equal(body.text, '## Steps\n- Open the order\n- Click Return & save');
  assert.equal(body.truncated, false);
});

test('get_help_article refuses an id that is not a number without calling out', async () => {
  serve(() => ({}));
  const result = await handlers.get_help_article({ id: '../../users' });
  assert.equal(result.isError, true);
  assert.equal(calls.length, 0);
});

test('a help center error is reported, not hidden', async () => {
  serve(() => ({ status: 503 }));
  await assert.rejects(() => handlers.get_help_article({ id: '1' }), /HTTP 503/);
  serve(() => ({ status: 404 }));
  await assert.rejects(() => handlers.get_help_article({ id: '1' }), /not found/);
});

test('list_help_center gives the table of contents, then the articles of one section', async () => {
  serve((url) => url.pathname.endsWith('/categories.json')
    ? { body: { categories: [{ id: 1, name: 'Features', html_url: 'c' }] } }
    : url.pathname.endsWith('/sections.json')
      ? { body: { sections: [{ id: 7, name: 'Inventory', category_id: 1, html_url: 's' }, { id: 8, name: 'Other', category_id: 2, html_url: 's' }] } }
      : { body: { count: 1, page_count: 1, articles: [{ id: 42, title: 'Track Core Returns', html_url: 'a', section_id: 7, updated_at: 'u' }] } });
  const toc = json(await handlers.list_help_center({}));
  assert.deepEqual(toc.categories, [{ id: '1', name: 'Features', url: 'c', sections: [{ id: '7', name: 'Inventory' }] }]);
  const section = json(await handlers.list_help_center({ sectionId: '7' }));
  assert.equal(new URL(calls.at(-1)!).pathname, '/api/v2/help_center/en-us/sections/7/articles.json');
  assert.deepEqual(section.articles, [{ id: '42', title: 'Track Core Returns', url: 'a', updated: 'u' }]);
});

test('a video-only article keeps the video address instead of coming back empty', () => {
  assert.equal(htmlToText('<figure class="wysiwyg-media"><div data-oembed-url="https://player.vimeo.com/video/415218222"><iframe style="width: 100%;" src="//player.vimeo.com/video/415218222" frameborder="0"></iframe></div></figure><p> </p>'),
    '[video: https://player.vimeo.com/video/415218222]');
});

test('htmlToText keeps headings, lists, links and table cells readable and drops scripts', () => {
  assert.equal(htmlToText('<script>alert(1)</script><p>Hi&nbsp;there &#8212; <a href="https://x.io/a">guide</a></p><table><tr><td>A</td><td>B</td></tr></table>'),
    'Hi there — guide (https://x.io/a)\nA | B |');
  assert.equal(htmlToText('<h3>Title</h3><ul><li>One</li><li>Two</li></ul>'), '### Title\n- One\n- Two');
  assert.equal(htmlToText('<p>&#99999999; &#x41; &#x110000; &#12ab;</p>'), '&#99999999; A &#x110000; &#12ab;');
});

test('language es and fr read the translated help center; an untranslated article says so', async () => {
  serve(() => ({ body: { count: 0, page_count: 0, results: [] } }));
  await handlers.search_help_center({ query: 'matriz', language: 'es' });
  assert.equal(new URL(calls[0]).searchParams.get('locale'), 'es');

  serve(() => ({ status: 404 }));
  const missing = await handlers.get_help_article({ id: '42', language: 'fr' });
  assert.equal(new URL(calls[0]).pathname, '/api/v2/help_center/fr/articles/42.json');
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /not found in fr: it has no translation, or there is no such article; try language en/);

  serve(() => ({ body: { categories: [], sections: [] } }));
  await handlers.list_help_center({ language: 'es' });
  assert.ok(calls.every((c) => new URL(c).pathname.startsWith('/api/v2/help_center/es/')));
});

test('an unknown language is refused before calling out', async () => {
  serve(() => ({}));
  for (const call of [
    handlers.search_help_center({ query: 'labor', language: 'de' }),
    handlers.get_help_article({ id: '1', language: 'ru' }),
    handlers.list_help_center({ language: 'xx' }),
    handlers.list_help_center({ language: 'constructor' }),
  ]) assert.equal((await call).isError, true);
  assert.equal(calls.length, 0);
});
