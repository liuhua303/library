import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright';
import JSZip from 'jszip';

const executablePath = [
  process.env.READER_TEST_CHROMIUM, chromium.executablePath(),
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/chromium', '/usr/bin/google-chrome',
].find((path): path is string => Boolean(path && existsSync(path)));

let browser: Browser;
let bundle: string;

async function fixture(mode: string, host = 'body', direction = 'ltr', secondChapter = false, imagesOnly = false): Promise<number[]> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file('META-INF/container.xml', '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file('book.opf', `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">reader-layout-test</dc:identifier><dc:title>Layout fixture</dc:title><dc:language>ja</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="c" href="chapter.xhtml" media-type="application/xhtml+xml"/>${secondChapter ? '<item id="c2" href="second.xhtml" media-type="application/xhtml+xml"/>' : ''}</manifest><spine page-progression-direction="rtl"><itemref idref="c"/>${secondChapter ? '<itemref idref="c2"/>' : ''}</spine></package>`);
  zip.file('nav.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol><li><a href="chapter.xhtml">Chapter</a></li></ol></nav></body></html>');
  const prose = '彼女は静かな町から届いた手紙を読んでいた。窓の外には広い庭と青い空が見えている。'.repeat(6);
  const html = (writing: string, owner: string, dir: string) => `<html xmlns="http://www.w3.org/1999/xhtml" lang="ja"><head><title>Chapter</title><style>html{${owner === 'html' ? `writing-mode:${writing};direction:${dir}` : ''}}body{margin:0;font:20px serif;line-height:1.5;${owner === 'body' ? `writing-mode:${writing};direction:${dir}` : ''}}#flow{${owner === 'wrapper' ? `writing-mode:${writing};direction:${dir}` : ''}}p{margin:0;text-indent:1em}rt{font-size:.5em}.island{writing-mode:horizontal-tb;display:inline-block}</style></head><body><div id="outer"><div id="flow">${Array.from({ length: 14 }, (_, index) => `<p id="p${index}">記録${index}。${index === 0 ? '<ruby>図書館<rt>としょかん</rt></ruby><span class="island">Reader 2026</span><span dir="rtl" style="unicode-bidi:isolate">ABC</span>' : ''}${prose}</p>`).join('')}</div></div></body></html>`;
  zip.file('chapter.xhtml', imagesOnly
    ? '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Illustrations</title><style>body{margin:0}p{margin:0;break-after:column}svg{display:block;width:200px;height:400px}</style></head><body><p><svg xmlns="http://www.w3.org/2000/svg" id="first-image" viewBox="0 0 200 400"><rect width="200" height="400" fill="blue"/></svg></p><p><svg xmlns="http://www.w3.org/2000/svg" id="second-image" viewBox="0 0 200 400"><rect width="200" height="400" fill="red"/></svg></p></body></html>'
    : html(mode, host, direction));
  if (secondChapter) zip.file('second.xhtml', html('vertical-lr', 'wrapper', 'ltr'));
  return [...await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })];
}

async function openFixture(mode: string, host = 'body', direction = 'ltr', secondChapter = false, imagesOnly = false): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 900, height: 1000 } });
  await page.setContent('<html><head><style>html,body{margin:0}#host{width:640px;height:840px}</style></head><body><div id="host"></div></body></html>');
  await page.addScriptTag({ content: bundle });
  await page.evaluate(async bytes => {
    const { ePub, ReaderManager, ReaderIframeView } = (window as any).readerLayoutProbe;
    const book = ePub(new Uint8Array(bytes).buffer);
    await book.ready;
    const rendition = book.renderTo(document.querySelector('#host'), { width: 640, height: 840, spread: 'none', minSpreadWidth: 99999, flow: 'paginated', gap: 48, manager: ReaderManager, view: ReaderIframeView });
    (window as any).probeBook = book;
    (window as any).probeRendition = rendition;
    await rendition.display();
    await new Promise(done => setTimeout(done, 100));
  }, await fixture(mode, host, direction, secondChapter, imagesOnly));
  return page;
}

async function snapshot(page: Page) {
  return page.evaluate(() => {
    const rendition = (window as any).probeRendition;
    const view = rendition.manager.views.first();
    const state = view.readerLayout;
    const doc = view.contents.document;
    const location = rendition.currentLocation();
    return {
      mode: state.writingMode, root: state.flowRoot.id || state.flowRoot.tagName,
      metrics: state.metrics, location,
      htmlDirection: doc.defaultView.getComputedStyle(doc.documentElement).direction,
      bodyDirection: doc.defaultView.getComputedStyle(doc.body).direction,
      rootDirection: doc.defaultView.getComputedStyle(state.flowRoot).direction,
      authorFlowDirection: doc.defaultView.getComputedStyle(doc.querySelector('#flow')).direction,
      localDirection: doc.defaultView.getComputedStyle(doc.querySelector('[dir="rtl"]')).direction,
      localBidi: doc.defaultView.getComputedStyle(doc.querySelector('[dir="rtl"]')).unicodeBidi,
      localMode: doc.defaultView.getComputedStyle(doc.querySelector('.island')).writingMode,
      delta: rendition.manager.layout.delta,
      currentText: view.contents.range(location.start.cfi).startContainer.textContent,
    };
  });
}

async function cfiIsVisible(page: Page, cfi?: string): Promise<boolean> {
  return page.evaluate(target => {
    const rendition = (window as any).probeRendition;
    const view = rendition.manager.views.first();
    const range = view.contents.range(target || rendition.currentLocation().start.cfi);
    const node = range.startContainer as Text;
    if (node.nodeType !== Node.TEXT_NODE || !node.length) return false;
    const part = new Intl.Segmenter('ja', { granularity: 'grapheme' }).segment(node.data).containing(Math.min(range.startOffset, node.length - 1))!;
    const glyph = node.ownerDocument.createRange();
    glyph.setStart(node, part.index); glyph.setEnd(node, part.index + part.segment.length);
    const rect = glyph.getClientRects()[0];
    if (!rect) return false;
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const frame = view.iframe.getBoundingClientRect();
    const hit = node.ownerDocument.elementFromPoint(x, y);
    // A Range can still report rectangles for a clipped nested column. Both
    // document hit testing and the actual outer viewport must reach its glyph.
    return Boolean(hit?.contains(node) && document.elementFromPoint(frame.left + x, frame.top + y) === view.iframe);
  }, cfi);
}

describe.skipIf(!executablePath)('reader layout adapter in isolated Chromium', () => {
  beforeAll(async () => {
    const output = await build({
      stdin: { contents: "import ePub from 'epubjs'; import * as adapter from './src/renderer/reader/layout.ts'; window.readerLayoutProbe={ePub,...adapter};", resolveDir: process.cwd() },
      bundle: true, write: false, platform: 'browser', format: 'iife',
    });
    bundle = output.outputFiles[0]!.text;
    browser = await chromium.launch({ executablePath, headless: true });
  }, 30000);

  afterAll(async () => { await browser?.close(); });

  it.each([
    ['horizontal-tb', 'body'], ['vertical-rl', 'html'], ['vertical-rl', 'body'],
    ['vertical-rl', 'wrapper'], ['vertical-lr', 'body'], ['vertical-lr', 'wrapper'],
  ])('preserves authored %s on %s and uses the physical page extent', async (mode, host) => {
    const page = await openFixture(mode, host);
    try {
      const start = await snapshot(page);
      expect(start.mode).toBe(mode);
      expect(start.htmlDirection).toBe('ltr');
      expect(start.bodyDirection).toBe('ltr');
      expect(start.rootDirection).toBe('ltr');
      expect(start.localDirection).toBe('rtl');
      expect(start.localBidi).toBe('isolate');
      expect(start.localMode).toBe('horizontal-tb');
      expect(start.metrics.pageCount).toBeGreaterThan(2);
      expect(start.location.start.displayed.page).toBe(1);
      expect(start.metrics.step).toBe(mode === 'horizontal-tb' ? 640 : 840);
      expect(await cfiIsVisible(page)).toBe(true);
      await page.evaluate(async () => { await (window as any).probeRendition.next(); });
      const next = await snapshot(page);
      expect(next.location.start.displayed.page).toBe(2);
      expect(next.location.start.cfi).not.toBe(start.location.start.cfi);
      expect(await cfiIsVisible(page)).toBe(true);
      await page.evaluate(async () => { await (window as any).probeRendition.prev(); });
      expect((await snapshot(page)).location.start.cfi).toBe(start.location.start.cfi);
    } finally { await page.close(); }
  });

  it.each(['html', 'body', 'wrapper'].flatMap(host => ['horizontal-tb', 'vertical-rl', 'vertical-lr'].map(mode => [mode, host])))('normalizes authored RTL %s on %s without rewriting CSS direction', async (mode, host) => {
    const page = await openFixture(mode, host, 'rtl');
    try {
      const initial = await snapshot(page);
      expect(initial.rootDirection).toBe(host === 'wrapper' && mode === 'horizontal-tb' ? 'ltr' : 'rtl');
      expect(initial.authorFlowDirection).toBe('rtl');
      expect(initial.htmlDirection).toBe(host === 'html' ? 'rtl' : 'ltr');
      expect(initial.metrics.pageCount).toBeGreaterThan(2);
      expect(initial.location.start.displayed.page).toBe(1);
      await page.evaluate(async () => { await (window as any).probeRendition.next(); });
      expect((await snapshot(page)).location.start.displayed.page).toBe(2);
      expect(await cfiIsVisible(page)).toBe(true);
      await page.evaluate(async () => { await (window as any).probeRendition.prev(); });
      expect((await snapshot(page)).location.start.cfi).toBe(initial.location.start.cfi);
      for (let index = 1; index < initial.metrics.pageCount; index++) {
        await page.evaluate(async () => { await (window as any).probeRendition.next(); });
        expect((await snapshot(page)).location.start.displayed.page).toBe(index + 1);
        expect(await cfiIsVisible(page)).toBe(true);
      }
      await page.evaluate(async cfi => { await (window as any).probeRendition.display(cfi); }, initial.location.start.cfi);
      expect((await snapshot(page)).location.start.displayed.page).toBe(1);
    } finally { await page.close(); }
  });

  it('restores a vertical CFI after font and viewport reflow and changes chapter axis', async () => {
    const page = await openFixture('vertical-rl', 'wrapper', 'ltr', true);
    try {
      await page.evaluate(async () => { await (window as any).probeRendition.next(); await (window as any).probeRendition.next(); });
      const before = await snapshot(page);
      await page.evaluate(async cfi => {
        const rendition = (window as any).probeRendition;
        rendition.themes.fontSize('24px');
        await rendition.display(cfi);
        await new Promise(done => setTimeout(done, 150));
      }, before.location.start.cfi);
      const afterFont = await snapshot(page);
      expect(afterFont.metrics.axis).toBe('vertical');
      expect(afterFont.metrics.step).toBe(840);
      expect(await cfiIsVisible(page, before.location.start.cfi)).toBe(true);
      await page.evaluate(async cfi => {
        const rendition = (window as any).probeRendition;
        const resized = new Promise(resolve => rendition.once('resized', resolve));
        rendition.resize(600, 760, cfi);
        await resized;
        await rendition.display(cfi);
      }, before.location.start.cfi);
      const resized = await snapshot(page);
      expect(resized.metrics.step).toBe(760);
      expect(resized.delta).toBe(760);
      expect(await cfiIsVisible(page, before.location.start.cfi)).toBe(true);
      await page.evaluate(async () => { await (window as any).probeRendition.display('second.xhtml'); });
      const second = await snapshot(page);
      expect(second.mode).toBe('vertical-lr');
      expect(second.location.start.index).toBe(1);
      expect(second.location.start.displayed.page).toBe(1);
      expect(await cfiIsVisible(page)).toBe(true);
    } finally { await page.close(); }
  });

  it('moves between horizontal and vertical chapters in both directions', async () => {
    const page = await openFixture('horizontal-tb', 'body', 'ltr', true);
    try {
      await page.evaluate(async () => { await (window as any).probeRendition.display('second.xhtml'); });
      expect((await snapshot(page)).metrics.axis).toBe('vertical');
      expect(await cfiIsVisible(page)).toBe(true);
      await page.evaluate(async () => { await (window as any).probeRendition.prev(); });
      const previous = await snapshot(page);
      expect(previous.metrics.axis).toBe('horizontal');
      expect(previous.location.start.displayed.page).toBe(previous.metrics.pageCount);
      expect(await cfiIsVisible(page)).toBe(true);
      await page.evaluate(async () => { await (window as any).probeRendition.next(); });
      expect((await snapshot(page)).location.start.index).toBe(1);
      expect((await snapshot(page)).location.start.displayed.page).toBe(1);
    } finally { await page.close(); }
  });

  it('keeps image-only pages reachable and restores their DOM CFIs', async () => {
    const page = await openFixture('horizontal-tb', 'body', 'ltr', false, true);
    try {
      const second = await page.evaluate(async () => {
        const rendition = (window as any).probeRendition;
        const first = rendition.currentLocation();
        await rendition.next();
        const next = rendition.currentLocation();
        const view = rendition.manager.views.first();
        const rect = view.contents.document.querySelector('#second-image').getBoundingClientRect();
        const frame = view.iframe.getBoundingClientRect();
        return { total: first.start.displayed.total, page: next.start.displayed.page, cfi: next.start.cfi,
          firstCfi: first.start.cfi, visible: document.elementFromPoint(frame.left + rect.left + 20, frame.top + rect.top + 20) === view.iframe };
      });
      expect(second.total).toBe(2); expect(second.page).toBe(2);
      expect(second.cfi).not.toBe(second.firstCfi); expect(second.visible).toBe(true);
      const restored = await page.evaluate(async cfi => {
        const rendition = (window as any).probeRendition;
        await rendition.prev(); await rendition.display(cfi);
        const view = rendition.manager.views.first();
        const target = view.contents.range(cfi);
        return { page: rendition.currentLocation().start.displayed.page,
          targetElement: target?.startContainer.nodeName, offset: target?.startOffset,
          position: view.locationOf(cfi), cfi };
      }, second.cfi);
      expect(restored, JSON.stringify(restored)).toMatchObject({ page: 2 });
    } finally { await page.close(); }
  });
});
