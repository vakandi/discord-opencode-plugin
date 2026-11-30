import path from 'node:path';
import { npmBin, runQuiet, run, log } from './util.mjs';

let cachedRoot = null;

export function npmRoot() {
  if (cachedRoot) return cachedRoot;
  const res = runQuiet(npmBin(), ['root', '-g']);
  if (!res.ok || !res.stdout.trim()) {
    throw new Error('cannot resolve the global npm root — is npm installed?');
  }
  cachedRoot = res.stdout.trim();
  return cachedRoot;
}

export function isGlobalPath(dir) {
  const root = path.resolve(npmRoot());
  const target = path.resolve(dir);
  return target === root || target.startsWith(root + path.sep);
}

export async function latestVersion(name) {
  const res = runQuiet(npmBin(), ['view', name, 'version']);
  if (res.ok) {
    const version = res.stdout.trim().split('\n').pop();
    if (version) return version;
  }
  try {
    const response = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}/latest`, {
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return null;
    const data = await response.json();
    return typeof data.version === 'string' ? data.version : null;
  } catch {
    return null;
  }
}

export function installGlobal(spec) {
  log(`npm install -g ${spec}`);
  run(npmBin(), ['install', '-g', spec]);
}
