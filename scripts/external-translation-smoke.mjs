import { _electron as electron } from 'playwright';
import electronPath from 'electron';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Source-only UI integration: the real N-API wrapper uses an authored fixture
// platform. No external document, OS clipboard, real keychain or API is touched.
const artifacts = resolve('artifacts');
await mkdir(artifacts, { recursive: true });
const temporary = await mkdtemp(join(tmpdir(), 'yuejian-external-translation-'));
const userData = join(temporary, 'data');
const env = { ...process.env, APP_TEST_MODE: '1', SELECTION_TEST_FIXTURE: '1', READER_USER_DATA: userData };
delete env.ELECTRON_RUN_AS_NODE;
delete env.ELECTRON_RENDERER_URL;
const checks = [], errors = [];
const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
let app, page;
const resultPath = join(artifacts, 'external-translation-result.json');
const step = name => { checks.push(name); console.log('external-translation-smoke: ' + name); };

async function launch() {
  app = await electron.launch({ executablePath: electronPath, args: ['app/main.cjs'], env, timeout: 30000 });
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), userData);
  page = await app.firstWindow();
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => errors.push(error.message));
  await page.getByRole('heading', { name: '书架', exact: true }).waitFor();
}

async function trigger() {
  const created = app.waitForEvent('window');
  await app.evaluate(() => globalThis.__externalTrigger());
  const popup = await created;
  popup.setDefaultTimeout(15000);
  popup.on('pageerror', error => errors.push(error.message));
  await popup.getByRole('main', { name: '划词翻译', exact: true }).waitFor();
  return popup;
}

try {
  await launch();
  const initial = await page.evaluate(() => window.readerApi.getSettings());
  assert.equal(initial.hasApiKey, false);
  assert.equal(initial.externalTranslation.nativeAvailable, true);
  assert.equal(initial.externalTranslation.enabled, false);
  step('isolated-empty-library-feature-default-off');
  await app.evaluate(({ globalShortcut, clipboard, safeStorage }) => {
    globalThis.__externalRequests = [];
    globalThis.__externalCopied = [];
    globalThis.__externalHold = false;
    globalShortcut.register = (_shortcut, handler) => { globalThis.__externalTrigger = handler; return true; };
    clipboard.writeText = async text => { globalThis.__externalCopied.push(text); };
    safeStorage.isAsyncEncryptionAvailable = async () => true;
    safeStorage.encryptStringAsync = async value => Buffer.from(value, 'utf8');
    safeStorage.decryptStringAsync = async bytes => ({ result: bytes.toString('utf8'), shouldReEncrypt: false });
    globalThis.fetch = async (url, init) => {
      assertSyntheticUrl(url);
      const body = JSON.parse(init.body);
      const input = JSON.parse(body.messages.find(message => message.role === 'user').content);
      const hold = globalThis.__externalHold;
      const meaning = hold ? '旧结果不应出现。' : '完整的新译文。';
      globalThis.__externalRequests.push({ input, maxTokens: body.max_tokens });
      if (hold) await new Promise(done => { globalThis.__externalRelease = done; });
      const output = input.translationSegments
        ? { kind: 'sentence', translations: input.translationSegments.map(unit => ({ ...unit, meaningZh: meaning })) }
        : { kind: 'sentence', targetText: input.selection, meaningZh: meaning };
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }] }), { status: 200 });
    };
    function assertSyntheticUrl(url) { if (String(url) !== 'https://api.deepseek.com/chat/completions') throw new Error('Unexpected request in isolated test'); }
  });
  await page.evaluate(() => window.readerApi.saveSettings({ apiKey: 'synthetic-external-key', model: 'synthetic-external-model' }));
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await page.getByLabel('划词翻译', { exact: true }).check();
  await page.getByLabel('快捷键', { exact: true }).fill('Ctrl+Alt+Shift+F12');
  await page.getByRole('button', { name: '保存设置', exact: true }).click();
  await page.getByRole('status').filter({ hasText: '已保存' }).waitFor();
  assert.equal((await page.evaluate(() => window.readerApi.getSettings())).externalTranslation.enabled, true);
  await page.screenshot({ path: join(artifacts, 'external-translation-settings.png') });
  await page.getByRole('button', { name: '关闭设置', exact: true }).click();
  step('settings-save-native-fixture-and-custom-shortcut');

  let popup = await trigger();
  await popup.locator('.instant-translation-result').waitFor();
  const state = await popup.evaluate(() => window.instantTranslationApi.getState());
  assert.equal(state.sourceText, 'English\n日本語😀');
  assert.equal(state.translatedText, '完整的新译文。\n\n完整的新译文。');
  assert.equal(await popup.evaluate(() => typeof window.readerApi), 'undefined');
  assert.equal(await popup.locator('.instant-translation-result').evaluate(node => getComputedStyle(node).whiteSpace), 'pre-wrap');
  await popup.getByRole('button', { name: '复制译文', exact: true }).click();
  await popup.getByRole('button', { name: '已复制', exact: true }).waitFor();
  assert.deepEqual(await app.evaluate(() => globalThis.__externalCopied), [state.translatedText]);
  assert.deepEqual(await page.evaluate(() => window.readerApi.listBooks()), []);
  await popup.screenshot({ path: join(artifacts, 'external-translation-popup.png') });
  assert.equal(popup.isClosed(), false);
  await Promise.all([popup.waitForEvent('close'), popup.keyboard.press('Escape').catch(error => { if (!popup.isClosed()) throw error; })]);
  step('complete-two-paragraph-unicode-translation-copy-isolated-ipc-no-collection');

  await app.evaluate(() => { globalThis.__externalHold = true; });
  const obsolete = await trigger();
  await obsolete.getByText('正在翻译', { exact: true }).waitFor();
  await app.evaluate(() => { globalThis.__externalHold = false; });
  popup = await trigger();
  await popup.locator('.instant-translation-result').waitFor();
  await app.evaluate(() => globalThis.__externalRelease());
  await popup.waitForFunction(() => document.querySelector('.instant-translation-result')?.textContent === '完整的新译文。\n\n完整的新译文。');
  assert.equal((await popup.evaluate(() => window.instantTranslationApi.getState())).status, 'success');
  await Promise.all([popup.waitForEvent('close'), popup.getByRole('button', { name: '关闭翻译', exact: true }).click().catch(error => { if (!popup.isClosed()) throw error; })]);
  step('repeated-shortcut-cancels-obsolete-model-response');

  const mainClosed = page.waitForEvent('close');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(window => !window.webContents.getURL().includes('view=translation')).close());
  await mainClosed;
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 0);
  popup = await trigger();
  await popup.locator('.instant-translation-result').waitFor();
  await Promise.all([popup.waitForEvent('close'), popup.getByRole('button', { name: '关闭翻译', exact: true }).click().catch(error => { if (!popup.isClosed()) throw error; })]);
  const reopened = app.waitForEvent('window');
  await app.evaluate(({ app }) => app.emit('activate'));
  page = await reopened;
  await page.getByRole('heading', { name: '书架', exact: true }).waitFor();
  assert.equal((await page.evaluate(() => window.readerApi.getSettings())).externalTranslation.enabled, true);
  step('close-main-save-background-translation-and-reopen');
  await app.close(); app = undefined;

  await launch();
  const restored = await page.evaluate(() => window.readerApi.getSettings());
  assert.equal(restored.externalTranslation.enabled, true);
  assert.equal(restored.externalTranslation.shortcut, 'Ctrl+Alt+Shift+F12');
  await page.evaluate(() => window.readerApi.saveExternalTranslation({ enabled: false, shortcut: 'Ctrl+Alt+Shift+F12' }));
  assert.equal((await page.evaluate(() => window.readerApi.getSettings())).externalTranslation.enabled, false);
  step('restart-persists-preferences-and-disable');
  assert.deepEqual(errors, []);
  await writeFile(resultPath, JSON.stringify({ version: metadata.version, platform: process.platform, arch: process.arch, completedAt: new Date().toISOString(), checks, rendererErrors: errors, capture: 'authored-native-fixture', model: 'stub', systemClipboard: 'untouched', realExternalApps: 'not-verified' }, null, 2) + '\n');
} catch (error) {
  if (page && !page.isClosed()) await page.screenshot({ path: join(artifacts, 'external-translation-failure.png') }).catch(() => {});
  await writeFile(resultPath, JSON.stringify({ version: metadata.version, checks, rendererErrors: errors, error: String(error) }, null, 2) + '\n');
  throw error;
} finally { if (app) await app.close().catch(() => {}); }
