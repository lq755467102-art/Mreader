import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const releaseDir = path.join(rootDir, 'release');

function hasCommand(cmd, env) {
  const res = spawnSync('where.exe', [cmd], { env, stdio: 'ignore', shell: false });
  return res.status === 0;
}

function findLatestWindowsSdk() {
  const kitRoot = 'C:\\Program Files (x86)\\Windows Kits\\10';
  const libRoot = path.join(kitRoot, 'Lib');
  if (!fs.existsSync(libRoot)) return null;
  const versions = fs
    .readdirSync(libRoot)
    .filter((v) => fs.existsSync(path.join(libRoot, v, 'um', 'x64', 'kernel32.lib')))
    .sort()
    .reverse();
  if (!versions.length) return null;
  const ver = versions[0];
  return {
    ver,
    bin: path.join(kitRoot, 'bin', ver, 'x64'),
    libUm: path.join(kitRoot, 'Lib', ver, 'um', 'x64'),
    libUcrt: path.join(kitRoot, 'Lib', ver, 'ucrt', 'x64'),
    incUm: path.join(kitRoot, 'Include', ver, 'um'),
    incUcrt: path.join(kitRoot, 'Include', ver, 'ucrt'),
    incShared: path.join(kitRoot, 'Include', ver, 'shared'),
  };
}

function findFallbackMsvc() {
  const candidates = [];
  const vsRoots = [
    'C:\\Program Files\\Microsoft Visual Studio',
    'C:\\Program Files (x86)\\Microsoft Visual Studio',
  ];

  for (const vsRoot of vsRoots) {
    if (!fs.existsSync(vsRoot)) continue;
    for (const year of fs.readdirSync(vsRoot)) {
      const yearDir = path.join(vsRoot, year);
      if (!fs.statSync(yearDir).isDirectory()) continue;
      for (const edition of fs.readdirSync(yearDir)) {
        const edDir = path.join(yearDir, edition);
        if (!fs.statSync(edDir).isDirectory()) continue;

        // Standard VC\Tools\MSVC layout
        const msvcTools = path.join(edDir, 'VC', 'Tools', 'MSVC');
        if (fs.existsSync(msvcTools)) {
          const vers = fs.readdirSync(msvcTools).sort().reverse();
          for (const v of vers) {
            const bin = path.join(msvcTools, v, 'bin', 'Hostx64', 'x64');
            if (fs.existsSync(path.join(bin, 'link.exe'))) {
              candidates.push({
                bin,
                lib: path.join(msvcTools, v, 'lib', 'x64'),
                inc: path.join(msvcTools, v, 'include'),
                priority: 1,
              });
            }
          }
        }

        // Visual Studio ScopeCppSDK fallback (e.g. VS 18 Insiders without full C++ workload)
        const scopeVc = path.join(edDir, 'SDK', 'ScopeCppSDK', 'vc15', 'VC');
        if (fs.existsSync(path.join(scopeVc, 'bin', 'link.exe'))) {
          candidates.push({
            bin: path.join(scopeVc, 'bin'),
            lib: path.join(scopeVc, 'lib'),
            inc: path.join(scopeVc, 'include'),
            priority: 2,
          });
        }
      }
    }
  }

  candidates.sort((a, b) => a.priority - b.priority);
  return candidates[0] || null;
}

function buildEnv() {
  const env = { ...process.env };
  const pathParts = [];

  const cargoBin = path.join(os.homedir(), '.cargo', 'bin');
  if (fs.existsSync(cargoBin) && !hasCommand('cargo', env)) {
    pathParts.push(cargoBin);
  }

  if (!hasCommand('link.exe', env)) {
    const msvc = findFallbackMsvc();
    const sdk = findLatestWindowsSdk();
    if (msvc && sdk) {
      console.log(`[build:win] Using MSVC from: ${msvc.bin}`);
      console.log(`[build:win] Using Windows SDK: ${sdk.ver}`);
      pathParts.push(msvc.bin, sdk.bin);
      env.LIB = [msvc.lib, sdk.libUm, sdk.libUcrt, env.LIB].filter(Boolean).join(';');
      env.INCLUDE = [msvc.inc, sdk.incUm, sdk.incUcrt, sdk.incShared, env.INCLUDE]
        .filter(Boolean)
        .join(';');
      env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER = path.join(msvc.bin, 'link.exe');
      env.CC_x86_64_pc_windows_msvc = path.join(msvc.bin, 'cl.exe');
    }
  }

  if (pathParts.length) {
    env.PATH = `${pathParts.join(';')};${env.PATH || ''}`;
  }

  // Avoid Windows MAX_PATH (260 chars) linker failures in deep or non-ASCII paths
  if (!env.CARGO_TARGET_DIR && (rootDir.length > 90 || /[^\x00-\x7F]/.test(rootDir))) {
    env.CARGO_TARGET_DIR = path.join(os.tmpdir(), 'mr-tgt');
    console.log(`[build:win] Using short CARGO_TARGET_DIR: ${env.CARGO_TARGET_DIR}`);
  }

  return env;
}

function runOrExit(command, args, env) {
  const isWin = process.platform === 'win32';
  const res = isWin
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', [command, ...args].join(' ')], {
        cwd: rootDir,
        env,
        stdio: 'inherit',
        shell: false,
      })
    : spawnSync(command, args, {
        cwd: rootDir,
        env,
        stdio: 'inherit',
        shell: false,
      });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

const env = buildEnv();

// 1. Build frontend
runOrExit('node', ['scripts/build-frontend.mjs'], env);

// 2. Build Tauri Windows release + NSIS installer
const extraArgs = process.argv.slice(2);
const buildArgs = extraArgs.length ? ['tauri', 'build', ...extraArgs] : ['tauri', 'build', '--bundles', 'nsis'];
runOrExit('npx', buildArgs, env);

// 3. Copy deliverables into Mreader/release/
const targetDir = env.CARGO_TARGET_DIR || path.join(rootDir, 'src-tauri', 'target');
const releaseBinDir = path.join(targetDir, 'release');
const nsisDir = path.join(releaseBinDir, 'bundle', 'nsis');

fs.mkdirSync(releaseDir, { recursive: true });
const copied = [];

const exeSrc = path.join(releaseBinDir, 'mreader.exe');
if (fs.existsSync(exeSrc)) {
  const exeDst = path.join(releaseDir, 'Mreader.exe');
  fs.copyFileSync(exeSrc, exeDst);
  copied.push(exeDst);
}

if (fs.existsSync(nsisDir)) {
  for (const name of fs.readdirSync(nsisDir)) {
    if (name.toLowerCase().endsWith('.exe')) {
      const src = path.join(nsisDir, name);
      const dst = path.join(releaseDir, name);
      fs.copyFileSync(src, dst);
      copied.push(dst);
    }
  }
}

console.log('\n[build:win] Deliverables ready in Mreader/release/:');
for (const file of copied) {
  const sizeMb = (fs.statSync(file).size / (1024 * 1024)).toFixed(2);
  console.log(`  - ${path.relative(rootDir, file)} (${sizeMb} MB)`);
}
