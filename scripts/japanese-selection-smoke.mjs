import { _electron as electron } from 'playwright';
import electronPath from 'electron';
import JSZip from 'jszip';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createJapaneseSampleBook } from './create-japanese-sample.mjs';
import { packageExecutablePath } from './package-paths.mjs';
import { changeFont, closeTools, importAndOpenBook, turnPage } from './reader-test-ui.mjs';

// Supplementary synthetic endpoint scan. Real continuous gestures and fixed
// source-text expectations are checked by japanese-layout-selection-smoke.
const artifacts = resolve('artifacts');
await mkdir(artifacts, { recursive: true });
const temporary = await mkdtemp(join(tmpdir(), 'yuejian-japanese-selection-'));
const userData = join(temporary, 'data');
const samplePath = await createJapaneseSampleBook(join(temporary, 'selection.epub'), { title: '日文选区逐字覆盖测试' });
const zip = await JSZip.loadAsync(await readFile(samplePath));
const direction = process.argv.includes('--ltr') ? 'ltr' : 'rtl';
const skipEndpointScan = process.argv.includes('--skip-endpoint-scan');
const packageXml = await zip.file('OEBPS/package.opf').async('string');
zip.file('OEBPS/package.opf', packageXml.replace(/<spine\b[^>]*>/, `<spine page-progression-direction="${direction}">`));
const passage = '彼女は朝の光の中で長い物語を読み続けた。遠くの町から届いた手紙には、小さな店を開くまでの出来事が細かく書かれている。思いがけない出会いや失敗を重ねながらも、主人公は自分の考えを少しずつ確かめていった。';
const first = `<p id="selection-first">静かな朝、私は窓辺の机で本を開いた。選択開始印${passage.repeat(2)}<span>行内の<span class="inner">言葉も同じ流れで</span>続いている。</span><ruby>図書館<rp>（</rp><rt>としょかん</rt><rp>）</rp></ruby>の窓から、😀と𠮷田さん、Reader2026、e\u0301という異なる文字が見えた。</p>`;
const endpointProbe = '<p id="endpoint-probe">終点の文字を正確に選び、<ruby>漢字<rt>かんじ</rt></ruby>の読みに引かれず、最後の文字まで文章を残す終端字</p>';
const second = `<p id="selection-middle"><span class="inline">${passage}</span><em>明日からの計画を立てると、彼女は新しいページに向かって静かにうなずいた。</em></p>`;
const third = '<p id="selection-last">日本語の長い行が自動的に折り返されるときにも、すべての文字を選べる必要がある。選択終了印その後には追加の文章が続き、終点を動かしても途中の文字が抜けてはならない。調整終了印。</p>';
const filler = Array.from({ length: 35 }, (_, index) => `<p id="continuation-${index + 1}">続きの記録${index + 1}。${passage.repeat(2)}ページをめくって選択範囲を延ばす。𠮷田さんは新しい本とReader2026を持って図書館に来た。</p>`).join('');
zip.file('OEBPS/chapter1.xhtml', `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja" lang="ja"><head><title>日文选区逐字覆盖测试</title><style>body{margin:0;padding:12px 24px;writing-mode:horizontal-tb}h1{font-size:1em;font-weight:normal;margin:0 0 .5em}p{margin:0 0 .6em;text-indent:1em;text-align:justify;word-break:normal;line-break:strict}rt{font-size:.5em}.inline{font-style:normal}.inner{font-weight:bold}</style></head><body><h1>日文选区逐字覆盖测试</h1>${endpointProbe}${first}${second}${third}${filler}</body></html>`);
await writeFile(samplePath, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
const input = process.env.APP_EXECUTABLE_PATH || process.argv.slice(2).find(argument => !argument.startsWith('--'));
const executablePath = input ? packageExecutablePath(input) : electronPath;
const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const env = { ...process.env, APP_TEST_MODE: '1', READER_USER_DATA: userData };
delete env.ELECTRON_RUN_AS_NODE;
delete env.ELECTRON_RENDERER_URL;
const checks = [], measurements = [], errors = [];
const startedAt = new Date().toISOString();
let app, page, bookId, runtime;
const step = value => console.log('japanese-selection-smoke: ' + value);
const selectedText = () => page.locator('.reader-selection-summary > span').getAttribute('title');

async function frameWithSample() {
  for (let attempt = 0; attempt < 100; attempt++) {
    for (const frame of page.frames().filter(item => item !== page.mainFrame())) {
      if (await frame.locator('#selection-first').count().catch(() => 0)) return frame;
    }
    await page.waitForTimeout(100);
  }
  throw new Error('未找到日文选区测试正文');
}

// A chapter-wide prose index deliberately excludes ruby annotation nodes. It is
// built here rather than importing the application's text or geometry helpers.
async function chapterText() {
  return (await frameWithSample()).evaluate(() => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node, text = '';
    while ((node = walker.nextNode())) if (!node.parentElement?.closest('rt,rp')) text += node.data;
    return text;
  });
}

async function visibleGraphemes() {
  const frame = await frameWithSample();
  const viewport = await page.getByTestId('epub-viewport').boundingBox();
  const frameBox = await (await frame.frameElement()).boundingBox();
  assert.ok(viewport && frameBox);
  return frame.evaluate(({ viewport, frameBox }) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node, text = '';
    const runs = [];
    while ((node = walker.nextNode())) {
      if (node.parentElement?.closest('rt,rp')) continue;
      runs.push({ node, start: text.length, end: text.length + node.length });
      text += node.data;
    }
    const result = [];
    for (const segment of new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(text)) {
      if (!segment.segment.trim()) continue;
      const start = segment.index, end = start + segment.segment.length;
      const a = runs.find(run => run.start <= start && run.end > start);
      const b = runs.find(run => run.start < end && run.end >= end);
      if (!a || !b) continue;
      const range = document.createRange();
      range.setStart(a.node, start - a.start); range.setEnd(b.node, end - b.start);
      const before = range.cloneRange(); before.collapse(true);
      const beforeRect = before.getBoundingClientRect();
      // One grapheme can have multiple fragments. Keep only fully visible ones
      // when choosing a real pointer destination (the oracle below also clips).
      for (const rect of range.getClientRects()) {
        const x = frameBox.x + rect.x, y = frameBox.y + rect.y;
        if (rect.width < .5 || rect.height < .5 || x < viewport.x + 1 || x + rect.width > viewport.x + viewport.width - 1 || y < viewport.y + 1 || y + rect.height > viewport.y + viewport.height - 1) continue;
        const sourceStartX = frameBox.x + beforeRect.x;
        const beforeAtRight = Math.abs(frameBox.y + beforeRect.y - y) < rect.height / 2
          && Math.abs(sourceStartX - (x + rect.width)) < Math.abs(sourceStartX - x);
        result.push({ text: segment.segment, start, end, x, y, width: rect.width, height: rect.height, beforeAtRight,
          before: { x: x + .1, y: y + rect.height / 2 }, after: { x: x + rect.width - .1, y: y + rect.height / 2 } });
      }
    }
    return result;
  }, { viewport, frameBox });
}

async function glyphAt(offset) {
  const glyph = (await visibleGraphemes()).find(item => item.start === offset);
  assert.ok(glyph, '当前页必须可见 UTF-16 偏移 ' + offset + ' 处的字形');
  return glyph;
}

const logicalBefore = glyph => glyph.beforeAtRight ? glyph.after : glyph.before;
const logicalAfter = glyph => glyph.beforeAtRight ? glyph.before : glyph.after;

async function dragBetween(firstGlyph, lastGlyph) {
  await dragPoints(logicalBefore(firstGlyph), logicalAfter(lastGlyph));
}

async function dragPoints(first, last) {
  await page.mouse.move(first.x, first.y);
  await page.mouse.down();
  const moving = page.mouse.move(last.x, last.y);
  await new Promise(done => setTimeout(done, 120));
  await page.mouse.up(); await moving;
  await page.locator('.reader-selection-summary').waitFor();
}

async function handlePointerTarget(edge, stage) {
  const handle = page.getByRole('button', { name: edge === 'start' ? '调整选区起点' : '调整选区终点', exact: true });
  const rect = await handle.boundingBox();
  assert.ok(rect);
  const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  const target = await handle.evaluate((element, point) => {
    const hit = document.elementFromPoint(point.x, point.y);
    return {
      hitsHandle: hit?.closest('.selection-handle') === element,
      blockedBySelectionMenu: Boolean(hit?.closest('.selection-menu')),
      hit: hit && { tag: hit.tagName, className: hit.className, label: hit.getAttribute('aria-label'), text: hit.textContent?.slice(0, 80) },
      stack: document.elementsFromPoint(point.x, point.y).slice(0, 6).map(item => ({ tag: item.tagName, className: item.className, label: item.getAttribute('aria-label'), zIndex: getComputedStyle(item).zIndex })),
    };
  }, point);
  measurements.push({ stage: 'handle-pointer-target-' + stage, edge, point, ...target });
  return { handle, point, ...target };
}

async function dragHandle(edge, destination) {
  const target = await handlePointerTarget(edge, 'drag-' + edge);
  assert.equal(target.hitsHandle, true, '真实pointerdown前应命中选区手柄，不能穿过菜单或其他控件');
  await page.mouse.move(target.point.x, target.point.y);
  await page.mouse.down();
  const moving = page.mouse.move(destination.x, destination.y);
  await new Promise(done => setTimeout(done, 120));
  await page.mouse.up(); await moving;
}

async function checkEveryVisibleEndpoint() {
  const sourceText = await chapterText();
  const glyphs = await visibleGraphemes();
  assert.ok(glyphs.length >= 100, '端点扫描应覆盖至少100个可见字素');
  const first = glyphs[0], last = glyphs.at(-1);
  const start = first.start;
  await dragPoints(logicalBefore(first), logicalAfter(last));
  const initialDraft = await selectedText();
  const target = await handlePointerTarget('end', 'endpoint-scan');
  assert.equal(target.hitsHandle, true, '端点扫描的真实pointerdown必须命中手柄，不能被菜单遮挡');
  const handle = target.handle;
  await handle.evaluate(element => element.addEventListener('pointerdown', event => {
    element.dataset.testPointerId = String(event.pointerId);
  }, { once: true }));
  await page.mouse.move(target.point.x, target.point.y);
  await page.mouse.down();
  let result;
  try {
    // The real pointerdown installs the production drag listener and pointer
    // capture. Dispatch each geometric destination to that same listener, then
    // wait a frame for React to commit the draft before checking its text.
    result = await handle.evaluate(async (element, { glyphs, sourceText, start }) => {
      const pointerId = Number(element.dataset.testPointerId);
      const surface = element.closest('[data-testid="epub-viewport"]');
      if (!Number.isInteger(pointerId)) throw new Error('没有捕获真实手柄pointerdown');
      const mismatches = [], probes = [], rowEdges = {};
      for (const glyph of glyphs) {
        const row = String(Math.round(glyph.y + glyph.height / 2));
        const edge = rowEdges[row] ??= { first: glyph.start, last: glyph.end };
        edge.first = Math.min(edge.first, glyph.start); edge.last = Math.max(edge.last, glyph.end);
        for (const fraction of [.1, .9]) {
          const before = glyph.beforeAtRight ? fraction > .5 : fraction < .5;
          const end = before ? glyph.start : glyph.end;
          const x = glyph.x + glyph.width * fraction, y = glyph.y + glyph.height / 2;
          surface.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId, pointerType: 'mouse', buttons: 1, clientX: x, clientY: y }));
          await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
          const actual = document.querySelector('.reader-selection-summary > span')?.getAttribute('title') ?? null;
          const expected = end === start ? null : sourceText.slice(start, end);
          const probe = { text: glyph.text, startOffset: glyph.start, endOffset: glyph.end, fraction, beforeAtRight: glyph.beforeAtRight, expectedSelectionEnd: end, point: { x, y }, rect: { x: glyph.x, y: glyph.y, width: glyph.width, height: glyph.height }, complete: actual === expected };
          probes.push(probe);
          if (actual !== expected) mismatches.push({ ...probe, expectedText: expected, actualText: actual });
        }
      }
      return { glyphCount: glyphs.length, probeCount: probes.length, probes, rowEdges, mismatches };
    }, { glyphs, sourceText, start });
  } finally { await page.mouse.up(); }
  measurements.push({ stage: 'every-visible-endpoint', direction, initialExpectedText: sourceText.slice(start, last.end), initialDraft, ...result });
  await page.screenshot({ path: join(artifacts, 'japanese-selection-endpoint-scan.png'), animations: 'disabled' });
  assert.equal(result.mismatches.length, 0, '逐可见字素左右半端点出现 ' + result.mismatches.length + ' 次逻辑选文错误；详情见mismatches');
  await page.getByRole('button', { name: '取消选区', exact: true }).click();
  checks.push(`spine ${direction} 下补充合成扫描 ${result.glyphCount} 个可见字素左右半的 ${result.probeCount} 个端点，含每行首尾与临时折叠；不计为同等数量的真实拖选`);
}

async function measure(stage, start, end, { minimumRows = 3, verifyCopy = false } = {}) {
  await page.waitForTimeout(180);
  const text = await selectedText();
  const all = await chapterText();
  const expected = all.slice(start, end);
  const frame = await frameWithSample();
  const viewport = await page.getByTestId('epub-viewport').boundingBox();
  const frameBox = await (await frame.frameElement()).boundingBox();
  const overlays = await page.locator('.reader-selection-rect').evaluateAll(elements => elements.map(element => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }));
  const oracle = await frame.evaluate(({ start, end, viewport, frameBox, overlays }) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node, prose = '';
    const runs = [];
    while ((node = walker.nextNode())) {
      if (node.parentElement?.closest('rt,rp')) continue;
      runs.push({ node, start: prose.length, end: prose.length + node.length });
      prose += node.data;
    }
    const missing = [], visibleCharacters = [], rows = new Set();
    let characterCount = 0;
    for (const segment of new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(prose.slice(start, end))) {
      if (!segment.segment.trim()) continue;
      const aOffset = start + segment.index, bOffset = aOffset + segment.segment.length;
      const a = runs.find(run => run.start <= aOffset && run.end > aOffset);
      const b = runs.find(run => run.start < bOffset && run.end >= bOffset);
      if (!a || !b) throw new Error('无法为选中字符创建独立 Range');
      const range = document.createRange();
      range.setStart(a.node, aOffset - a.start); range.setEnd(b.node, bOffset - b.start);
      let counted = false;
      for (const rect of range.getClientRects()) {
        const left = Math.max(viewport.x, frameBox.x, frameBox.x + rect.left);
        const top = Math.max(viewport.y, frameBox.y, frameBox.y + rect.top);
        const right = Math.min(viewport.x + viewport.width, frameBox.x + frameBox.width, frameBox.x + rect.right);
        const bottom = Math.min(viewport.y + viewport.height, frameBox.y + frameBox.height, frameBox.y + rect.bottom);
        if (right - left < .5 || bottom - top < .5) continue;
        const center = { x: (left + right) / 2, y: (top + bottom) / 2 };
        const character = { text: segment.segment, startOffset: aOffset, endOffset: bOffset, rect: { x: left, y: top, width: right - left, height: bottom - top }, center };
        const covered = overlays.some(overlay => center.x >= overlay.x - .5 && center.x <= overlay.x + overlay.width + .5 && center.y >= overlay.y - .5 && center.y <= overlay.y + overlay.height + .5);
        if (!covered) missing.push(character);
        if (!counted) { visibleCharacters.push(segment.segment); characterCount += 1; counted = true; }
        rows.add(Math.round(center.y));
      }
    }
    return { characterCount, visibleRowCount: rows.size, visibleText: visibleCharacters.join(''), missing, nativeSelectionEmpty: !document.getSelection()?.toString() };
  }, { start, end, viewport, frameBox, overlays });
  const handleCount = await page.locator('.selection-handle').count();
  const detail = { stage, expectedStartOffset: start, expectedEndOffset: end, expectedText: expected, selectedText: text, selectionComplete: text === expected, copyRequested: verifyCopy, copyChecked: false, containsRubyReading: Boolean(text?.includes('としょかん') || text?.includes('かんじ') || text?.includes('（')), overlayCount: overlays.length, overlays, handleCount, ...oracle };
  measurements.push(detail);
  // Copy deliberately clears the selection in the product. Capture geometry,
  // handles and screenshot first; intermediate adjustment stages keep the draft.
  await page.screenshot({ path: join(artifacts, 'japanese-selection-' + stage + '.png'), animations: 'disabled' });
  assert.equal(detail.selectionComplete, true, stage + '：摘要必须保留全部原文，不能漏字或插入读音');
  assert.equal(detail.containsRubyReading, false, stage + '：选文不得混入 rt/rp');
  assert.ok(oracle.characterCount >= 20, stage + '：应检查足够数量的可见日文字形');
  assert.ok(oracle.visibleRowCount >= minimumRows, stage + '：应覆盖足够的自动换行内容');
  assert.equal(oracle.missing.length, 0, stage + '：有 ' + oracle.missing.length + ' 个可见字符中心未被高亮覆盖，详见 JSON 的 missing');
  assert.equal(handleCount, 2, stage + '：仅显示首尾两个手柄');
  assert.equal(oracle.nativeSelectionEmpty, true, stage + '：不叠加浏览器原生选区');
  if (verifyCopy) {
    await page.locator('.reader-selection-summary').getByRole('button', { name: '复制', exact: true }).click();
    await page.locator('.reader-selection-summary').waitFor({ state: 'hidden' });
    detail.copiedText = await app.evaluate(({ clipboard }) => clipboard.readText());
    detail.copyChecked = true;
    detail.copyComplete = detail.copiedText === expected;
    assert.equal(detail.copyComplete, true, stage + '：真实UI复制必须保留全部原文，不能漏字或插入读音');
    assert.equal(await page.locator('.selection-handle').count(), 0, stage + '：复制后应清除选区手柄');
  }
}

const report = (passed, error) => ({ passed, version: metadata.version, runtime, direction, skipEndpointScan, completeEndpointRegression: !skipEndpointScan, mode: input ? 'packaged' : 'development-build', executablePath, userData, startedAt, recordedAt: new Date().toISOString(), timeZone: 'Asia/Shanghai', checks, measurements, errors, ...(error ? { error: String(error) } : {}) });
try {
  step('隔离启动与日文测试书导入');
  app = await electron.launch({ executablePath, args: input ? [] : ['app/main.cjs'], env, timeout: 30000 });
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), userData);
  runtime = await app.evaluate(({ app }) => ({ version: app.getVersion(), platform: process.platform, arch: process.arch }));
  if (input) assert.equal(runtime.version, metadata.version);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1500, 1200));
  page = await app.firstWindow(); page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.message));
  await importAndOpenBook(app, page, samplePath, '日文选区逐字覆盖测试');
  const record = (await page.evaluate(() => window.readerApi.listBooks()))[0];
  bookId = record.id; assert.equal(record.language, 'ja');
  assert.equal((await page.evaluate(() => window.readerApi.getSettings())).hasApiKey, false);
  const frame = await frameWithSample();
  const layout = await frame.locator('#selection-first').evaluate(element => ({ textAlign: getComputedStyle(element).textAlign, textIndent: getComputedStyle(element).textIndent, fontFamily: getComputedStyle(element).fontFamily, direction: getComputedStyle(element).direction, writingMode: getComputedStyle(element).writingMode }));
  assert.equal(layout.textAlign, 'justify'); assert.notEqual(layout.textIndent, '0px');
  assert.equal(layout.direction, 'ltr', 'spine翻页方向不得覆盖原书横排文字方向');
  assert.equal(layout.writingMode, 'horizontal-tb');
  measurements.push({ stage: '样本排版', ...layout });
  const text = await chapterText();
  if (skipEndpointScan) {
    step('调试模式：跳过逐字端点扫描');
    checks.push('调试运行跳过逐字端点扫描；本次不能替代完整方向回归');
  } else {
    step('每个可见字素左右半的逻辑端点');
    await checkEveryVisibleEndpoint();
  }
  step('末字右半、中心与行末空白端点');
  const probeStart = text.indexOf('終点の文字を正確に選び');
  const probeEnd = text.indexOf('終端字') + '終端字'.length;
  const probeLast = await glyphAt(probeEnd - 1);
  for (const [name, destination] of [
    ['right-half', { x: probeLast.x + probeLast.width * .75, y: probeLast.y + probeLast.height / 2 }],
    ['center', { x: probeLast.x + probeLast.width / 2, y: probeLast.y + probeLast.height / 2 }],
    ['after-blank', { x: probeLast.x + probeLast.width + 12, y: probeLast.y + probeLast.height / 2 }],
  ]) {
    await dragPoints(logicalBefore(await glyphAt(probeStart)), destination);
    const actual = await selectedText();
    const permittedEnds = name === 'center' ? [probeEnd - 1, probeEnd] : [probeEnd];
    const actualEnd = permittedEnds.find(end => actual === text.slice(probeStart, end));
    measurements.push({ stage: 'endpoint-reference-' + name, destination, permittedEndOffsets: permittedEnds, actualText: actual, selectionComplete: actualEnd !== undefined });
    assert.notEqual(actualEnd, undefined, '末字端点只能在该字相邻边界，不能跳到另一行或漏掉中间文字');
    await measure('endpoint-' + name, probeStart, actualEnd, { minimumRows: 1, verifyCopy: true });
  }
  checks.push('日文末字右半与行末空白包含完整末字；中心只允许该字相邻边界，复制保持全文且不混入ruby读音');
  const start = text.indexOf('選択開始印');
  let end = text.indexOf('選択終了印') + '選択終了印'.length;
  assert.ok(start >= 0 && end > start);
  step('跨行、跨段与 ruby 字形中心覆盖');
  await dragBetween(await glyphAt(start), await glyphAt(end - 1));
  await measure('initial', start, end);
  assert.ok((await selectedText()).includes('😀と𠮷田さん、Reader2026、e\u0301'), '应实际选择非BMP、拉丁与组合字符');
  assert.ok((await selectedText()).includes('図書館'), '应实际选择ruby基础文字');
  checks.push('长日文无空格自动换行、justify与缩进、inline/ruby、拉丁/非BMP/组合字符：逐字Range中心全部覆盖，摘要与原文完整');

  step('两端手柄调整与终点操作');
  const inwardStart = (await visibleGraphemes()).find(item => item.start > start + 4 && item.start < start + 9);
  assert.ok(inwardStart);
  await dragHandle('start', logicalBefore(inwardStart));
  await measure('start-handle', inwardStart.start, end);
  const restoreTarget = await handlePointerTarget('start', 'restore-start');
  const restoreGlyph = await glyphAt(start);
  assert.equal(restoreTarget.hitsHandle, true, '恢复起点的第二次真实拖动必须仍命中手柄，不能被菜单遮挡');
  await dragHandle('start', logicalBefore(restoreGlyph));
  measurements.push({ stage: 'restore-start-interaction', path: 'second-real-handle-drag' });
  await measure('start-restored', start, end);
  end = text.indexOf('調整終了印。') + '調整終了印'.length;
  const terminator = await glyphAt(end);
  assert.equal(terminator.text, '。');
  await page.getByRole('button', { name: '调整终点', exact: true }).click();
  const terminatorPoint = logicalBefore(terminator);
  await page.mouse.click(terminatorPoint.x, terminatorPoint.y);
  await measure('adjust-end', start, end);
  checks.push('首端手柄连续两次真实拖动内移并恢复，菜单不遮挡手柄；调整终点后全文与逐字高亮仍一致');

  step('字号变化后逐字覆盖');
  for (let index = 0; index < 3; index += 1) await changeFont(page, 1);
  await closeTools(page); await page.waitForTimeout(300);
  if (!(await page.locator('.reader-selection-summary').count())) {
    await dragBetween(await glyphAt(start), await glyphAt(end - 1));
  }
  await measure('font-changed', start, end);
  checks.push('放大字号重新排版后，完整选文与每个可见字形中心的高亮覆盖一致');

  step('同章跨页扩展选区');
  const previousPage = await page.locator('.reader-page-position').innerText();
  await turnPage(page, 1);
  await page.waitForFunction(previous => document.querySelector('.reader-page-position')?.textContent !== previous, previousPage);
  assert.equal(await selectedText(), text.slice(start, end), '翻页本身不改变逻辑选区');
  await page.waitForTimeout(250);
  const nextTerminator = (await visibleGraphemes()).filter(item => item.text === '。' && item.start > end + 30).at(-2);
  assert.ok(nextTerminator, '下一页必须提供后续完整句子的标点');
  end = nextTerminator.start;
  await page.getByRole('button', { name: '调整终点', exact: true }).click();
  const nextTerminatorPoint = logicalBefore(nextTerminator);
  await page.mouse.click(nextTerminatorPoint.x, nextTerminatorPoint.y);
  await measure('cross-page', start, end, { verifyCopy: true });
  checks.push('同章跨页后保留并延长选区，下一页逐字覆盖正确、全文复制包含跨页内容');
  assert.equal((await page.evaluate(id => window.readerApi.listEntries(id), bookId)).length, 0, '仅选择与复制不得收录或触发解析');
  assert.deepEqual(errors, []);
  await writeFile(join(artifacts, 'japanese-selection-result.json'), JSON.stringify(report(true), null, 2));
  console.log(JSON.stringify({ passed: true, runtime, checks, missingCharacters: measurements.reduce((sum, stage) => sum + (stage.missing?.length ?? 0), 0), errors }, null, 2));
} catch (error) {
  console.error(error);
  if (page) await page.screenshot({ path: join(artifacts, 'japanese-selection-failure.png'), animations: 'disabled' }).catch(() => {});
  await writeFile(join(artifacts, 'japanese-selection-result.json'), JSON.stringify(report(false, error), null, 2));
  process.exitCode = 1;
} finally { if (app) await app.close(); }
