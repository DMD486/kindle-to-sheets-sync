/**
 * Zero-dependency packaging script for Kindle-to-Sheets Sync.
 *
 * Outputs:
 *   - dist/chrome/   (Ready-to-load unpacked Chromium MV3 extension: Chrome, Edge, Brave)
 *   - dist/firefox/  (Ready-to-load unpacked Firefox MV3 extension with gecko settings)
 *   - dist/releases/kindle-to-sheets-sync-chrome-v<version>.zip
 *   - dist/releases/kindle-to-sheets-sync-firefox-v<version>.zip
 *   - dist/releases/Code.gs
 *
 * Uses only Node.js built-ins (fs, path, zlib) so no npm dependencies are required.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT_DIR, 'extension');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const RELEASES_DIR = path.join(DIST_DIR, 'releases');

const TARGETS = [
  {
    name: 'chrome',
    manifestSource: 'manifest.json',
    outDir: path.join(DIST_DIR, 'chrome')
  },
  {
    name: 'firefox',
    manifestSource: 'manifest.firefox.json',
    outDir: path.join(DIST_DIR, 'firefox')
  }
];

function copyDirectoryRecursive(srcDir, destDir, skipNames = new Set()) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirectoryRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function collectFilesRecursive(baseDir, relPrefix = '') {
  const files = [];
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    const fullPath = path.join(baseDir, entry.name);
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...collectFilesRecursive(fullPath, relPath));
    } else if (entry.isFile()) {
      files.push({ fullPath, relPath });
    }
  }
  return files.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

// Standard CRC-32 table for ZIP archive creation
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC32_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Writes a standard Deflate ZIP archive with POSIX forward-slash paths.
 */
function writeZipArchive(sourceDir, outZipPath) {
  const files = collectFilesRecursive(sourceDir);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const rawData = fs.readFileSync(file.fullPath);
    const compressed = zlib.deflateRawSync(rawData, { level: 9 });
    const nameBuf = Buffer.from(file.relPath, 'utf8');
    const checksum = crc32(rawData);

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);  // signature
    localHeader.writeUInt16LE(20, 4);          // version needed (2.0)
    localHeader.writeUInt16LE(0x0800, 6);      // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8);           // compression method: deflate
    localHeader.writeUInt16LE(0, 10);          // mod time
    localHeader.writeUInt16LE(0x5421, 12);     // fixed deterministic date
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);        // version made by
    centralHeader.writeUInt16LE(20, 6);        // version needed
    centralHeader.writeUInt16LE(0x0800, 8);    // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10);        // deflate
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x5421, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.mkdirSync(path.dirname(outZipPath), { recursive: true });
  fs.writeFileSync(outZipPath, Buffer.concat([...localParts, centralDirBuf, eocd]));
}

function buildTarget(target) {
  fs.rmSync(target.outDir, { recursive: true, force: true });
  copyDirectoryRecursive(
    EXT_DIR,
    target.outDir,
    new Set(['manifest.json', 'manifest.firefox.json'])
  );

  const srcManifestPath = path.join(EXT_DIR, target.manifestSource);
  const manifestRaw = fs.readFileSync(srcManifestPath, 'utf8');
  const parsed = JSON.parse(manifestRaw);

  if (parsed.manifest_version !== 3) {
    throw new Error(`${target.manifestSource} must have manifest_version: 3`);
  }

  fs.writeFileSync(
    path.join(target.outDir, 'manifest.json'),
    JSON.stringify(parsed, null, 2) + '\n',
    'utf8'
  );

  const zipName = `kindle-to-sheets-sync-${target.name}-v${parsed.version}.zip`;
  const zipPath = path.join(RELEASES_DIR, zipName);
  writeZipArchive(target.outDir, zipPath);

  console.log(`Built ${path.relative(ROOT_DIR, target.outDir)}/ and ${path.relative(ROOT_DIR, zipPath)} (v${parsed.version})`);
  return parsed.version;
}

fs.rmSync(RELEASES_DIR, { recursive: true, force: true });
fs.mkdirSync(RELEASES_DIR, { recursive: true });

let builtVersion = '';
for (const target of TARGETS) {
  builtVersion = buildTarget(target);
}

// Copy Code.gs into dist/releases/ for one-stop GitHub Release asset uploads
fs.copyFileSync(
  path.join(ROOT_DIR, 'apps-script', 'Code.gs'),
  path.join(RELEASES_DIR, 'Code.gs')
);
console.log(`Prepared dist/releases/Code.gs (release v${builtVersion})`);
