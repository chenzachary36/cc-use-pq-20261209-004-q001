import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { Archive } from '../review/archive.js';
import { Board } from '../review/board.js';
import { seed } from '../review/samples.js';
import { close, listen, serverOf } from '../interface/server.js';
import { assets, build } from '../tooling/assets.js';

async function launch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'review-test-http-'));
  const release = join(directory, 'build');
  const manifest = await build(release);
  const archive = new Archive(join(directory, 'review.json'));
  const board = new Board(archive, () => new Date('2026-12-09T10:00:00Z'));
  seed(board);
  const issues = [];
  const server = await serverOf(board, await assets(release), { error: issue => issues.push(issue) });
  const origin = await listen(server);
  t.after(async () => {
    await close(server);
    await rm(directory, { recursive: true, force: true });
    assert.deepEqual(issues, []);
  });
  const get = (path, headers) => fetch(origin + path, { headers });
  const post = (path, data) => fetch(origin + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  return { origin, get, post, manifest, release };
}

async function expect(reply, status) {
  assert.equal(reply.status, status);
  assert.equal(reply.headers.get('cache-control'), 'no-store');
  return reply.json();
}

test('服务器直出真实摘要、复核条件和无案结果，默认轻量入口', async t => {
  const { get } = await launch(t);
  const fresh = await get('/');
  assert.equal(fresh.status, 200);
  const html = await fresh.text();
  assert.match(html, /<tbody id="queue-items">/);
  assert.match(html, /data-case="R1">R1/);
  assert.match(html, /屋顶花园讲解/);
  assert.match(html, /assets\/split\/queue\.js/);
  const closed = await get('/?phase=closed&delivery=full&actor=lin').then(reply => reply.text());
  assert.match(closed, /当前条件下没有案卷/);
  assert.match(closed, /assets\/full\/queue\.js/);
  assert.match(closed, /value="lin" selected/);
  assert.doesNotMatch(closed, /data-case="R1"/);
  const data = await expect(await get('/api/cases?owner=lin'), 200);
  assert.deepEqual(data.items.map(item => item.id), ['R2']);
});

test('通过 HTTP 形成案卷证据、转录更正、重核和正式凭证的业务链', async t => {
  const { post, get } = await launch(t);
  const current = await expect(await get('/api/cases/R1'), 200);
  const first = await expect(await post('/api/cases/R1/annotate', {
    actor: 'ming', base: current.rev, choice: [{ id: 'intro', rev: 1 }], request: 'http-evidence-one',
  }), 200);
  assert.equal(first.record.rev, 2);
  const correction = await expect(await post('/api/programs/garden/captions', {
    request: 'http-better-caption', items: [{ id: 'intro', rev: 2, start: 0, end: 6200, text: '新版节目开场' }],
  }), 200);
  assert.deepEqual(correction.changed, [{ id: 'intro', rev: 2, previous: 1 }]);
  const input = { actor: 'ming', base: 2, outcome: 'clarify', note: '核对片段', request: 'http-first-decision' };
  const blocked = await expect(await post('/api/cases/R1/decide', input), 409);
  assert.equal(blocked.code, 'stale-evidence');
  assert.deepEqual(blocked.details, [{ id: 'intro', pinned: 1, current: 2 }]);
  const queue = await expect(await get('/api/cases?program=garden'), 200);
  assert.equal(queue.items[0].staleCount, 1);
  const saved = await expect(await post('/api/cases/R1/annotate', {
    actor: 'ming', base: 2, choice: [{ id: 'intro', rev: 2 }], request: 'http-evidence-two',
  }), 200);
  const final = await expect(await post('/api/cases/R1/decide', { ...input, base: saved.record.rev }), 200);
  assert.equal(final.record.rev, 4);
  const file = await get('/api/cases/R1/export?rev=4');
  assert.equal(file.headers.get('content-disposition'), 'attachment; filename="R1-v4.json"');
  const certificate = await expect(file, 200);
  assert.equal(certificate.decision.evidence[0].text, '新版节目开场');
  assert.deepEqual(certificate.decision, final.record.decisions[0]);
  const missing = await expect(await get('/api/cases/R1/export?rev=3'), 404);
  assert.equal(missing.code, 'decision');
});

test('公共转录入口明确版本、上下文、页码和查不到的证据', async t => {
  const { post, get } = await launch(t);
  const update = { id: 'intro', rev: 2, start: 1000, end: 6900, text: '另版合成转录' };
  await expect(await post('/api/programs/garden/captions', { request: 'http-correction', items: [update] }), 200);
  const first = await expect(await get('/api/programs/garden/captions?limit=1'), 200);
  assert.equal(first.next, 'intro');
  assert.deepEqual(first.items, [update]);
  const rest = await expect(await get('/api/programs/garden/captions?after=intro&limit=1'), 200);
  assert.deepEqual(rest.items.map(item => item.id), ['description']);
  const history = await expect(await get('/api/programs/garden/captions/intro'), 200);
  assert.deepEqual(history.map(item => item.rev), [2, 1]);
  const compare = await expect(await get('/api/programs/garden/captions/intro/compare?left=1&right=2'), 200);
  assert.equal(compare.textChanged, true);
  assert.equal(compare.positionChanged, true);
  assert.deepEqual(compare.impacts, []);
  const context = await expect(await get('/api/programs/garden/captions/intro/context?rev=2'), 200);
  assert.equal(context.following.id, 'description');
  assert.equal(context.overlapsLater, true);
  assert.equal((await expect(await get('/api/programs/garden/captions/intro/compare?left=1'), 400)).code, 'number');
  assert.equal((await expect(await get('/api/programs/garden/captions/intro/context?rev=6'), 404)).code, 'caption-version');
});

test('同一操作重复 200，临界竞争的第二个办理被拒并可重新读取', async t => {
  const { post, get } = await launch(t);
  const fields = { actor: 'ming', request: 'http-case-register', program: 'books',
    priority: 'routine', topic: 'context', note: '核对一期节目' };
  const original = await expect(await post('/api/cases', fields), 201);
  const repeated = await expect(await post('/api/cases', fields), 200);
  assert.equal(repeated.seq, original.seq);
  assert.equal(repeated.record.id, 'R3');
  assert.equal(repeated.replayed, true);
  const result = await Promise.all([
    post('/api/cases/R3/claim', { actor: 'lin', request: 'http-claim-lin', base: 1, note: '负责夜班' }),
    post('/api/cases/R3/decide', { actor: 'ming', request: 'http-close-ming', base: 1, note: '说明充足', outcome: 'clear' }),
  ]);
  assert.deepEqual(result.map(item => item.status).sort(), [200, 409]);
  const latest = await expect(await get('/api/cases/R3'), 200);
  assert.equal(latest.rev, 2);
  assert.equal(latest.events.filter(item => ['claim', 'decide'].includes(item.type)).length, 1);
  const loser = await result.find(item => item.status === 409).json();
  assert.deepEqual(loser.details, { expected: 1, actual: 2 });
});

test('静态资源只包含正式构建，实体标签支持相同资源复验', async t => {
  const { get, manifest, release } = await launch(t);
  const entry = manifest.releases.split.find(asset => asset.entry);
  const compare = manifest.releases.split.find(asset => asset.source === 'compare-view.js');
  assert.ok(entry.size < manifest.releases.full[0].size);
  assert.equal(manifest.releases.full.length, 1);
  const assetPath = '/assets/split/' + compare.file;
  const script = await get(assetPath);
  assert.equal(Number(script.headers.get('content-length')), compare.size);
  assert.equal(script.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal((await get('/assets/split/' + entry.file)).headers.get('cache-control'), 'no-cache');
  const unchanged = await get(assetPath, { 'If-None-Match': '"' + compare.sha + '"' });
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), '');
  assert.equal((await get('/assets/full/' + compare.file)).status, 404);
  await writeFile(join(release, 'split', compare.file), 'export {};');
  await assert.rejects(assets(release), /资源校验失败/);
});

test('异常协议有明确原因与 HTTP 状态', async t => {
  const { get, post, origin } = await launch(t);
  const method = await get('/api/cases/R1/decide');
  assert.equal(method.headers.get('allow'), 'POST');
  assert.equal((await expect(method, 405)).code, 'method');
  assert.equal((await expect(await get('/?actor=other'), 404)).code, 'reviewer');
  assert.equal((await expect(await get('/?phase=no'), 400)).code, 'phase');
  assert.equal((await expect(await get('/?delivery=auto'), 400)).code, 'delivery');
  assert.equal((await expect(await get('/api/cases?phase=open&phase=closed'), 400)).code, 'parameter');
  assert.equal((await expect(await post('/api/cases', []), 400)).code, 'json');
  assert.equal((await expect(await post('/api/cases', { value: 'a'.repeat(160001) }), 413)).code, 'size');
  const type = await fetch(origin + '/api/cases', { method: 'POST', body: '{}' });
  assert.equal((await expect(type, 415)).code, 'type');
});

test('旧凭证仍可下载，而且网页把夹具转录当文本处理', async t => {
  const { get, post } = await launch(t);
  const choice = [{ id: 'intro', rev: 1 }];
  await expect(await post('/api/cases/R1/annotate', { actor: 'ming', request: 'test-keep-evidence', base: 1, choice }), 200);
  await expect(await post('/api/cases/R1/decide', {
    actor: 'ming', request: 'test-keep-decision', base: 2, outcome: 'hold', note: '保存首份说明',
  }), 200);
  const prior = await expect(await get('/api/cases/R1/export?rev=3'), 200);
  await expect(await post('/api/programs/garden/captions', { request: 'test-evidence-correction',
    items: [{ id: 'intro', rev: 2, start: 0, end: 7200, text: '合成文本 <相邻节目> & 说明' }],
  }), 200);
  const versions = await expect(await get('/api/programs/garden/captions/intro'), 200);
  assert.equal(versions[0].text, '合成文本 <相邻节目> & 说明');
  const result = await expect(await get('/api/cases/R1/export?rev=3'), 200);
  assert.deepEqual(result, prior);
  assert.equal(result.decision.evidence[0].rev, 1);
});

test('重接后两段同名片段可分别签发凭证，且互不使对方的证据失效', async t => {
  const { post, get } = await launch(t);
  const resume = { id: 'description', segment: 'take-2', segmentLabel: '重接开场',
    rev: 1, start: 5600, end: 9800, text: '重接段落中的说明。' };
  await expect(await post('/api/programs/garden/captions', { request: 'http-take-two', items: [resume] }), 200);
  const timeline = await expect(await get('/api/programs/garden/captions?from=0'), 200);
  assert.deepEqual(timeline.segments.map(item => item.id), ['main', 'take-2']);
  const scoped = await expect(await get('/api/programs/garden/captions?from=0&segment=take-2'), 200);
  assert.deepEqual(scoped.items.map(item => [item.segment, item.id]), [['take-2', 'description']]);
  const saved = await expect(await post('/api/cases/R1/annotate', {
    actor: 'ming', request: 'http-two-segments', base: 1,
    choice: [{ id: 'description', rev: 1 }, { id: 'description', segment: 'take-2', rev: 1 }],
  }), 200);
  assert.deepEqual(saved.record.evidence.map(item => [item.segment ?? 'main', item.rev]),
    [['main', 1], ['take-2', 1]]);
  const closed = await expect(await post('/api/cases/R1/decide', {
    actor: 'ming', request: 'http-close-two', base: 2, outcome: 'hold', note: '两段同时暂停',
  }), 200);
  assert.equal(closed.record.decisions[0].evidence.length, 2);

  const context = await expect(await get('/api/programs/garden/captions/description/context?rev=1&segment=take-2'), 200);
  assert.equal(context.segment, 'take-2');
  assert.equal(context.preceding, null);
  const compare = await expect(await get('/api/programs/garden/captions/description/compare?left=1&right=1&segment=take-2'), 200);
  assert.equal(compare.segment, 'take-2');
  assert.deepEqual(compare.impacts, [{ id: 'R1', phase: 'closed', currentPin: 1, records: [3] }]);

  await expect(await post('/api/programs/garden/captions', { request: 'http-take-main-revise', items: [
    { id: 'description', rev: 2, start: 6800, end: 15400, text: '晚到的修订' },
  ] }), 200);
  const queued = await expect(await get('/api/cases/R1'), 200);
  assert.deepEqual(queued.stale, [{ id: 'description', pinned: 1, current: 2 }]);
  const prior = await expect(await get('/api/cases/R1/export?rev=3'), 200);
  assert.deepEqual(prior.decision.evidence.map(item => [item.segment ?? 'main', item.id, item.rev, item.text]),
    [['main', 'description', 1, '本段使用示范样品，相关来历仍待查证。'],
      ['take-2', 'description', 1, '重接段落中的说明。']]);
});
