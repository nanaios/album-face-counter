// デスクトップ版に同梱する処理部（Python）を desktop/backend に作る。
//   node scripts/build-backend.mjs
// uv で「どこに置いても動く Python」（python-build-standalone）を取得し、
// uv.lock どおりの依存ライブラリとアプリ本体を入れる。uv が必要。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(desktop, '..');
const out = path.join(desktop, 'backend');
const tmp = path.join(desktop, '.build-tmp');
const isWin = process.platform === 'win32';

function run(cmd, args) {
  console.log(`> ${cmd} ${args.join(' ')}`);
  execFileSync(cmd, args, { stdio: 'inherit', cwd: repo });
}
function rm(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

rm(out);
rm(tmp);
fs.mkdirSync(tmp, { recursive: true });
fs.mkdirSync(out, { recursive: true });

// 1) Python 本体
const version = fs.readFileSync(path.join(repo, '.python-version'), 'utf8').trim();
const installDir = path.join(tmp, 'python');
// --no-bin / --no-registry: PATH やレジストリには登録しない（このフォルダの中だけに置く）
run('uv', ['python', 'install', version, '--install-dir', installDir, '--no-bin', '--no-registry']);
const real = fs.readdirSync(installDir).find((n) => /^cpython-\d+\.\d+\.\d+/.test(n) && !fs.lstatSync(path.join(installDir, n)).isSymbolicLink());
if (!real) throw new Error(`Python が見つかりません: ${installDir}`);
const pyHome = path.join(out, 'python');
fs.renameSync(path.join(installDir, real), pyHome);
const py = isWin ? path.join(pyHome, 'python.exe') : path.join(pyHome, 'bin', 'python3');

// 2) 依存ライブラリ（uv.lock の版のまま）と、アプリ本体
const req = path.join(tmp, 'requirements.txt');
run('uv', ['export', '--frozen', '--no-dev', '--no-emit-project', '--format', 'requirements.txt', '-o', req]);
const pip = ['pip', 'install', '--python', py, '--break-system-packages', '--link-mode', 'copy', '--compile-bytecode'];
run('uv', [...pip, '-r', req]);
run('uv', [...pip, '--no-deps', repo]);

// 3) 使わない標準ライブラリを外して小さくする
const lib = isWin ? path.join(pyHome, 'Lib') : path.join(pyHome, 'lib', `python${version}`);
for (const d of ['test', 'idlelib', 'turtledemo', 'tkinter', 'ensurepip']) rm(path.join(lib, d));
const site = path.join(lib, 'site-packages');
for (const n of fs.readdirSync(site)) if (/^pip(-.*\.dist-info)?$/.test(n)) rm(path.join(site, n));
for (const d of ['include', 'share', 'Scripts', 'libs']) rm(path.join(pyHome, d));
if (isWin) {
  rm(path.join(pyHome, 'tcl'));
  for (const f of ['_tkinter.pyd', 'tcl86t.dll', 'tk86t.dll']) rm(path.join(pyHome, 'DLLs', f));
} else {
  rm(path.join(lib, `config-${version}-x86_64-linux-gnu`));
  for (const n of fs.readdirSync(path.join(pyHome, 'lib'))) {
    if (/^(tcl|tk|itcl|thread)\d/.test(n) || /^lib(tcl|tk)\d/.test(n)) rm(path.join(pyHome, 'lib', n));
  }
}
rm(tmp);

// 4) 動くか確かめる
const check = execFileSync(py, ['-I', '-X', 'utf8', '-c',
  'import album_face_counter, cv2, numpy, onnxruntime, fastapi, uvicorn; print(album_face_counter.__version__)'],
{ encoding: 'utf8' }).trim();
console.log(`処理部を作りました: ${out}（album-face-counter ${check}）`);
