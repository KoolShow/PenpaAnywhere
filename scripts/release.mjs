import { execSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');

function run(cmd, options = {}) {
  return execSync(cmd, {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    stdio: options.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
}

function fail(msg) {
  console.error(`\x1b[31mError:\x1b[0m ${msg}`);
  process.exit(1);
}

const rawInput = process.argv[2];
if (!rawInput) {
  fail('Usage: pnpm run release <version>  (e.g. pnpm run release 0.4.0)');
}

const version = rawInput.trim().replace(/^v/, '');
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  fail(`Invalid semver version: "${rawInput}". Expected format like 0.4.0 or 0.4.0-beta.1`);
}

const tag = `v${version}`;

// Ensure clean working tree
const status = run('git status --porcelain').trim();
if (status.length > 0) {
  fail('Working tree is not clean. Commit or stash your changes before running release.');
}

// Ensure tag does not already exist
try {
  run(`git rev-parse -q --verify refs/tags/${tag}`);
  fail(`Git tag "${tag}" already exists.`);
} catch {
  // Expected: tag does not exist yet
}

// Guardrail: if public/penpaanywhere.user.js changed since the previous tag, require a manual @version bump
function extractUserscriptVersion(content) {
  const m = content.match(/^\/\/\s*@version\s+([^\r\n]+)/m);
  return m ? m[1].trim() : '';
}

let lastTag = '';
try {
  lastTag = run('git describe --tags --abbrev=0').trim();
} catch {
  lastTag = '';
}

if (lastTag) {
  let prevScript = '';
  try {
    prevScript = run(`git show ${lastTag}:public/penpaanywhere.user.js`);
  } catch {
    // Userscript did not exist in the previous release tag (newly introduced)
    prevScript = '';
  }

  if (prevScript) {
    const currScriptPath = resolve(ROOT_DIR, 'public', 'penpaanywhere.user.js');
    if (existsSync(currScriptPath)) {
      const currScript = readFileSync(currScriptPath, 'utf8');
      const normalizedPrev = prevScript.replace(/\r\n/g, '\n');
      const normalizedCurr = currScript.replace(/\r\n/g, '\n');
      if (normalizedPrev !== normalizedCurr) {
        const prevVer = extractUserscriptVersion(normalizedPrev);
        const currVer = extractUserscriptVersion(normalizedCurr);
        if (prevVer && prevVer === currVer) {
          fail(
            `public/penpaanywhere.user.js changed since ${lastTag}, but @version is still "${currVer}". ` +
              'Please bump @version in public/penpaanywhere.user.js and commit it before releasing.'
          );
        }
      }
    }
  }
}

// 1. Update package.json (single source of truth; tauri.conf.json & Android Gradle read from it)
const pkgPath = resolve(ROOT_DIR, 'package.json');
const pkgText = readFileSync(pkgPath, 'utf8');
const nextPkgText = pkgText.replace(
  /("version"\s*:\s*")[^"]+(")/,
  `$1${version}$2`
);
if (nextPkgText === pkgText && !pkgText.includes(`"version": "${version}"`)) {
  fail('Failed to update version in package.json');
}
writeFileSync(pkgPath, nextPkgText, 'utf8');

// 2. Sync src-tauri/Cargo.toml [package] version
const cargoTomlPath = resolve(ROOT_DIR, 'src-tauri', 'Cargo.toml');
const cargoToml = readFileSync(cargoTomlPath, 'utf8');
const nextCargoToml = cargoToml.replace(
  /(\[package\][\s\S]*?\r?\nversion\s*=\s*")[^"]+(")/,
  `$1${version}$2`
);
if (nextCargoToml === cargoToml && !cargoToml.includes(`version = "${version}"`)) {
  fail('Failed to update version in src-tauri/Cargo.toml');
}
writeFileSync(cargoTomlPath, nextCargoToml, 'utf8');

// 3. Sync src-tauri/Cargo.lock penpaanywhere package entry
const cargoLockPath = resolve(ROOT_DIR, 'src-tauri', 'Cargo.lock');
const filesToStage = ['package.json', 'src-tauri/Cargo.toml'];
if (existsSync(cargoLockPath)) {
  const cargoLock = readFileSync(cargoLockPath, 'utf8');
  const nextCargoLock = cargoLock.replace(
    /(name\s*=\s*"penpaanywhere"\r?\nversion\s*=\s*")[^"]+(")/,
    `$1${version}$2`
  );
  if (nextCargoLock !== cargoLock) {
    writeFileSync(cargoLockPath, nextCargoLock, 'utf8');
    filesToStage.push('src-tauri/Cargo.lock');
  }
}

// 4. Commit and create annotated tag
run(`git add ${filesToStage.join(' ')}`, { inherit: true });
run(`git commit -m "chore(release): ${tag}"`, { inherit: true });
run(`git tag -a ${tag} -m "Release ${tag}"`, { inherit: true });

console.log('');
console.log(`\x1b[32mRelease ${tag} prepared successfully!\x1b[0m`);
console.log('Review the commit and tag, then push manually when ready:');
console.log(`  git show ${tag} --stat`);
console.log('  git push origin main --follow-tags');
