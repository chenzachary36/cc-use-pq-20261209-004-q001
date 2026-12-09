import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { Archive } from '../review/archive.js';
import { Board } from '../review/board.js';
import { seed } from '../review/samples.js';
import { close, listen, serverOf } from '../interface/server.js';
import { assets } from './assets.js';
import { browserContext, ready, sample, settings } from './measure.js';

const clock = () => new Date('2026-12-09T00:00:00Z');

async function submit(page, name, path) {
  const response = page.waitForResponse(item =>
    item.request().method() === 'POST' && new URL(item.url()).pathname === path);
  await page.getByRole('button', { name, exact: true }).click();
  const reply = await response;
  assert.equal(reply.status(), 200, await reply.text());
  await ready(page, 'case');
}

async function run(browser, files, archivePath, mode) {
  const archive = new Archive(archivePath);
  const board = new Board(archive, clock);
  seed(board);
  const server = await serverOf(board, files);
  const origin = await listen(server);
  let probe;
  try {
    probe = await browserContext(browser);
    const { page } = probe;
    const errors = [];
    page.on('pageerror', exception => errors.push(exception.message));
    await page.goto(origin + '/?delivery=' + mode);
    await ready(page, 'queue');
    const initial = await sample(probe, 'queue');
    const rows = await page.locator('#queue-items').innerText();
    assert.equal(initial.visibleRows, 2);
    await page.getByRole('button', { name: 'R1', exact: true }).click();
    await ready(page, 'case');
    const caseView = await sample(probe, 'case');

    // 直播中断后重接：后一段从零附近重新计时，并且与前一段使用同名片段。
    board.ingest('garden', { request: 'browser-reconnect', items: [
      { id: 'intro', segment: 'take-2', segmentLabel: '重接开场', rev: 1, start: 200, end: 5400,
        text: '重接后的开场从本地零点重新计时。' },
      { id: 'description', segment: 'take-2', segmentLabel: '重接开场', rev: 1, start: 5600, end: 9800,
        text: '重接段落中的说明。' },
    ] });
    await page.getByRole('button', { name: '刷新案卷', exact: true }).click();
    await ready(page, 'case');
    const segments = await page.locator('select[aria-label="定位分段"] option').allTextContents();
    assert.ok(segments.includes('take-2 · 重接开场'), segments.join('|'));

    // 两段相邻的本地秒数（5.6 秒与 6.8 秒）各自独立选择，并同时保存。
    await page.getByRole('combobox', { name: '定位分段', exact: true }).selectOption('take-2');
    await page.getByRole('checkbox', { name: '选择 take-2/description', exact: true }).check();
    await page.getByRole('combobox', { name: '定位分段', exact: true }).selectOption('main');
    await page.getByRole('checkbox', { name: '选择 description', exact: true }).check();
    await submit(page, '保存证据', '/api/cases/R1/annotate');
    const chosen = await page.locator('.chosen').innerText();
    assert.match(chosen, /take-2\/description/);
    assert.match(chosen, /移除 description /);
    const pinned = await page.locator('.paper').filter({ hasText: '当前证据' }).innerText();
    assert.match(pinned, /分段 take-2 · description · v1/);
    assert.match(pinned, /description · v1 · 6.800/);

    // 第一张正式凭证签发在两段相邻时刻。
    await page.getByRole('combobox', { name: '处置结论', exact: true }).selectOption('hold');
    await page.getByRole('textbox', { name: '处置说明', exact: true }).fill('两段同时暂停待查');
    const firstDecision = page.waitForResponse(item =>
      item.request().method() === 'POST' && item.url().includes('/api/cases/R1/decide'));
    await page.getByRole('button', { name: '确认处置', exact: true }).click();
    assert.equal((await firstDecision).status(), 200);
    await ready(page, 'archive');
    const certificateOne = await page.locator('#work').innerText();
    assert.match(certificateOne, /下载凭证 v3/);

    // 结案后重新复核，便于接收晚到修订。
    await page.getByRole('button', { name: '返回案卷', exact: true }).click();
    await ready(page, 'case');
    await page.getByRole('textbox', { name: '复核说明', exact: true }).fill('晚到修订到达');
    await submit(page, '重新复核', '/api/cases/R1/reopen');

    // 重接后的开场已看过；前一段此时收到晚到修订，时间范围也发生移动。
    board.ingest('garden', { request: 'browser-late-revision', items: [{
      id: 'description', rev: 2, start: 6800, end: 15400, text: '晚到的修订：说明有了新说法。',
    }] });
    await page.getByRole('button', { name: '刷新案卷', exact: true }).click();
    await ready(page, 'case');
    const alert = await page.locator('aside .paper', { hasText: '待重核证据' }).innerText();
    assert.match(alert, /待重核证据/);
    assert.match(alert, /description · 已确认 v1 · 当前 v2/);
    assert.doesNotMatch(alert, /take-2/);
    const kept = await page.locator('.chosen').innerText();
    assert.match(kept, /take-2\/description/);
    assert.equal(
      await page.locator('input[type=checkbox][aria-label="选择 take-2/description"]').isChecked(),
      true, '只是两段相同时刻，后一段选中证据不应失效');

    // 打开先前定位必须留在前一段，而不是跳到重接段的同名片段。
    await page.getByRole('button', { name: '上下文 description', exact: true }).click();
    await page.getByText('锚点使用所选版本，相邻片段来自同一分段的当前时间线').waitFor();
    const contextText = await page.locator('li.caption-row', { hasText: 'description' }).first().innerText();
    assert.match(contextText, /锚点使用所选版本/);
    assert.doesNotMatch(contextText, /take-2/);
    assert.match(contextText, /intro · v1 · 0\.000 秒–6\.600 秒/);

    // 前一段的修订确实影响取证范围，另行提示待重核且不波及后一段。
    await page.getByRole('button', { name: '版本 description', exact: true }).click();
    await page.getByRole('button', { name: '对照版本', exact: true }).click();
    await page.getByText('时段发生变化 · 转录正文发生变化').waitFor();
    const inspected = await sample(probe, 'case');
    const compareText = await page.locator('li.caption-row', { hasText: 'description' }).first().innerText();
    assert.match(compareText, /曾使用此片段的案卷/);
    assert.match(compareText, /R1 · 当前证据 v1 · 已用于正式处置 v3/);

    // 仅重新确认前一段的 v2，后一段证据仍在选。
    await page.getByRole('checkbox', { name: '选择 description', exact: true }).check();
    await submit(page, '保存证据', '/api/cases/R1/annotate');
    assert.equal(
      await page.locator('input[type=checkbox][aria-label="选择 take-2/description"]').isChecked(),
      true, '另一段的选中证据不应被前一段改版清除');
    await page.getByRole('combobox', { name: '处置结论', exact: true }).selectOption('clarify');
    await page.getByRole('textbox', { name: '处置说明', exact: true }).fill('两段均已核对');
    const secondDecision = page.waitForResponse(item =>
      item.request().method() === 'POST' && item.url().includes('/api/cases/R1/decide'));
    await page.getByRole('button', { name: '确认处置', exact: true }).click();
    assert.equal((await secondDecision).status(), 200);
    await ready(page, 'archive');
    const historical = await sample(probe, 'archive');
    const contents = await page.locator('#work').innerText();
    assert.equal(await page.locator('#work a[download]').count(), 2, contents);

    const reopened = new Board(new Archive(archivePath), clock);
    const certificate = reopened.export('R1', 6);
    assert.deepEqual(certificate.decision.evidence.map(item => [item.segment ?? 'main', item.id, item.rev]),
      [['take-2', 'description', 1], ['main', 'description', 2]]);

    // 旧凭证重读：仍指到原播出片段及当时的正文，不受后来修订影响。
    const prior = reopened.export('R1', 3);
    assert.deepEqual(prior.decision.evidence.map(item => [item.segment ?? 'main', item.id, item.rev]),
      [['take-2', 'description', 1], ['main', 'description', 1]]);
    const priorFile = await page.evaluate(async () => {
      const response = await fetch('/api/cases/R1/export?rev=3');
      return { status: response.status, body: await response.json() };
    });
    assert.equal(priorFile.status, 200);
    assert.equal(priorFile.body.decision.evidence[1].text, '本段使用示范样品，相关来历仍待查证。');
    assert.equal(priorFile.body.decision.evidence[0].text, '重接段落中的说明。');

    const transcript = await page.evaluate(async () => {
      const response = await fetch('/api/programs/garden/captions?from=0&limit=12');
      return response.json();
    });
    const segmentIds = transcript.segments.map(item => item.id);
    assert.deepEqual(errors, []);
    return {
      initial, caseView, inspected, historical,
      contract: { rows, segments, segmentIds, chosen, kept, alert, contents, certificate, prior, priorFile },
    };
  } finally {
    if (probe) await probe.context.close();
    await close(server);
  }
}

function loaded(stage, name) {
  return stage.scripts.some(entry => entry.path.includes('/' + name + '-'));
}

function check(full, split) {
  assert.deepEqual(full.contract, split.contract);
  assert.equal(full.initial.scripts.length, 1);
  assert.equal(split.initial.scripts.length, 1);
  assert.ok(split.initial.transfer < full.initial.transfer * 0.55);
  assert.ok(!split.initial.requests.some(request => request.path.startsWith('/api/')));
  assert.ok(loaded(split.caseView, 'case-view'));
  assert.ok(!loaded(split.caseView, 'history-view') && !loaded(split.caseView, 'compare-view'));
  assert.ok(loaded(split.inspected, 'compare-view'));
  assert.ok(loaded(split.historical, 'history-view'));
  for (const mode of [full, split]) {
    assert.equal(mode.initial.viewport, mode.initial.document);
    assert.ok(mode.initial.cumulativeShift <= 0.08);
    for (const part of [mode.initial, mode.caseView, mode.inspected, mode.historical]) assert.ok(part.mark > 0);
  }
  // 冷缓存、412 像素视口下，按需入口在首个可选案卷到达前的脚本累计传输不超过 7 KiB。
  assert.ok(split.initial.transfer <= 7 * 1024,
    '按需入口首屏脚本传输应不超过 7 KiB，实际 ' + split.initial.transfer);
}

const directory = await mkdtemp(join(tmpdir(), 'live-review-browser-'));
let browser;
try {
  const files = await assets(join(directory, 'build'));
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE ?? '/ms-playwright/chromium-1194/chrome-linux/chrome',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const full = await run(browser, files, join(directory, 'full.json'), 'full');
  const split = await run(browser, files, join(directory, 'split.json'), 'split');
  check(full, split);
  const { contract: result, ...fullMetrics } = full;
  const splitMetrics = Object.fromEntries(Object.entries(split).filter(([key]) => key !== 'contract'));
  console.log(JSON.stringify({ browser: browser.version(), settings, full: fullMetrics, split: splitMetrics, result }, null, 2));
} finally {
  if (browser) await browser.close();
  await rm(directory, { recursive: true, force: true });
}
