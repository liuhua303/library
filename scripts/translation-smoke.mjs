import { _electron as electron } from 'playwright';
import electronPath from 'electron';
import JSZip from 'jszip';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { packageExecutablePath } from './package-paths.mjs';
import { closeNotebook, importAndOpenBook, openBookFromShelf, openNotebook } from './reader-test-ui.mjs';

// All prose, translations, credentials and books in this check are synthetic.
const samples = [
  {
    language: 'en', title: 'Complete English passage',
    paragraphs: ['On Monday, Mara opened the blue notebook.', 'On Tuesday, she planted three apple trees.', 'On Wednesday, she watched the red boat leave.'],
    translations: ['星期一，玛拉打开了蓝色笔记本。', '星期二，她种下了三棵苹果树。', '星期三，她看着红色小船离开。'],
  },
  {
    language: 'ja', title: '日文多段翻译测试',
    paragraphs: ['月曜日、真理は青いノートを開きました。', '火曜日、彼女はリンゴの木を三本植えました。', '水曜日、彼女は赤い船が出ていくのを見ました。'],
    translations: ['星期一，真理打开了蓝色笔记本。', '星期二，她种下了三棵苹果树。', '星期三，她看着红色小船离开。'],
  },
];
const artifacts = resolve('artifacts');
await mkdir(artifacts, { recursive: true });
const temporary = await mkdtemp(join(tmpdir(), 'yuejian-translation-'));
const userData = join(temporary, 'data');
const input = process.env.APP_EXECUTABLE_PATH || process.argv[2];
const executablePath = input ? packageExecutablePath(input) : electronPath;
const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const env = { ...process.env, APP_TEST_MODE: '1', READER_USER_DATA: userData };
delete env.ELECTRON_RUN_AS_NODE;
delete env.ELECTRON_RENDERER_URL;
const checks = [], errors = [], requests = [], measurements = [], saved = [];
const startedAt = new Date().toISOString();
let app, page, runtime;
const step = value => console.log('translation-smoke: ' + value);
const escapeXml = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function createBook(sample) {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file('OEBPS/package.opf', `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="book-id">yuejian-complete-translation-${sample.language}</dc:identifier><dc:title>${escapeXml(sample.title)}</dc:title><dc:creator>Yuejian self-authored test fixture</dc:creator><dc:language>${sample.language}</dc:language><meta property="dcterms:modified">2026-11-28T00:00:00Z</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>`);
  zip.file('OEBPS/nav.xhtml', `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol><li><a href="chapter.xhtml">${escapeXml(sample.title)}</a></li></ol></nav></body></html>`);
  const paragraphs = sample.paragraphs.map((text, index) => {
    const markup = sample.language === 'ja' && index === 0
      ? escapeXml(text).replace('月曜日', '<ruby>月曜日<rt>げつようび</rt></ruby>')
      : sample.language === 'en' && index === 0
        ? escapeXml(text).replace('blue notebook', '<em>blue notebook</em>') : escapeXml(text);
    return `<p id="paragraph-${index + 1}">${markup}</p>`;
  }).join(''); // No formatting whitespace: DOM blocks must preserve paragraph boundaries.
  zip.file('OEBPS/chapter.xhtml', `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${sample.language}" lang="${sample.language}"><head><title>${escapeXml(sample.title)}</title><style>body{margin:0;padding:20px 30px;writing-mode:horizontal-tb}h1{font-size:1.2em;font-weight:normal}p{margin:0 0 1em}rt{font-size:.5em}</style></head><body><h1>${escapeXml(sample.title)}</h1>${paragraphs}</body></html>`);
  const path = join(temporary, sample.language + '.epub');
  await writeFile(path, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  return path;
}

async function waitFor(check, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise(done => setTimeout(done, 50));
  }
  throw new Error('多段翻译检查等待超时');
}

async function launch() {
  app = await electron.launch({ executablePath, args: input ? [] : ['app/main.cjs'], env, timeout: 30000 });
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), userData, '必须隔离真实用户数据');
  runtime = await app.evaluate(({ app }) => ({ version: app.getVersion(), platform: process.platform, arch: process.arch }));
  if (input) assert.equal(runtime.version, metadata.version);
  page = await app.firstWindow();
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.message));
  await page.getByRole('heading', { name: '书架', exact: true }).waitFor();
  assert.equal((await page.evaluate(() => window.readerApi.getSettings())).hasApiKey, false, '不得读取或保留真实密钥');
}

async function occurrences(bookId) {
  return (await page.evaluate(id => window.readerApi.listEntries(id), bookId)).flatMap(entry => entry.occurrences);
}

async function readingFrame() {
  return waitFor(async () => {
    for (const frame of page.frames().filter(item => item !== page.mainFrame())) {
      if (await frame.locator('#paragraph-3').count().catch(() => 0)) return frame;
    }
    return null;
  });
}

// DOM Range supplies glyph geometry; real pointer events then create the draft.
// No collection IPC or synthetic React state bypasses the reader selection path.
async function selectAllParagraphs(sample) {
  const frame = await readingFrame();
  const positions = await frame.evaluate(() => {
    const prose = element => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      const nodes = [];
      let node;
      while ((node = walker.nextNode())) if (!node.parentElement?.closest('rt,rp')) nodes.push(node);
      return nodes;
    };
    const first = prose(document.querySelector('#paragraph-1'))[0];
    const last = prose(document.querySelector('#paragraph-3')).at(-1);
    const a = document.createRange(), b = document.createRange();
    a.setStart(first, 0); a.setEnd(first, 1);
    b.setStart(last, last.length - 1); b.setEnd(last, last.length);
    const left = a.getBoundingClientRect(), right = b.getBoundingClientRect();
    for (const rect of [left, right]) {
      if (rect.width <= 0 || rect.left < 0 || rect.right > innerWidth || rect.top < 0 || rect.bottom > innerHeight) throw new Error('测试文字必须完整显示于当前页');
    }
    return { start: { x: left.left + .25, y: left.top + left.height / 2 }, end: { x: right.right - .25, y: right.top + right.height / 2 } };
  });
  const box = await (await frame.frameElement()).boundingBox();
  assert.ok(box);
  await page.mouse.move(box.x + positions.start.x, box.y + positions.start.y);
  await page.mouse.down();
  const moving = page.mouse.move(box.x + positions.end.x, box.y + positions.end.y);
  await new Promise(done => setTimeout(done, 120));
  await page.mouse.up();
  await moving;
  await page.locator('.reader-selection-summary').waitFor();
  assert.equal(await page.locator('.reader-selection-summary > span').getAttribute('title'), sample.paragraphs.join(''));
}

async function installMock() {
  await app.evaluate((_electron, definitions) => {
    globalThis.__translationOriginalFetch = globalThis.fetch;
    globalThis.__translationRequests = [];
    globalThis.__translationComplete = false;
    globalThis.fetch = async (url, init) => {
      if (String(url) !== 'https://api.deepseek.com/chat/completions') throw new Error('测试禁止外部网络请求：' + String(url));
      const body = JSON.parse(init.body);
      const source = JSON.parse(body.messages.find(message => message.role === 'user').content);
      const language = source.sourceLanguage ?? 'en';
      const sample = definitions.find(item => item.language === language);
      if (!sample) throw new Error('未知测试语言');
      globalThis.__translationRequests.push({ ...source, max_tokens: body.max_tokens, complete: globalThis.__translationComplete });
      const value = globalThis.__translationComplete
        ? { kind: 'sentence', translations: source.translationSegments.map(segment => ({
          id: segment.id, sourceText: segment.sourceText,
          meaningZh: sample.translations[sample.paragraphs.indexOf(segment.sourceText)] ?? '测试源文不匹配',
        })) }
        : { kind: 'sentence', targetText: sample.paragraphs[0], meaningZh: sample.translations[0] };
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
  }, samples);
  await page.evaluate(() => window.readerApi.saveSettings({ apiKey: 'sk-translation-synthetic-test-only' }));
}

async function show(item) {
  await openNotebook(page);
  const entry = (await page.evaluate(id => window.readerApi.listEntries(id), item.bookId)).find(entry => entry.occurrences.some(value => value.id === item.id));
  assert.ok(entry);
  const heading = page.getByTestId('entry-' + entry.id).locator('.entry-heading');
  if (await heading.getAttribute('aria-expanded') !== 'true') await heading.click();
  const card = page.getByTestId('occurrence-' + item.id);
  await card.waitFor();
  return card;
}

async function checkTranslation(item, sample) {
  assert.equal(item.analysis.targetText, sample.paragraphs.join(''));
  assert.equal(item.analysis.meaningZh, sample.translations.join('\n\n'));
  const card = await show(item);
  const display = await card.locator('.meaning-zh').evaluate(element => ({ text: element.textContent, whiteSpace: getComputedStyle(element).whiteSpace, height: element.getBoundingClientRect().height, lineHeight: parseFloat(getComputedStyle(element).lineHeight) }));
  assert.equal(display.text, item.analysis.meaningZh);
  assert.equal(display.whiteSpace, 'pre-wrap', '译文必须保留分段');
  assert.ok(display.height >= display.lineHeight * 5 - 1, '三个译文段落及空行应实际排版');
  measurements.push({ language: sample.language, ...display });
  await page.screenshot({ path: join(artifacts, `translation-${sample.language}.png`), animations: 'disabled' });
  await card.getByRole('button', { name: '返回原文', exact: true }).click();
  await page.getByTestId('vocabulary-sidebar').waitFor({ state: 'hidden' });
  await page.locator('.reader-focus-rect').first().waitFor({ state: 'attached' });
  await page.locator(`[data-testid="reader-mark"][data-occurrence-id="${item.id}"]`).first().waitFor();
}

const report = (passed, error) => ({ passed, version: metadata.version, runtime, mode: input ? 'packaged' : 'development-build', executablePath, startedAt, recordedAt: new Date().toISOString(), timeZone: 'Asia/Shanghai', userData, checks, requests, measurements, errors, ...(error ? { error: String(error) } : {}) });
try {
  await launch();
  await installMock();
  for (const sample of samples) {
    step(sample.language + ' 三段真实拖选与漏译拒绝');
    if (saved.length) {
      await closeNotebook(page);
      await page.getByRole('button', { name: '返回书架', exact: true }).click();
      await page.getByRole('heading', { name: '书架', exact: true }).waitFor();
    }
    await app.evaluate(() => { globalThis.__translationComplete = false; });
    await importAndOpenBook(app, page, await createBook(sample), sample.title);
    const book = (await page.evaluate(() => window.readerApi.listBooks())).find(item => item.title === sample.title);
    assert.equal(book.language, sample.language);
    await selectAllParagraphs(sample);
    assert.equal((await occurrences(book.id)).length, 0, '拖选确认前不得收录');
    await page.locator('.reader-selection-summary').getByRole('button', { name: '收录', exact: true }).click();
    const failed = await waitFor(async () => (await occurrences(book.id)).find(item => item.status === 'failed'));
    assert.equal(failed.kind, 'sentence');
    assert.equal(failed.selectedText, sample.paragraphs.join(''));
    assert.deepEqual(failed.paragraphBreaks, [sample.paragraphs[0].length, sample.paragraphs[0].length + sample.paragraphs[1].length]);
    assert.equal(failed.analysis, null, '只有首段译文不得记为完成');
    const attempts = await app.evaluate((_electron, language) => globalThis.__translationRequests.filter(item => (item.sourceLanguage ?? 'en') === language), sample.language);
    assert.equal(attempts.length, 3, '漏译应按既有技术重试次数停止');
    for (const request of attempts) {
      assert.equal(request.selection, sample.paragraphs.join(''));
      assert.deepEqual(request.translationSegments, sample.paragraphs.map((sourceText, index) => ({ id: index + 1, sourceText })));
      assert.equal(request.kind, 'sentence');
    }
    checks.push(`${sample.language} 相邻三个段落无源码空白时，真实拖选收录保留全文及段落边界；三次首段-only响应被拒绝`);

    step(sample.language + ' 手动重试、完整译文与原文回跳');
    const card = await show(failed);
    await app.evaluate(() => { globalThis.__translationComplete = true; });
    await card.getByRole('button', { name: '重新解析', exact: true }).click();
    const completed = await waitFor(async () => (await occurrences(book.id)).find(item => item.id === failed.id && item.status === 'completed'));
    assert.equal((await occurrences(book.id)).length, 1, '重试不得重复收录');
    assert.equal(completed.collectedAt, failed.collectedAt);
    assert.deepEqual(completed.paragraphBreaks, failed.paragraphBreaks);
    await checkTranslation(completed, sample);
    saved.push({ sample, bookId: book.id, occurrence: completed });
    checks.push(`${sample.language} 手动重试同一记录后，一次完整回答生成全部三段中文，分段显示并可返回原文`);
  }
  await page.evaluate(() => window.readerApi.saveSettings({ apiKey: '' }));
  requests.push(...await app.evaluate(() => globalThis.__translationRequests));
  for (const sample of samples) {
    const languageRequests = requests.filter(item => (item.sourceLanguage ?? 'en') === sample.language);
    assert.equal(languageRequests.length, 4, '每种语言应有三次失败重试和一次完整解析');
    assert.equal(languageRequests.filter(item => item.complete).length, 1, '成功解析应只使用一次完整请求');
  }
  await closeNotebook(page);
  await page.getByRole('button', { name: '返回书架', exact: true }).click();
  await page.getByRole('heading', { name: '书架', exact: true }).waitFor();
  await app.close(); app = null;
  await launch();
  for (const item of saved) {
    step(item.sample.language + ' 重启恢复');
    const found = (await occurrences(item.bookId)).find(value => value.id === item.occurrence.id);
    assert.deepEqual(found, item.occurrence, '重启应保留完整选文、段落边界、锚点和译文');
    await openBookFromShelf(page, item.sample.title);
    await checkTranslation(found, item.sample);
    await page.getByRole('button', { name: '返回书架', exact: true }).click();
    await page.getByRole('heading', { name: '书架', exact: true }).waitFor();
  }
  checks.push('英日三段原文、UTF-16 段落边界和完整译文重启后保留，无自动重译或额外请求');
  assert.deepEqual(errors, [], '不得出现渲染器异常');
  assert.equal(await page.locator('.app-error').count(), 0);
  await writeFile(join(artifacts, 'translation-result.json'), JSON.stringify(report(true), null, 2));
  console.log(JSON.stringify({ passed: true, runtime, checks, errors }, null, 2));
} catch (error) {
  console.error(error);
  if (app) requests.push(...await app.evaluate(() => globalThis.__translationRequests ?? []).catch(() => []));
  if (page) {
    await page.screenshot({ path: join(artifacts, 'translation-failure.png'), animations: 'disabled' }).catch(() => {});
    console.error((await page.locator('body').innerText().catch(() => '')).slice(0, 3000));
  }
  await writeFile(join(artifacts, 'translation-result.json'), JSON.stringify(report(false, error), null, 2));
  process.exitCode = 1;
} finally { if (app) await app.close(); }
