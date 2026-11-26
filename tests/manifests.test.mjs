import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const REQUIRED_PERMISSIONS = ['storage', 'tabs', 'cookies', 'alarms', 'notifications', 'contextMenus'];
const REQUIRED_HOST_PERMISSIONS = [
  'https://read.amazon.com/*',
  'https://www.amazon.com/*',
  'https://script.google.com/*',
  'https://script.googleusercontent.com/*'
];

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  // Verify PNG magic signature
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${filePath} must be a valid PNG`);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return { width, height };
}

function validateManifestAt(baseDir, manifestFilename, browserKind) {
  const manifestPath = path.join(baseDir, manifestFilename);
  assert.ok(fs.existsSync(manifestPath), `Missing ${manifestPath}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.manifest_version, 3, `${manifestPath} must be MV3`);
  assert.ok(manifest.name && manifest.version, 'name and version required');

  for (const perm of REQUIRED_PERMISSIONS) {
    assert.ok(manifest.permissions?.includes(perm), `${manifestPath} missing permission: ${perm}`);
  }
  for (const host of REQUIRED_HOST_PERMISSIONS) {
    assert.ok(manifest.host_permissions?.includes(host), `${manifestPath} missing host_permission: ${host}`);
  }

  // Popup file exists and satisfies MV3 CSP (no inline script or inline handlers)
  assert.ok(manifest.action?.default_popup, 'action.default_popup required');
  const popupPath = path.join(baseDir, manifest.action.default_popup);
  assert.ok(fs.existsSync(popupPath), `Missing popup file: ${popupPath}`);
  const popupHtml = fs.readFileSync(popupPath, 'utf8');
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(popupHtml), 'Popup HTML must not contain inline <script>');
  assert.ok(!/\son[a-z]+\s*=/i.test(popupHtml), 'Popup HTML must not contain inline event handlers');

  // Background configuration per browser
  if (browserKind === 'chrome') {
    assert.ok(manifest.background?.service_worker, 'Chromium manifest must declare background.service_worker');
    assert.ok(
      fs.existsSync(path.join(baseDir, manifest.background.service_worker)),
      'service_worker file must exist'
    );
  } else {
    assert.ok(Array.isArray(manifest.background?.scripts), 'Firefox manifest must declare background.scripts');
    assert.ok(manifest.browser_specific_settings?.gecko?.id, 'Firefox manifest must declare gecko.id');
    for (const scriptRel of manifest.background.scripts) {
      assert.ok(fs.existsSync(path.join(baseDir, scriptRel)), `Missing Firefox background script: ${scriptRel}`);
    }
  }

  // Verify every declared icon exists and matches its declared pixel dimensions
  for (const [sizeStr, relPath] of Object.entries(manifest.icons || {})) {
    const expectedSize = Number(sizeStr);
    const fullPath = path.join(baseDir, relPath);
    assert.ok(fs.existsSync(fullPath), `Missing icon file: ${fullPath}`);
    const dims = readPngDimensions(fullPath);
    assert.equal(dims.width, expectedSize, `${relPath} width must be ${expectedSize}`);
    assert.equal(dims.height, expectedSize, `${relPath} height must be ${expectedSize}`);
  }
}

test('Source extension Chromium and Firefox MV3 manifests are valid', () => {
  const extDir = path.join(ROOT_DIR, 'extension');
  validateManifestAt(extDir, 'manifest.json', 'chrome');
  validateManifestAt(extDir, 'manifest.firefox.json', 'firefox');
});

test('Packaged dist/chrome/ and dist/firefox/ directories are valid and ready to load', () => {
  validateManifestAt(path.join(ROOT_DIR, 'dist', 'chrome'), 'manifest.json', 'chrome');
  validateManifestAt(path.join(ROOT_DIR, 'dist', 'firefox'), 'manifest.json', 'firefox');

  // Dist folders should not contain stray secondary manifest files
  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'dist', 'chrome', 'manifest.firefox.json')), false);
  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'dist', 'firefox', 'manifest.firefox.json')), false);
});
