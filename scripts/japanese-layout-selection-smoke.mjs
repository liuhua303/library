import { _electron as electron } from 'playwright';
import electronPath from 'electron';
import JSZip from 'jszip';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { packageExecutablePath } from './package-paths.mjs';
import { changeFont, closeNotebook, closeTools, importAndOpenBook, openBookFromShelf, openNotebook, turnPage } from './reader-test-ui.mjs';

// Fixed self-authored text is the selection oracle. Browser Ranges supply only
// visible rectangles; no collapsed caret decides the expected source offsets.
const probeText = '始端甲乙丙丁。戊己図書館の窓に12人が来た。😀ハ\u309Aンを持つ𠮷田さんは笑った。終端';
const tailText = '続きの頁。朝の光が静かな部屋に入り、机の本と赤い花が見えた。彼女は次の文章を読み、言葉を一つずつ確かめた。';
const cases = [
  { id: 'horizontal-opf-rtl', mode: 'horizontal-tb', owner: 'html', spine: 'rtl' },
  ...['html', 'body', 'wrapper'].flatMap(owner => ['vertical-rl', 'vertical-lr'].map(mode => ({
    id: `${owner}-${mode}`, mode, owner, spine: mode === 'vertical-rl' ? 'rtl' : 'ltr',
    side: owner === 'body' ? 'left' : 'right',
  }))),
];
const requestedCases = process.argv.filter(argument => argument.startsWith('--case=')).map(argument => argument.slice(7));
const selectedCases = requestedCases.length ? cases.filter(item => requestedCases.includes(item.id)) : cases;
assert.ok(selectedCases.length, '必须至少运行一个已知排版样本');
const artifacts = resolve('artifacts');
await mkdir(artifacts, { recursive: true });
const temporary = await mkdtemp(join(tmpdir(), 'yuejian-layout-selection-'));
const userData = join(temporary, 'data');
const input = process.env.APP_EXECUTABLE_PATH || process.argv.slice(2).find(argument => !argument.startsWith('--'));
const executablePath = input ? packageExecutablePath(input) : electronPath;
const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const env = { ...process.env, APP_TEST_MODE: '1', READER_USER_DATA: userData };
delete env.ELECTRON_RUN_AS_NODE;
delete env.ELECTRON_RENDERER_URL;
const checks = [], measurements = [], errors = [], saved = [];
const startedAt = new Date().toISOString();
let app, page, runtime, currentCase;
const step = value => console.log('japanese-layout-selection: ' + value);
const xml = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function createBook(sample) {
  const zip = new JSZip();
  const title = '原书排版选区 ' + sample.id;
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file('OEBPS/package.opf', `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">layout-selection-${sample.id}</dc:identifier><dc:title>${title}</dc:title><dc:language>ja</dc:language><meta property="dcterms:modified">2026-11-29T00:00:00Z</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine page-progression-direction="${sample.spine}"><itemref idref="chapter"/></spine></package>`);
  zip.file('OEBPS/nav.xhtml', '<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>目次</title></head><body><nav epub:type="toc"><ol><li><a href="chapter.xhtml">本文</a></li></ol></nav></body></html>');
  const owner = sample.owner === 'wrapper' ? '#wrapper' : sample.owner;
  const markup = '始端甲乙丙丁<span class="neutral">。</span><span>戊己</span><ruby>図書館<rt>としょかん</rt></ruby>の窓に<span id="tcy">12</span>人が来た<span class="neutral">。</span>😀ハ<span>\u309A</span>ンを持つ𠮷田さんは笑った<span class="neutral">。</span>終端';
  zip.file('OEBPS/chapter.xhtml', `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" lang="ja" xml:lang="ja"><head><title>${title}</title><style>${owner}{writing-mode:${sample.mode}}body{margin:0;padding:14px 24px}p{margin:0 0 1em;text-indent:0;line-height:1.8;text-underline-position:${sample.side ?? 'right'}}rt{font-size:.5em}#tcy{text-combine-upright:all}.neutral{unicode-bidi:normal}</style></head><body><div id="wrapper"><p id="probe">${markup}</p>${Array.from({ length: 48 }, (_, index) => `<p id="tail-${index}">${xml(tailText)}記録${index}。</p>`).join('')}</div></body></html>`);
  const file = join(temporary, sample.id + '.epub');
  await writeFile(file, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  return { title, file };
}

async function until(check, label = '排版选区检查', timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      if (!/detached|destroyed|Cannot find context/u.test(String(error))) throw error;
    }
    await new Promise(done => setTimeout(done, 40));
  }
  throw new Error(label + '等待超时');
}

async function launch() {
  app = await electron.launch({ executablePath, args: input ? [] : ['app/main.cjs'], env, timeout: 30000 });
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), userData, '只能使用临时书架');
  runtime = await app.evaluate(({ app }) => ({ version: app.getVersion(), platform: process.platform, arch: process.arch }));
  if (input) assert.equal(runtime.version, metadata.version);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1500, 1100));
  page = await app.firstWindow();
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.message));
  await page.getByRole('heading', { name: '书架', exact: true }).waitFor();
  assert.equal((await page.evaluate(() => window.readerApi.getSettings())).hasApiKey, false);
}

async function frame() {
  return until(async () => {
    for (const candidate of page.frames().filter(item => item !== page.mainFrame())) {
      if (await candidate.locator('#probe').count().catch(() => 0)) return candidate;
    }
    return null;
  }, '样本正文');
}

async function sourceAndGlyphs() {
  const content = await frame();
  const viewport = await page.getByTestId('epub-viewport').boundingBox();
  const box = await (await content.frameElement()).boundingBox();
  assert.ok(viewport && box);
  return content.evaluate(({ viewport, box }) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const runs = [];
    let node, text = '';
    while ((node = walker.nextNode())) {
      if (node.parentElement?.closest('rt,rp')) continue;
      runs.push({ node, start: text.length, end: text.length + node.length });
      text += node.data;
    }
    const tcy = document.querySelector('#tcy');
    const tcyRun = runs.find(run => tcy.contains(run.node));
    const allTcy = document.createRange(); allTcy.selectNodeContents(tcy);
    const tcyBox = allTcy.getBoundingClientRect();
    const verticalTcy = getComputedStyle(tcy).writingMode.startsWith('vertical');
    const glyphs = [];
    for (const segment of new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(text)) {
      const start = segment.index, end = start + segment.segment.length;
      if (!segment.segment.trim()) continue;
      const a = runs.find(run => run.start <= start && run.end > start);
      const b = runs.find(run => run.start < end && run.end >= end);
      if (!a || !b) continue;
      const range = document.createRange(); range.setStart(a.node, start - a.start); range.setEnd(b.node, end - b.start);
      let rects = Array.from(range.getClientRects());
      // The fixture explicitly defines two local horizontal digit slots. This
      // independent oracle never asks a collapsed caret which side is logical.
      const inTcy = verticalTcy && start >= tcyRun.start && end <= tcyRun.end;
      if (inTcy) rects = [{ left: tcyBox.left + (start - tcyRun.start) * tcyBox.width / 2, top: tcyBox.top, width: tcyBox.width / 2, height: tcyBox.height }];
      const writingMode = getComputedStyle(a.node.parentElement).writingMode;
      const vertical = writingMode.startsWith('vertical') && !inTcy;
      for (const rect of rects) {
        const x = box.x + rect.left, y = box.y + rect.top;
        if (rect.width < .5 || rect.height < .5 || x < viewport.x + 1 || x + rect.width > viewport.x + viewport.width - 1 || y < viewport.y + 1 || y + rect.height > viewport.y + viewport.height - 1) continue;
        glyphs.push({ text: segment.segment, start, end, x, y, width: rect.width, height: rect.height, vertical, writingMode, tcy: inTcy });
      }
    }
    return { text, glyphs, mode: getComputedStyle(document.querySelector('#probe')).writingMode, rootMode: getComputedStyle(document.documentElement).writingMode };
  }, { viewport, box });
}

async function glyphAt(offset) {
  const value = (await sourceAndGlyphs()).glyphs.find(glyph => glyph.start === offset);
  assert.ok(value, `${currentCase.id}: 偏移${offset}的字素必须在当前页可见`);
  return value;
}

function edge(glyph, after) {
  return glyph.vertical
    ? { x: glyph.x + glyph.width / 2, y: glyph.y + (after ? glyph.height - .2 : .2) }
    : { x: glyph.x + (after ? glyph.width - .2 : .2), y: glyph.y + glyph.height / 2 };
}

async function expectText(expected, stage) {
  await page.waitForFunction(expected => document.querySelector('.reader-selection-summary > span')?.getAttribute('title') === expected, expected);
  const actual = await page.locator('.reader-selection-summary > span').getAttribute('title');
  measurements.push({ case: currentCase.id, stage, expectedText: expected, actualText: actual });
  assert.equal(actual, expected);
}

async function drag(start, end, { steps = 18 } = {}) {
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps });
  await page.mouse.up(); // No artificial pause: release must flush the actual endpoint.
}

async function selectRange(start, end, options) {
  await drag(edge(await glyphAt(start), false), edge(await glyphAt(end - 1), true), options);
}

async function copy(expected, stage) {
  await expectText(expected, stage);
  await page.locator('.reader-selection-summary').getByRole('button', { name: '复制', exact: true }).click();
  await page.locator('.reader-selection-summary').waitFor({ state: 'hidden' });
  assert.equal(await app.evaluate(({ clipboard }) => clipboard.readText()), expected, stage + '实际剪贴板必须完整');
}

async function assertTargets(stage) {
  for (const locator of [page.locator('.selection-handle').first(), page.locator('.selection-handle').last(), page.locator('.selection-menu button').first(), page.locator('.selection-menu button').last()]) {
    if (!(await locator.count())) continue;
    const hit = await locator.evaluate(element => {
      const rect = element.getBoundingClientRect();
      const target = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return target === element || element.contains(target);
    });
    assert.equal(hit, true, `${stage}: 菜单与首尾手柄必须各自实际可点`);
  }
}

async function assertPaint(start, end, stage) {
  const { glyphs } = await sourceAndGlyphs();
  const overlays = await page.locator('.reader-selection-rect').evaluateAll(elements => elements.map(element => {
    const rect = element.getBoundingClientRect(); return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom };
  }));
  const covered = glyph => overlays.some(rect => glyph.x + glyph.width / 2 >= rect.x - .5 && glyph.x + glyph.width / 2 <= rect.right + .5 && glyph.y + glyph.height / 2 >= rect.y - .5 && glyph.y + glyph.height / 2 <= rect.bottom + .5);
  const selected = glyphs.filter(glyph => glyph.start >= start && glyph.end <= end);
  assert.ok(selected.length, stage + '必须存在可见选文字素');
  assert.deepEqual(selected.filter(glyph => !covered(glyph)), [], stage + '已选字素中心不得漏画');
  const neighbors = glyphs.filter(glyph => glyph.end === start || glyph.start === end);
  assert.deepEqual(neighbors.filter(covered), [], stage + '紧邻未选字素不得被整盒涂满');
  await assertTargets(stage);
}

async function cancel() {
  const button = page.getByRole('button', { name: '取消选区', exact: true });
  if (await button.count()) await button.click();
}

async function crossHandle(anchorStart, anchorEnd, before, after, text) {
  await selectRange(anchorStart, anchorEnd);
  await expectText(text.slice(anchorStart, anchorEnd), '端点交叉前');
  const handle = page.getByRole('button', { name: '调整选区终点', exact: true });
  const box = await handle.boundingBox(); assert.ok(box);
  await assertTargets('连续交叉起点');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  const left = edge(await glyphAt(before), false);
  await page.mouse.move(left.x, left.y, { steps: 16 });
  await expectText(text.slice(before, anchorStart), '同一次手柄拖动越过起点');
  const right = edge(await glyphAt(after - 1), true);
  await page.mouse.move(right.x, right.y, { steps: 16 });
  await page.mouse.up();
  await expectText(text.slice(anchorStart, after), '同一次手柄拖动反向恢复');
}

const report = (passed, error) => ({ passed, version: metadata.version, runtime, startedAt, recordedAt: new Date().toISOString(), timeZone: 'Asia/Shanghai', executablePath, userData, cases: selectedCases, checks, measurements, errors, ...(error ? { error: String(error) } : {}) });
try {
  await launch();
  for (const sample of selectedCases) {
    currentCase = sample;
    step(sample.id);
    const { file, title } = await createBook(sample);
    await importAndOpenBook(app, page, file, title);
    let source = await sourceAndGlyphs();
    assert.equal(source.text.slice(0, probeText.length), probeText, 'fixture的正文必须等于固定原文，排除ruby注音');
    assert.equal(source.mode, sample.mode, '按原书自动采用实际横竖排');
    measurements.push({ case: sample.id, stage: 'layout', sourceMode: source.mode, rootMode: source.rootMode });
    const start = 0, end = probeText.length;
    await selectRange(start, end, { steps: 1 });
    await expectText(probeText, '快速松手完整段落');
    await assertPaint(start, end, '快速松手');
    await copy(probeText, '快速松手复制');

    const annotation = await (await frame()).locator('#probe rt').boundingBox();
    assert.ok(annotation);
    const annotationEnd = sample.mode.startsWith('vertical')
      ? { x: annotation.x + annotation.width / 2, y: annotation.y + annotation.height - .2 }
      : { x: annotation.x + annotation.width - .2, y: annotation.y + annotation.height / 2 };
    await drag(edge(await glyphAt(0), false), annotationEnd);
    await copy(probeText.slice(0, probeText.indexOf('図書館') + 3), '真实注音命中映射基础字');

    const multiParagraph = probeText + tailText + '記録0。' + tailText + '記録1。';
    const pathGlyphs = (await sourceAndGlyphs()).glyphs.filter(glyph => glyph.start < multiParagraph.length);
    const pathStart = edge(await glyphAt(0), false), pathEnd = edge(await glyphAt(multiParagraph.length - 1), true);
    await page.mouse.move(pathStart.x, pathStart.y); await page.mouse.down();
    for (let i = 7; i < pathGlyphs.length; i += 8) {
      const point = edge(pathGlyphs[i], true);
      await page.mouse.move(point.x, point.y, { steps: 3 });
    }
    await page.mouse.move(pathEnd.x, pathEnd.y, { steps: 3 }); await page.mouse.up();
    await expectText(multiParagraph, '连续跨行跨三段拖选');
    await assertPaint(0, multiParagraph.length, '连续跨三段');
    await copy(multiParagraph, '连续跨三段复制');
    await drag(pathEnd, pathStart, { steps: 24 });
    await copy(multiParagraph, '反向跨三段拖选复制');

    const gapGlyph = await glyphAt(multiParagraph.length - 1);
    const gapEnd = edge(gapGlyph, true);
    if (gapGlyph.vertical) gapEnd.x += sample.mode === 'vertical-rl' ? -2 : 2;
    else gapEnd.y = gapGlyph.y + gapGlyph.height + 2;
    await drag(pathStart, gapEnd, { steps: 20 });
    await copy(multiParagraph, '行列间空白松手不漏末字');

    await selectRange(0, probeText.indexOf('。') + 1);
    await expectText(probeText.slice(0, probeText.indexOf('。') + 1), '独立标点节点');
    await assertPaint(0, probeText.indexOf('。') + 1, '独立标点节点');
    await cancel();

    if (sample.mode.startsWith('vertical')) {
      const digit = probeText.indexOf('12');
      await selectRange(digit, digit + 1);
      await assertPaint(digit, digit + 1, 'TCY只选第一位数字');
      await copy('1', 'TCY局部横排逐字复制');
    }
    await crossHandle(2, 4, 0, 6, source.text);
    await page.getByRole('button', { name: '调整终点', exact: true }).click();
    const toolbarEnd = edge(await glyphAt(2), true);
    await page.mouse.click(toolbarEnd.x, toolbarEnd.y);
    await copy(probeText.slice(2, 3), '工具栏按字符调整而非按词扩展');

    // Supplementary event regression: OS coalescing can deliver a release at a
    // location different from the last move. Continuous real drags are above.
    await selectRange(2, 4);
    const releaseHandle = page.getByRole('button', { name: '调整选区终点', exact: true });
    const releaseBox = await releaseHandle.boundingBox(); assert.ok(releaseBox);
    await releaseHandle.evaluate(element => element.addEventListener('pointerdown', event => {
      element.dataset.pointerId = String(event.pointerId);
    }, { once: true }));
    await page.mouse.move(releaseBox.x + releaseBox.width / 2, releaseBox.y + releaseBox.height / 2);
    await page.mouse.down();
    const pointerId = Number(await releaseHandle.getAttribute('data-pointer-id'));
    const releasePoint = edge(await glyphAt(5), true);
    await page.getByTestId('epub-viewport').evaluate((surface, { pointerId, releasePoint }) => {
      surface.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId, pointerType: 'mouse', button: 0,
        buttons: 0, clientX: releasePoint.x, clientY: releasePoint.y }));
    }, { pointerId, releasePoint });
    await page.mouse.up();
    await copy(probeText.slice(2, 6), '补充合成pointerup提交未经过move的最终坐标');

    const last = await glyphAt(end - 1);
    const blank = edge(last, true);
    if (last.vertical) blank.y += 10; else blank.x += 10;
    await drag(edge(await glyphAt(start), false), blank);
    await copy(probeText, '行末留白不跳到别行');

    await selectRange(start, end);
    const previousFont = await (await frame()).locator('#probe').evaluate(element => getComputedStyle(element).fontSize);
    await changeFont(page, 1); await closeTools(page);
    await until(async () => (await (await frame()).locator('#probe').evaluate(element => getComputedStyle(element).fontSize)) !== previousFont, '字号实际应用');
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expectText(probeText, '字号重排保留原选文');
    await assertPaint(start, end, '字号重排');
    const beforePage = await page.locator('.reader-page-position').innerText();
    await turnPage(page, 1);
    await page.waitForFunction(before => document.querySelector('.reader-page-position')?.textContent !== before, beforePage);
    await expectText(probeText, '同章翻页不改变选文');
    source = await sourceAndGlyphs();
    const next = source.glyphs.find(glyph => glyph.start > end + 20 && /[\p{Script=Han}\p{Script=Hiragana}]/u.test(glyph.text));
    assert.ok(next, '下一页需要可见的后续日文字素');
    await page.getByRole('button', { name: '调整终点', exact: true }).click();
    const target = edge(next, true);
    await page.mouse.click(target.x, target.y);
    const extended = source.text.slice(start, next.end);
    await expectText(extended, '跨页按字符扩展');
    await assertPaint(start, next.end, '跨页扩展');
    await page.locator('.reader-selection-summary').getByRole('button', { name: '收录', exact: true }).click();
    await page.locator('.reader-selection-summary').waitFor({ state: 'hidden' });
    const book = (await page.evaluate(() => window.readerApi.listBooks())).find(book => book.title === title);
    assert.ok(book);
    const occurrence = await until(async () => (await page.evaluate(id => window.readerApi.listEntries(id), book.id)).flatMap(entry => entry.occurrences).find(item => item.selectedText === extended), '收录保存');
    assert.equal(occurrence.selectedText, extended);
    assert.equal(occurrence.originalAnchor.endOffset - occurrence.originalAnchor.startOffset, extended.length);
    assert.ok(occurrence.originalAnchor.cfi.startsWith('epubcfi('));
    const mark = page.locator(`[data-testid="reader-mark"][data-occurrence-id="${occurrence.id}"]`);
    await mark.first().waitFor({ state: 'attached' });
    const markRects = await mark.evaluateAll(elements => elements.map(element => {
      const rect = element.getBoundingClientRect(); return { width: rect.width, height: rect.height };
    }));
    assert.ok(markRects.length, '收录后当前页必须显示标记');
    assert.ok(markRects.every(rect => sample.mode.startsWith('vertical') ? rect.width <= 2.1 : rect.height <= 2.1), '标记方向必须跟随书籍排版');
    await openNotebook(page);
    const entry = (await page.evaluate(id => window.readerApi.listEntries(id), book.id)).find(entry => entry.occurrences.some(item => item.id === occurrence.id));
    await page.getByTestId('entry-' + entry.id).locator('.entry-heading').click();
    await page.getByTestId('occurrence-' + occurrence.id).getByRole('button', { name: '返回原文', exact: true }).click();
    await page.getByTestId('vocabulary-sidebar').waitFor({ state: 'hidden' });
    await page.locator('.reader-focus-rect').first().waitFor({ state: 'attached' });
    assert.ok((await sourceAndGlyphs()).glyphs.some(glyph => glyph.start === 0), 'CFI回跳必须让原选文起点实际可见');
    await page.screenshot({ path: join(artifacts, 'japanese-layout-' + sample.id + '.png'), animations: 'disabled' });
    await closeNotebook(page);
    const beforeResumePage = await page.locator('.reader-page-position').innerText();
    await turnPage(page, 1);
    await page.waitForFunction(before => document.querySelector('.reader-page-position')?.textContent !== before, beforeResumePage);
    await until(async () => (await page.evaluate(() => window.readerApi.listBooks())).find(item => item.id === book.id)?.lastLocation !== book.lastLocation, '续读位置保存');
    const resume = await sourceAndGlyphs();
    const visibleStart = Math.min(...resume.glyphs.map(glyph => glyph.start));
    saved.push({ ...sample, title, bookId: book.id, occurrence, visibleStart });
    await page.getByRole('button', { name: '返回书架', exact: true }).click();
    await page.getByRole('heading', { name: '书架', exact: true }).waitFor();
    checks.push(`${sample.id}: 快松手、注音投影、正反跨三段及行列间松手、独立标点、真实连续手柄交叉、字符调整、补充pointerup事件、字号重排、跨页收录、标记方向与CFI回跳`);
  }
  await app.close(); app = null;
  await launch();
  for (const item of saved) {
    currentCase = item;
    await openBookFromShelf(page, item.title);
    const source = await sourceAndGlyphs();
    assert.equal(source.mode, item.mode);
    assert.equal(Math.min(...source.glyphs.map(glyph => glyph.start)), item.visibleStart, '重启续读应恢复同一实际原文位置');
    const found = (await page.evaluate(id => window.readerApi.listEntries(id), item.bookId)).flatMap(entry => entry.occurrences).find(value => value.id === item.occurrence.id);
    assert.deepEqual(found, { ...item.occurrence, status: found.status }, '重启保留原选文、CFI和UTF-16偏移；任务状态可按无密钥规则更新');
    await page.getByRole('button', { name: '返回书架', exact: true }).click();
    await page.getByRole('heading', { name: '书架', exact: true }).waitFor();
    checks.push(`${item.id}: 重启后原书横竖排、实际续读位置及收录CFI保持`);
  }
  assert.deepEqual(errors, []);
  await writeFile(join(artifacts, 'japanese-layout-selection-result.json'), JSON.stringify(report(true), null, 2));
  console.log(JSON.stringify({ passed: true, checks, errors }, null, 2));
} catch (error) {
  console.error(error);
  if (page) measurements.push({ stage: 'failure-layout', frames: await page.locator('iframe').evaluateAll(frames => frames.map(frame => {
    const doc = frame.contentDocument;
    return { frame: frame.getAttribute('style'), frameRect: frame.getBoundingClientRect().toJSON(), parent: frame.parentElement?.getAttribute('style'),
      elements: doc ? ['html', 'body', '#wrapper', '#probe'].map(selector => {
        const element = doc.querySelector(selector); if (!element) return null;
        const style = doc.defaultView.getComputedStyle(element);
        return { selector, style: element.getAttribute('style'), rect: element.getBoundingClientRect().toJSON(), mode: style.writingMode, fontSize: style.fontSize };
      }) : [] };
  })).catch(() => []) });
  if (page) await page.screenshot({ path: join(artifacts, 'japanese-layout-selection-failure.png'), animations: 'disabled' }).catch(() => {});
  await writeFile(join(artifacts, 'japanese-layout-selection-result.json'), JSON.stringify(report(false, error), null, 2));
  process.exitCode = 1;
} finally { if (app) await app.close(); }
