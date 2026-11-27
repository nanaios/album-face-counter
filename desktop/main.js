'use strict';
// 顔カウント＆人物分類（デスクトップ版）
// 同梱の Python（処理部）を起動し、その画面をこの窓に表示する。
const { app, BrowserWindow, Menu, dialog, ipcMain, screen, session, shell } = require('electron');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const APP_TITLE = '顔カウント＆人物分類';
// 毎回同じ番号で起動すると、画面側の自動保存（localStorage）が次回に引き継がれる
const PREFERRED_PORT = 48765;
const START_TIMEOUT_MS = 180000;
const isWin = process.platform === 'win32';

let mainWindow = null;
let backend = null; // { proc, url, modelDir, ready }
let quitting = false;
let logFile = null;
const savedFiles = new Set();

// ------------------------------------------------------------ 処理部（Python）
function backendCommand() {
  // 動作確認用：使う Python を指定できる
  if (process.env.AFC_PYTHON) return { cmd: process.env.AFC_PYTHON, args: ['-X', 'utf8', '-m', 'album_face_counter'] };
  if (app.isPackaged) {
    const base = path.join(process.resourcesPath, 'backend', 'python');
    const py = isWin ? path.join(base, 'python.exe') : path.join(base, 'bin', 'python3');
    // -I: 環境変数やユーザーの設定に左右されないようにする　-X utf8: 出力を UTF-8 に
    return { cmd: py, args: ['-I', '-X', 'utf8', '-m', 'album_face_counter'] };
  }
  // 開発時：リポジトリの uv 環境で動かす
  const repo = path.resolve(__dirname, '..');
  return { cmd: 'uv', args: ['run', '--project', repo, 'python', '-X', 'utf8', '-m', 'album_face_counter'] };
}

function logDir() {
  return path.join(app.getPath('userData'), 'logs');
}

function tailLog() {
  try {
    return fs.readFileSync(logFile, 'utf8').slice(-1500);
  } catch {
    return '';
  }
}

function httpOk(url) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitReady(url, isAlive) {
  const t0 = Date.now();
  while (Date.now() - t0 < START_TIMEOUT_MS && isAlive()) {
    if (await httpOk(`${url}api/status`)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('処理部が応答しません');
}

function startBackend() {
  return new Promise((resolve, reject) => {
    const { cmd, args } = backendCommand();
    fs.mkdirSync(logDir(), { recursive: true });
    logFile = path.join(logDir(), 'backend.log');
    const log = fs.createWriteStream(logFile, { flags: 'w' });
    log.write(`[start] ${new Date().toISOString()} ${cmd} ${args.join(' ')}\n`);

    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('処理部の起動が時間内に終わりませんでした')), START_TIMEOUT_MS);

    let proc;
    try {
      proc = spawn(cmd, [...args, '--desktop', '--port', String(PREFERRED_PORT)], {
        cwd: app.getPath('userData'),
        env: { ...process.env, PYTHONUTF8: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      finish(e);
      return;
    }
    const info = { proc, url: null, modelDir: null, ready: false };
    backend = info;

    let buf = '';
    proc.stdout.on('data', (d) => {
      log.write(d);
      if (info.url && info.modelDir) return;
      buf = (buf + d.toString('utf8')).slice(-8000);
      const m = /AFC_URL (\S+)/.exec(buf);
      const md = /AFC_MODEL_DIR ([^\r\n]+)/.exec(buf);
      if (md) info.modelDir = md[1].trim();
      if (m && !info.url) {
        info.url = m[1];
        waitReady(info.url, () => proc.exitCode === null).then(
          () => {
            info.ready = true;
            finish(null, info);
          },
          (e) => finish(e),
        );
      }
    });
    proc.stderr.on('data', (d) => log.write(d));
    proc.on('error', (e) => {
      log.write(`[error] ${e.message}\n`);
      finish(e);
    });
    proc.on('exit', (code, signal) => {
      log.write(`\n[exit] code=${code} signal=${signal}\n`);
      log.end();
      const wasReady = info.ready;
      if (backend === info) backend = null;
      finish(new Error(`処理部が終了しました（終了コード ${code}）`));
      if (wasReady && !quitting) onBackendCrash();
    });
  });
}

function killTree(pid) {
  try {
    if (isWin) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    else process.kill(pid, 'SIGTERM');
  } catch {
    // すでに終わっている
  }
}

// 処理部を止める。標準入力を閉じると処理部は自分で終了し、残っていれば強制終了する。
// 終わったら（または強制終了したら）解決する。
function stopBackend() {
  const info = backend;
  backend = null;
  if (!info || info.proc.exitCode !== null || info.proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      killTree(info.proc.pid);
      resolve();
    }, 2000);
    info.proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      info.proc.stdin.end();
    } catch {
      // ignore
    }
  });
}

// ------------------------------------------------------------ 窓
function createWindow() {
  const area = screen.getPrimaryDisplay().workAreaSize;
  const win = new BrowserWindow({
    width: Math.min(1440, area.width),
    height: Math.min(920, area.height),
    minWidth: 960,
    minHeight: 620,
    title: APP_TITLE,
    show: false,
    backgroundColor: '#f5f6f8',
    icon: isWin ? undefined : path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  win.once('ready-to-show', () => win.show());
  // 処理部の画面以外へは移動しない（画像を落としたときに画面が切り替わるのも防ぐ）
  win.webContents.on('will-navigate', (e, url) => {
    if (!(backend && backend.url && url.startsWith(backend.url))) e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.on('closed', () => {
    mainWindow = null;
  });
  return win;
}

// 処理部の onnxruntime は「Visual C++ 再頒布可能パッケージ」の DLL を使う（多くの PC には入っている）
const VC_REDIST_URL = 'https://learn.microsoft.com/ja-jp/cpp/windows/latest-supported-vc-redist';
function missingVcRuntime() {
  if (!isWin) return false;
  const sys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  return !['msvcp140.dll', 'msvcp140_1.dll', 'vcruntime140_1.dll'].every((f) => fs.existsSync(path.join(sys32, f)));
}

async function askVcRuntime() {
  const r = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: APP_TITLE,
    message: '「Microsoft Visual C++ 再頒布可能パッケージ（x64）」が必要です。',
    detail: 'このPCには入っていないようです。Microsoft のページから「X64」版をダウンロードしてインストールし、アプリを起動し直してください。',
    buttons: ['ダウンロードページを開く', 'このまま起動してみる', '終了'],
    defaultId: 0,
    cancelId: 2,
  });
  if (r.response === 1) return true;
  if (r.response === 0) await shell.openExternal(VC_REDIST_URL);
  app.quit();
  return false;
}

async function launch() {
  if (!mainWindow) return;
  await mainWindow.loadFile(path.join(__dirname, 'loading.html'));
  if (missingVcRuntime() && !(await askVcRuntime())) return;
  try {
    const info = await startBackend();
    if (mainWindow) await mainWindow.loadURL(info.url);
  } catch (e) {
    await stopBackend();
    if (!quitting) await showStartError(e);
  }
}

async function showStartError(e) {
  if (!mainWindow) return;
  const log = tailLog();
  const hint = /DLL load failed|msvcp140|vcruntime140/i.test(log)
    ? `\n\n「Microsoft Visual C++ 再頒布可能パッケージ（x64）」を入れると直る可能性があります：\n${VC_REDIST_URL}`
    : '';
  const r = await dialog.showMessageBox(mainWindow, {
    type: 'error',
    title: APP_TITLE,
    message: '処理部を起動できませんでした。',
    detail: `${e.message}${hint}\n\n${log}`,
    buttons: ['もう一度', 'ログのフォルダを開く', '終了'],
    defaultId: 0,
    cancelId: 2,
  });
  if (r.response === 0) {
    await launch();
    return;
  }
  if (r.response === 1) await shell.openPath(logDir());
  app.quit();
}

async function onBackendCrash() {
  if (!mainWindow) return;
  const r = await dialog.showMessageBox(mainWindow, {
    type: 'error',
    title: APP_TITLE,
    message: '処理部が止まりました。',
    detail: `起動し直しますか？　作業内容はこのアプリの中に自動で保存されています。\n\n${tailLog()}`,
    buttons: ['起動し直す', '終了'],
    defaultId: 0,
    cancelId: 1,
  });
  if (r.response === 0) await launch();
  else app.quit();
}

// ------------------------------------------------------------ 保存・印刷
function setupDownloads() {
  session.defaultSession.on('will-download', (_e, item) => {
    const name = path.basename(item.getFilename());
    if (process.env.AFC_DEBUG) {
      console.log('[will-download]', name, item.getURL().slice(0, 40));
      item.once('done', (_ev, state) => console.log('[download-done]', state, item.getSavePath()));
    }
    // 動作確認用：保存先を固定して、確認の窓を出さない
    if (process.env.AFC_DOWNLOAD_DIR) {
      item.setSavePath(path.join(process.env.AFC_DOWNLOAD_DIR, name));
      return;
    }
    item.setSaveDialogOptions({ title: '保存', defaultPath: path.join(app.getPath('downloads'), name) });
  });
}

function fromOurPage(e) {
  const url = (e.senderFrame && e.senderFrame.url) || '';
  return !!(backend && backend.url && url.startsWith(backend.url));
}

function safeName(name, fallback) {
  const base = path.basename(String(name || '')).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
  return base || fallback;
}

function setupIpc() {
  ipcMain.handle('afc:save-pdf', async (e, name) => {
    if (!fromOurPage(e)) return { error: 'not allowed' };
    try {
      const data = await e.sender.printToPDF({ preferCSSPageSize: true, printBackground: true });
      const fileName = safeName(name, 'print.pdf').replace(/\.pdf$/i, '') + '.pdf';
      let file;
      if (process.env.AFC_DOWNLOAD_DIR) {
        file = path.join(process.env.AFC_DOWNLOAD_DIR, fileName);
      } else {
        const r = await dialog.showSaveDialog(BrowserWindow.fromWebContents(e.sender), {
          title: 'PDFに保存',
          defaultPath: path.join(app.getPath('documents'), fileName),
          filters: [{ name: 'PDF', extensions: ['pdf'] }],
        });
        if (r.canceled || !r.filePath) return { canceled: true };
        file = r.filePath;
      }
      await fs.promises.writeFile(file, data);
      savedFiles.add(file);
      return { path: file };
    } catch (err) {
      return { error: err.message };
    }
  });
  ipcMain.handle('afc:print', (e) => {
    if (!fromOurPage(e)) return { success: false, reason: 'not allowed' };
    return new Promise((resolve) => {
      e.sender.print({ silent: false, printBackground: true }, (success, reason) => resolve({ success, reason }));
    });
  });
  ipcMain.handle('afc:show-item', (e, file) => {
    if (fromOurPage(e) && savedFiles.has(file)) shell.showItemInFolder(file);
  });
}

// ------------------------------------------------------------ メニュー
function setupMenu() {
  const template = [
    {
      label: 'ファイル',
      submenu: [
        {
          label: 'モデルの保存先を開く',
          click: () => backend && backend.modelDir && shell.openPath(backend.modelDir),
        },
        { label: 'ログのフォルダを開く', click: () => shell.openPath(logDir()) },
        { type: 'separator' },
        { role: 'quit', label: '終了' },
      ],
    },
    {
      label: '表示',
      submenu: [
        { role: 'reload', label: '再読み込み' },
        { role: 'toggleDevTools', label: '開発者ツール' },
        { type: 'separator' },
        { role: 'resetZoom', label: '文字の大きさを戻す' },
        { role: 'zoomIn', label: '文字を大きく' },
        { role: 'zoomOut', label: '文字を小さく' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全画面表示' },
      ],
    },
    {
      label: 'ヘルプ',
      submenu: [
        { label: 'GitHub のページ', click: () => shell.openExternal('https://github.com/nanaios/album-face-counter') },
        {
          label: 'バージョン情報',
          click: () =>
            dialog.showMessageBox(mainWindow, {
              title: APP_TITLE,
              message: `${APP_TITLE}　${app.getVersion()}`,
              detail: [
                `Electron ${process.versions.electron}（Chromium ${process.versions.chrome}）`,
                backend && backend.modelDir ? `モデルの保存先：${backend.modelDir}` : '',
                `ログ：${logDir()}`,
              ].filter(Boolean).join('\n'),
            }),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ------------------------------------------------------------ 起動・終了
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  if (isWin) app.setAppUserModelId('io.github.nanaios.album-face-counter');
  app.whenReady().then(() => {
    setupMenu();
    setupDownloads();
    setupIpc();
    mainWindow = createWindow();
    launch();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => {
    quitting = true;
  });
  app.on('will-quit', (e) => {
    if (!backend) return;
    // 処理部が終わるのを待ってから終了する
    e.preventDefault();
    stopBackend().then(() => app.quit());
  });
}
