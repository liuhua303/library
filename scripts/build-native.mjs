import { execFileSync, spawn } from 'node:child_process';
import { copyFile, mkdir, readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const supported = new Set(['--test']);
for (const arg of args) {
  if (!supported.has(arg)) throw new Error(`Unknown native build option: ${arg}`);
}
if (!['win32', 'darwin'].includes(process.platform)) {
  throw new Error('Selection capture supports Windows x64 and macOS arm64 only');
}
const arch = process.platform === 'win32' ? 'x64' : 'arm64';
if (process.arch !== arch) throw new Error(`Build natively on ${process.platform}/${arch}; found ${process.arch}`);
const electronPackage = JSON.parse(await readFile(require.resolve('electron/package.json'), 'utf8'));
const nodeGyp = require.resolve('node-gyp/bin/node-gyp.js');
const env = { ...process.env };
// Prefer the registered Visual Studio installation. A custom Build Tools path
// may be supplied without assuming where a contributor installed MSVC.
if (process.platform === 'win32' && !env.GYP_MSVS_OVERRIDE_PATH) {
  const programFiles = env['ProgramFiles(x86)'];
  if (programFiles) {
    const vswhere = path.join(programFiles, 'Microsoft Visual Studio/Installer/vswhere.exe');
    try {
      await stat(vswhere);
      const install = execFileSync(vswhere, ['-latest', '-products', '*', '-requires',
        'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'],
      { encoding: 'utf8', windowsHide: true }).trim();
      if (install) env.GYP_MSVS_OVERRIDE_PATH = install;
    } catch { /* node-gyp can also discover registered/custom installations */ }
  }
}

function run(command, argv, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, argv, { cwd: root, env, stdio: 'inherit', windowsHide: true, ...options });
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`${path.basename(command)} exited ${code ?? signal}`)));
  });
}

await run(process.execPath, [nodeGyp, 'rebuild', '--directory', path.join(root, 'native'),
  `--target=${electronPackage.version}`, `--arch=${arch}`, '--dist-url=https://electronjs.org/headers']);
const built = path.join(root, 'native/build/Release/selection.node');
const output = path.join(root, 'app/native/selection.node');
await mkdir(path.dirname(output), { recursive: true });
await copyFile(built, output);
console.log(`Native selection bridge built for Electron ${electronPackage.version} ${process.platform}/${arch}: ${output}`);
if (args.includes('--test')) {
  await run(path.join(root, 'native/build/Release', process.platform === 'win32' ? 'selection_policy_test.exe' : 'selection_policy_test'));
  // Load the actual Electron-targeted module, but use a separately linked
  // in-memory platform fixture for async capture/cancellation. Neither accesses
  // the user's clipboard, changes focus, or requests OS permissions.
  const electron = require('electron');
  const smoke = `
    const assert = require('node:assert/strict');
    const real = require(${JSON.stringify(output)});
    const fixture = require(${JSON.stringify(path.join(root, 'native/build/Release/selection_fixture.node'))});
    for (const name of ['captureSelection', 'cancelCapture', 'hasAccessibilityPermission', 'requestAccessibilityPermission']) {
      assert.equal(typeof real[name], 'function', name);
    }
    assert.equal(typeof real.hasAccessibilityPermission(), 'boolean');
    assert.throws(() => real.captureSelection(NaN), /safe integer/);
    assert.throws(() => real.cancelCapture(-1), /safe integer/);
    (async () => {
      const cancelled = fixture.captureSelection(1);
      fixture.cancelCapture(1);
      assert.equal((await cancelled).status, 'cancelled');
      const old = fixture.captureSelection(2);
      const current = fixture.captureSelection(3);
      assert.equal((await old).status, 'cancelled');
      assert.deepEqual(await current, { status: 'ok', text: 'English\\n日本語😀', method: 'accessibility' });
      assert.equal((await fixture.captureSelection(4)).status, 'ok');
      console.log('Electron native load + async cancellation/UTF16 fixture: passed; no system capture');
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  await run(electron, ['-e', smoke], { env: { ...env, ELECTRON_RUN_AS_NODE: '1' } });
}
