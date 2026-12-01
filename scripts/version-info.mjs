import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = resolve(__dirname, '..');

function runGit(cmd) {
  try {
    return execSync(cmd, {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function getPackageVersion() {
  const pkg = JSON.parse(readFileSync(resolve(ROOT_DIR, 'package.json'), 'utf8'));
  return String(pkg.version || '0.0.0').replace(/^v/, '');
}

/**
 * Resolve build version metadata shared by Vite and userscript generation.
 * @param {{ mode?: string }} [options]
 */
export function resolveBuildVersion(options = {}) {
  const version = (process.env.APP_VERSION || getPackageVersion()).replace(/^v/, '');

  const explicitType = (process.env.VITE_BUILD_TYPE || '').toLowerCase();
  const isDebug =
    explicitType === 'debug'
      ? true
      : explicitType === 'release'
        ? false
        : options.mode === 'development' || process.env.TAURI_ENV_DEBUG === 'true';

  const describeRaw = runGit('git describe --tags --long --always');
  const shortCommit =
    runGit('git rev-parse --short HEAD') ||
    (process.env.GITHUB_SHA ? process.env.GITHUB_SHA.slice(0, 7) : 'unknown');

  let lastTag = '';
  let commitsAhead = 0;
  let commit = shortCommit;

  const describeMatch = describeRaw.match(/^(.+)-(\d+)-g([0-9a-f]+)$/i);
  if (describeMatch) {
    lastTag = describeMatch[1];
    commitsAhead = Number(describeMatch[2]);
    commit = describeMatch[3];
  }

  const isDirty = runGit('git status --porcelain').length > 0;

  const now = new Date();
  const localTime = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;

  let displayVersion;

  if (!isDebug) {
    displayVersion = `v${version}`;
  } else {
    const tagPart = lastTag ? (commitsAhead > 0 ? `${lastTag}+${commitsAhead}` : lastTag) : '';
    const commitMeta = isDirty ? `${commit}, uncommitted` : commit;
    const refPart = tagPart ? `${tagPart} (${commitMeta})` : commitMeta;
    displayVersion = `debug · ${refPart} · ${localTime}`;
  }

  return {
    version,
    isDebug,
    commit,
    lastTag,
    commitsAhead,
    isDirty,
    buildTime: localTime,
    displayVersion,
  };
}
