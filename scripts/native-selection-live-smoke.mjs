import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// This is a real Windows UIA integration test, not selection_fixture.node. The
// two explicit native flags disable Copy even if the OS provider is unavailable.
// No clipboard read, snapshot, write, keyboard injection or model call is used.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const interactiveBrowser = process.argv.slice(2).includes('--interactive-browser');
const browserOnly = interactiveBrowser || process.argv.slice(2).includes('--browser-only');
if (process.argv.slice(2).some(arg => !['--browser-only', '--interactive-browser'].includes(arg))) throw new Error('Usage: node scripts/native-selection-live-smoke.mjs [--browser-only|--interactive-browser]');
const resultPath = path.join(root, 'artifacts/native-selection-live-result.json');
if (process.platform !== 'win32' || process.arch !== 'x64') {
  await mkdir(path.dirname(resultPath), { recursive: true });
  await writeFile(resultPath, `${JSON.stringify({ status: 'skipped', reason: 'Live UIA smoke requires Windows x64', platform: `${process.platform}/${process.arch}`, cases: [], systemClipboardAccessed: false }, null, 2)}\n`);
  console.log(`SKIP: real Windows UIA smoke on ${process.platform}/${process.arch}; no cases passed.`);
  process.exit(0);
}
const runId = new Date().toISOString().replace(/[:.]/g, '-');
const outputDirectory = path.join(root, 'artifacts', `native-selection-live-${runId}`);
await mkdir(outputDirectory, { recursive: true });
const nativePath = path.join(root, 'app/native/selection.node');
const electron = require('electron');
const samples = {
  english: 'The first paragraph is selected in full.\r\nThe second paragraph keeps every English word.\r\nThe final paragraph preserves emoji 😀 and the last character Z.',
  japanese: '第一段落の日本語を最後の文字まで選択します。\r\n第二段落はEnglishと日本語が混在する自作文章です。\r\n第三段落でも絵文字😀と末尾文字「終」を省略しません。',
};
const report = {
  runId, startedAt: new Date().toISOString(), platform: `${process.platform}/${process.arch}`,
  implementation: 'production selection.node + real cross-process Windows UIA',
  mockCapture: false, copyFallbackDisabled: true, systemClipboardAccessed: false,
  source: browserOnly ? 'self-authored Edge page in an isolated browser profile' : 'self-authored Win32 EDIT fixture and isolated Edge page, separate capture process',
  nativePath, nativeSha256: createHash('sha256').update(await readFile(nativePath)).digest('hex'),
  outputDirectory, cases: [], status: 'running',
};

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, windowsHide: true, ...options });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${path.basename(command)} timed out`)); }, options.timeout ?? 30_000);
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${path.basename(command)} exited ${code ?? signal}\n${stderr}\n${stdout}`));
    });
  });
}

const cpp = `
#define UNICODE
#define _UNICODE
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <iostream>
#include <string>
#include <thread>

HWND sourceWindow = nullptr;
HWND editor = nullptr;
HFONT font = nullptr;
bool caretOnly = false;
std::wstring text;

struct OwnedBrowser { DWORD pid; std::wstring title; HWND window = nullptr; };
BOOL CALLBACK FindOwnedBrowser(HWND window, LPARAM param) {
  auto* owned = reinterpret_cast<OwnedBrowser*>(param);
  DWORD pid = 0;
  GetWindowThreadProcessId(window, &pid);
  if (pid != owned->pid || !IsWindowVisible(window)) return TRUE;
  // Read titles only for the known private test browser process, never other
  // applications or an existing user's browser window.
  wchar_t title[1024]{};
  GetWindowTextW(window, title, 1024);
  if (std::wstring(title).find(owned->title) == std::wstring::npos) return TRUE;
  owned->window = window;
  return FALSE;
}

LRESULT CALLBACK WindowProc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
  if (message == WM_TIMER && wparam == 1) {
    KillTimer(window, 1);
    DWORD start = 0, end = 0;
    SendMessageW(editor, EM_GETSEL, reinterpret_cast<WPARAM>(&start), reinterpret_cast<LPARAM>(&end));
    DWORD foregroundPid = 0;
    GetWindowThreadProcessId(GetForegroundWindow(), &foregroundPid);
    std::cout << "{\\"pid\\":" << GetCurrentProcessId()
      << ",\\"window\\":\\"" << reinterpret_cast<uintptr_t>(window)
      << "\\",\\"foreground\\":" << (GetForegroundWindow() == window ? "true" : "false")
      << ",\\"foregroundPid\\":" << foregroundPid
      << ",\\"visible\\":" << (IsWindowVisible(window) ? "true" : "false")
      << ",\\"editFocused\\":" << (GetFocus() == editor ? "true" : "false")
      << ",\\"selectionStart\\":" << start << ",\\"selectionEnd\\":" << end
      << ",\\"sourceLength\\":" << GetWindowTextLengthW(editor) << "}" << std::endl;
    return 0;
  }
  if (message == WM_TIMER && wparam == 2) { DestroyWindow(window); return 0; }
  if (message == WM_DESTROY) { PostQuitMessage(0); return 0; }
  return DefWindowProcW(window, message, wparam, lparam);
}

int wmain(int argc, wchar_t** argv) {
  if (argc > 3 && (std::wstring(argv[1]) == L"--activate-owned-browser" || std::wstring(argv[1]) == L"--inspect-owned-browser")) {
    OwnedBrowser browser{static_cast<DWORD>(std::stoul(argv[2])), argv[3]};
    EnumWindows(FindOwnedBrowser, reinterpret_cast<LPARAM>(&browser));
    if (browser.window && std::wstring(argv[1]) == L"--activate-owned-browser") {
      ShowWindow(browser.window, SW_SHOW);
      SetForegroundWindow(browser.window);
    }
    DWORD foregroundPid = 0;
    GetWindowThreadProcessId(GetForegroundWindow(), &foregroundPid);
    std::cout << "{\\"pid\\":" << browser.pid << ",\\"windowFound\\":" << (browser.window ? "true" : "false")
      << ",\\"foreground\\":" << (GetForegroundWindow() == browser.window && browser.window ? "true" : "false")
      << ",\\"foregroundPid\\":" << foregroundPid << "}" << std::endl;
    return 0;
  }
  text = argc > 1 && std::wstring(argv[1]) == L"japanese"
    ? L${JSON.stringify(samples.japanese)} : L${JSON.stringify(samples.english)};
  caretOnly = argc > 2 && std::wstring(argv[2]) == L"caret";
  const HINSTANCE instance = GetModuleHandleW(nullptr);
  WNDCLASSW cls{};
  cls.hInstance = instance;
  cls.lpfnWndProc = WindowProc;
  cls.lpszClassName = L"YuejianSelfAuthoredSelectionFixture";
  cls.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_WINDOW + 1);
  if (!RegisterClassW(&cls)) return 2;
  sourceWindow = CreateWindowExW(0, cls.lpszClassName, L"Yuejian controlled UIA fixture (self-authored text)",
    WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT, 850, 320, nullptr, nullptr, instance, nullptr);
  if (!sourceWindow) return 3;
  editor = CreateWindowExW(WS_EX_CLIENTEDGE, L"EDIT", text.c_str(),
    WS_CHILD | WS_VISIBLE | WS_VSCROLL | ES_MULTILINE | ES_AUTOVSCROLL | ES_READONLY,
    16, 16, 800, 240, sourceWindow, nullptr, instance, nullptr);
  if (!editor) return 4;
  font = CreateFontW(-20, 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
    OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, DEFAULT_QUALITY, DEFAULT_PITCH, L"Segoe UI");
  SendMessageW(editor, WM_SETFONT, reinterpret_cast<WPARAM>(font), TRUE);
  ShowWindow(sourceWindow, SW_SHOW);
  // windowsHide suppresses the helper's console through STARTUPINFO and can
  // override its first ShowWindow call. Explicitly show only our GUI fixture.
  SetWindowPos(sourceWindow, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
  UpdateWindow(sourceWindow);
  SetForegroundWindow(sourceWindow);  // Only this fixture is ever activated.
  SetFocus(editor);
  SendMessageW(editor, EM_SETSEL, caretOnly ? 0 : 0, caretOnly ? 0 : -1);
  SetTimer(sourceWindow, 1, 150, nullptr);
  SetTimer(sourceWindow, 2, 30000, nullptr);
  std::thread([] {
    std::string line;
    std::getline(std::cin, line);
    if (sourceWindow) PostMessageW(sourceWindow, WM_CLOSE, 0, 0);
  }).detach();
  MSG message{};
  while (GetMessageW(&message, nullptr, 0, 0) > 0) {
    TranslateMessage(&message);
    DispatchMessageW(&message);
  }
  if (font) DeleteObject(font);
  return 0;
}
`;

const xml = value => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
let sourceProcess;
let browserContext;
async function stopSource() {
  if (!sourceProcess || sourceProcess.exitCode !== null) return;
  const child = sourceProcess;
  child.stdin.end('close\n');
  await new Promise(resolve => {
    const timer = setTimeout(() => { child.kill(); resolve(); }, 2500);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  sourceProcess = undefined;
}

async function startSource(language, caretOnly = false) {
  const child = spawn(path.join(outputDirectory, 'bin/uia-source.exe'), [language, ...(caretOnly ? ['caret'] : [])],
    { cwd: outputDirectory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  sourceProcess = child;
  return new Promise((resolve, reject) => {
    let stdout = '', stderr = '';
    const timer = setTimeout(() => reject(new Error('Controlled source did not become ready')), 5000);
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdout.on('data', chunk => {
      stdout += chunk;
      const newline = stdout.indexOf('\n');
      if (newline < 0) return;
      clearTimeout(timer);
      try { resolve(JSON.parse(stdout.slice(0, newline))); } catch (error) { reject(error); }
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Controlled source exited ${code}: ${stderr}`)); });
  });
}

async function captureProduction() {
  const captureCode = `
    const native = require(${JSON.stringify(nativePath)});
    native.captureSelection(1).then(result => console.log(JSON.stringify({ pid: process.pid, result })))
      .catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const capture = await run(electron, ['-e', captureCode], { timeout: 10_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', APP_TEST_MODE: '1', SELECTION_ACCESSIBILITY_ONLY: '1', SELECTION_TEST_FIXTURE: '' } });
  return JSON.parse(capture.stdout.trim());
}

async function checkBrowser() {
  const { chromium } = require('playwright');
  const item = { name: 'edge-static-web-three-paragraphs', captureAttempted: false, stage: 'private-browser-launch' };
  report.cases.push(item);
  try {
    const title = `Yuejian-owned-UIA-web-${runId}`;
    const profile = path.join(outputDirectory, 'edge-private-profile');
    item.profile = profile;
    browserContext = await chromium.launchPersistentContext(profile, {
      channel: 'msedge', headless: false, viewport: { width: 800, height: 500 },
      args: ['--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--force-renderer-accessibility'],
    });
    const page = browserContext.pages()[0] ?? await browserContext.newPage();
    await page.setContent(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
      <style>body{font:22px/1.7 "Segoe UI",sans-serif;padding:24px}p{margin:0 0 20px}</style></head>
      <body><main id="selection-source" tabindex="0"><p>The first webpage paragraph is selected completely.</p><p lang="ja">第二段落は日本語とEnglish、絵文字😀を含みます。</p><p>The third paragraph keeps its final word END.</p></main></body></html>`);
    await page.bringToFront();
    item.expectedText = await page.evaluate(() => {
      const element = document.getElementById('selection-source');
      element.focus();
      const range = document.createRange();
      range.selectNodeContents(element);
      const selected = window.getSelection();
      selected.removeAllRanges(); selected.addRange(range);
      return selected.toString();
    });
    const cdp = await browserContext.browser().newBrowserCDPSession();
    const processInfo = await cdp.send('SystemInfo.getProcessInfo');
    const browser = processInfo.processInfo.find(value => value.type === 'browser');
    assert.ok(browser?.id, 'CDP must identify the separate private browser process');
    item.sourcePid = browser.id;
    item.browserVersion = browserContext.browser().version();
    if (interactiveBrowser) {
      const signalFile = path.join(outputDirectory, 'continue');
      const ready = { title, pid: browser.id, signalFile };
      await writeFile(path.join(root, 'artifacts/native-browser-ready.json'), JSON.stringify(ready, null, 2) + '\n');
      console.log('Owned browser ready for foreground activation: ' + JSON.stringify(ready));
      const deadline = Date.now() + 240_000;
      while (true) {
        try { await access(signalFile); break; } catch { /* The controller has not finished the owned-window activation. */ }
        if (Date.now() > deadline) throw new Error('Owned browser activation was not completed in time');
        await new Promise(done => setTimeout(done, 200));
      }
    }
    const activated = await run(path.join(outputDirectory, 'bin/uia-source.exe'), [interactiveBrowser ? '--inspect-owned-browser' : '--activate-owned-browser', String(browser.id), title]);
    item.source = JSON.parse(activated.stdout.trim());
    item.stage = 'private-browser-foreground-preflight';
    assert.equal(item.source.windowFound, true, 'only the private browser window may be activated');
    assert.equal(item.source.foreground, true, 'OS must allow the private browser to become foreground');
    item.stage = 'production-native-capture';
    item.captureAttempted = true;
    const captured = await captureProduction();
    item.captureHostPid = captured.pid;
    item.result = captured.result;
    assert.notEqual(captured.pid, browser.id);
    assert.equal(captured.result.clipboardRestored, undefined);
    assert.equal(captured.result.status, 'ok', JSON.stringify(captured.result));
    assert.equal(captured.result.method, 'accessibility', 'static webpage must use real UIA, never copy/mock');
    // Chromium UIA uses one line break between block paragraphs; DOM Selection
    // uses two. Require every complete paragraph verbatim and in order, while
    // recording the untouched native text and DOM text above.
    const paragraphs = text => text.replace(/\r\n?/g, '\n').split(/\n+/);
    assert.deepEqual(paragraphs(captured.result.text), paragraphs(item.expectedText), 'all static webpage paragraphs must match verbatim and in order');
    item.paragraphCount = paragraphs(captured.result.text).length;
    item.status = 'passed';
    item.stage = 'complete';
  } catch (error) {
    item.status = 'failed';
    item.error = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    await browserContext?.close();
    browserContext = undefined;
  }
}

try {
  const Finder = require('node-gyp/lib/find-visualstudio');
  const semver = require('semver');
  const vs = await Finder.findVisualStudio(semver.parse(process.version), process.env.GYP_MSVS_OVERRIDE_PATH);
  await writeFile(path.join(outputDirectory, 'uia-source.cpp'), cpp, 'utf8');
  const projectPath = path.join(outputDirectory, 'uia-source.vcxproj');
  await writeFile(projectPath, `<?xml version="1.0" encoding="utf-8"?>
<Project DefaultTargets="Build" xmlns="http://schemas.microsoft.com/developer/msbuild/2003">
  <ItemGroup Label="ProjectConfigurations"><ProjectConfiguration Include="Release|x64"><Configuration>Release</Configuration><Platform>x64</Platform></ProjectConfiguration></ItemGroup>
  <PropertyGroup Label="Globals"><ProjectGuid>{362D2522-223C-45B2-B8CE-B8EAAB5BEFC8}</ProjectGuid><Keyword>Win32Proj</Keyword><WindowsTargetPlatformVersion>${xml(vs.sdk)}</WindowsTargetPlatformVersion></PropertyGroup>
  <Import Project="$(VCTargetsPath)\\Microsoft.Cpp.Default.props" />
  <PropertyGroup Label="Configuration"><ConfigurationType>Application</ConfigurationType><UseDebugLibraries>false</UseDebugLibraries><PlatformToolset>${xml(vs.toolset)}</PlatformToolset><CharacterSet>Unicode</CharacterSet></PropertyGroup>
  <Import Project="$(VCTargetsPath)\\Microsoft.Cpp.props" />
  <PropertyGroup><OutDir>$(ProjectDir)bin\\</OutDir><IntDir>$(ProjectDir)obj\\</IntDir><TargetName>uia-source</TargetName></PropertyGroup>
  <ItemDefinitionGroup><ClCompile><LanguageStandard>stdcpp17</LanguageStandard><RuntimeLibrary>MultiThreaded</RuntimeLibrary><ExceptionHandling>Sync</ExceptionHandling><AdditionalOptions>/utf-8 %(AdditionalOptions)</AdditionalOptions></ClCompile><Link><SubSystem>Console</SubSystem><AdditionalDependencies>user32.lib;gdi32.lib;%(AdditionalDependencies)</AdditionalDependencies></Link></ItemDefinitionGroup>
  <ItemGroup><ClCompile Include="uia-source.cpp" /></ItemGroup>
  <Import Project="$(VCTargetsPath)\\Microsoft.Cpp.targets" />
</Project>`, 'utf8');
  const compiled = await run(vs.msBuild, [projectPath, '/nologo', '/v:minimal', '/p:Configuration=Release;Platform=x64']);
  await writeFile(path.join(outputDirectory, 'fixture-build.log'), compiled.stdout + compiled.stderr);
  for (const [language, caretOnly] of (browserOnly ? [] : [['english', false], ['japanese', false], ['japanese', true]])) {
    const item = { name: `${language}-${caretOnly ? 'caret' : 'three-paragraphs'}`, expectedText: caretOnly ? undefined : samples[language], captureAttempted: false, stage: 'fixture-foreground-preflight' };
    report.cases.push(item);
    try {
      item.source = await startSource(language, caretOnly);
      assert.equal(item.source.foreground, true, 'OS must allow only our fixture to become foreground');
      assert.equal(item.source.editFocused, true, 'real EDIT control must own keyboard focus');
      assert.equal(item.source.selectionStart, 0);
      assert.equal(item.source.selectionEnd, caretOnly ? 0 : samples[language].length);
      assert.equal(item.source.sourceLength, samples[language].length);
      item.stage = 'production-native-capture';
      item.captureAttempted = true;
      const captured = await captureProduction();
      item.captureHostPid = captured.pid;
      item.result = captured.result;
      assert.notEqual(captured.pid, item.source.pid, 'capture must cross a real process boundary');
      assert.equal(captured.result.clipboardRestored, undefined, 'UIA-only must not start a clipboard transaction');
      if (caretOnly) {
        assert.equal(captured.result.status, 'empty', 'collapsed caret must not become full-document text');
        assert.equal(captured.result.text, undefined);
      } else {
        assert.equal(captured.result.status, 'ok', JSON.stringify(captured.result));
        assert.equal(captured.result.method, 'accessibility', 'real UIA required; mock/copy cannot pass');
        assert.equal(captured.result.text, samples[language], 'all UTF16 characters and paragraph boundaries must match');
        item.utf16Length = captured.result.text.length;
      }
      item.status = 'passed';
      item.stage = 'complete';
    } catch (error) {
      item.status = 'failed';
      item.error = error instanceof Error ? error.message : String(error);
      throw error;
    } finally { await stopSource(); }
  }
  await checkBrowser();
  report.status = 'passed';
  console.log(`Real cross-process UIA: ${report.cases.length} cases passed; Copy disabled; no clipboard/model access.`);
} catch (error) {
  report.status = 'failed';
  report.error = error instanceof Error ? error.stack : String(error);
  console.error(report.error);
  process.exitCode = 1;
} finally {
  await stopSource();
  await browserContext?.close();
  report.finishedAt = new Date().toISOString();
  await writeFile(resultPath, `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(path.join(outputDirectory, 'result.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Live UIA evidence: ${resultPath}`);
}
