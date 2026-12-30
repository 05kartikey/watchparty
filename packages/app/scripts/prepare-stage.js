const fs = require('node:fs');
const path = require('node:path');

const appDir = path.resolve(__dirname, '..');
const rootDir = path.resolve(appDir, '..', '..');
const sharedDir = path.join(rootDir, 'packages', 'shared');
const stageDir = path.join(appDir, 'stage');

const appPkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
const sharedPkg = JSON.parse(fs.readFileSync(path.join(sharedDir, 'package.json'), 'utf8'));

fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(path.join(stageDir, 'node_modules', '@watchparty', 'shared'), { recursive: true });

// 1. Write minimal app package.json with empty dependencies so electron-builder never runs npm prune/install
const stagePkg = {
  name: 'watchparty',
  productName: 'WatchParty',
  version: appPkg.version,
  description: appPkg.description,
  author: appPkg.author || 'WatchParty',
  main: appPkg.main,
  dependencies: {},
};
fs.writeFileSync(path.join(stageDir, 'package.json'), JSON.stringify(stagePkg, null, 2), 'utf8');

// 2. Copy compiled app dist (main, preload, renderer)
fs.cpSync(path.join(appDir, 'dist'), path.join(stageDir, 'dist'), { recursive: true });

// 3. Copy @watchparty/shared as real files (no workspace symlink inside app.asar!)
const stageSharedDir = path.join(stageDir, 'node_modules', '@watchparty', 'shared');
fs.writeFileSync(
  path.join(stageSharedDir, 'package.json'),
  JSON.stringify(
    {
      name: sharedPkg.name,
      version: sharedPkg.version,
      main: sharedPkg.main,
    },
    null,
    2,
  ),
  'utf8',
);
fs.cpSync(path.join(sharedDir, 'dist'), path.join(stageSharedDir, 'dist'), { recursive: true });

// 4. Copy pure-JS runtime dependencies (ws, zod) resolved from root or workspace node_modules
for (const dep of ['ws', 'zod']) {
  const pkgJsonPath = require.resolve(`${dep}/package.json`, {
    paths: [appDir, rootDir],
  });
  const srcPkgDir = path.dirname(pkgJsonPath);
  const destPkgDir = path.join(stageDir, 'node_modules', dep);
  fs.cpSync(srcPkgDir, destPkgDir, { recursive: true });
}

console.log(`Prepared clean Electron stage at ${stageDir}`);
