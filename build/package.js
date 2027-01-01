'use strict';
// Builds dist/CopyPartyPanel-win32-x64 (portable folder) from the installed electron dist.
// Usage: node build/package.js
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const buildDir = path.join(root, 'build');
const stageDir = path.join(buildDir, 'app');
const outDir = path.join(root, 'dist', 'CopyPartyPanel-win32-x64');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const electronDist = path.join(root, 'node_modules', 'electron', 'dist');
const rcedit = path.join(root, 'node_modules', 'rcedit', 'bin', 'rcedit-x64.exe');

function rm(p) { fs.rmSync(p, { recursive: true, force: true }); }
function cp(src, dst) { fs.cpSync(src, dst, { recursive: true, dereference: true }); }

console.log('[1/6] 清理旧产物');
rm(stageDir);
rm(outDir);
fs.mkdirSync(stageDir, { recursive: true });

console.log('[2/6] 准备应用文件');
cp(path.join(root, 'src'), path.join(stageDir, 'src'));
if (fs.existsSync(path.join(root, 'LICENSE'))) cp(path.join(root, 'LICENSE'), path.join(stageDir, 'LICENSE'));
if (fs.existsSync(path.join(root, 'vendor'))) cp(path.join(root, 'vendor'), path.join(stageDir, 'vendor'));
fs.writeFileSync(
  path.join(stageDir, 'package.json'),
  JSON.stringify(
    {
      name: pkg.name,
      version: pkg.version,
      description: pkg.description,
      main: pkg.main,
      author: pkg.author,
      license: pkg.license,
      type: pkg.type,
      dependencies: pkg.dependencies,
    },
    null,
    2
  )
);

console.log('[3/6] 安装生产依赖');
execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'], {
  cwd: stageDir,
  stdio: 'inherit',
  shell: true,
});

console.log('[4/6] 复制 Electron 运行时');
if (!fs.existsSync(electronDist)) {
  console.error('未找到 node_modules/electron/dist，请先执行: ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node node_modules/electron/install.js');
  process.exit(1);
}
cp(electronDist, outDir);
fs.renameSync(path.join(outDir, 'electron.exe'), path.join(outDir, 'CopyPartyPanel.exe'));
rm(path.join(outDir, 'resources', 'default_app.asar'));
cp(stageDir, path.join(outDir, 'resources', 'app'));
// 精简 Electron 自带语言包（保留中文与英文）
const localesDir = path.join(outDir, 'locales');
if (fs.existsSync(localesDir)) {
  for (const f of fs.readdirSync(localesDir)) {
    if (!['zh-CN.pak', 'en-US.pak'].includes(f)) rm(path.join(localesDir, f));
  }
}

console.log('[5/6] 写入图标与版本信息');
if (fs.existsSync(rcedit)) {
  execFileSync(rcedit, [
    path.join(outDir, 'CopyPartyPanel.exe'),
    '--set-icon', path.join(root, 'src', 'assets', 'app.ico'),
    '--set-file-version', pkg.version,
    '--set-product-version', pkg.version,
    '--set-version-string', 'ProductName', 'CopyParty 面板',
    '--set-version-string', 'FileDescription', 'CopyParty 面板',
    '--set-version-string', 'CompanyName', 'CopyParty Panel',
    '--set-version-string', 'LegalCopyright', 'MIT License',
  ], { stdio: 'inherit' });
} else {
  console.log('  (跳过 rcedit：未安装)');
}

console.log('[6/6] 完成');
let size = 0;
(function walk(d) { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else size += fs.statSync(p).size; } })(outDir);
console.log(`产物目录: ${outDir} (${(size / 1024 / 1024).toFixed(1)} MB)`);
