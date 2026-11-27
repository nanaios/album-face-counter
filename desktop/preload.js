'use strict';
// 画面（処理部のページ）から使える、デスクトップ版だけの機能
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('afcDesktop', {
  // 印刷用に組んだページをPDFに保存する → { path } / { canceled } / { error }
  savePdf: (name) => ipcRenderer.invoke('afc:save-pdf', String(name)),
  // 背景色も含めて印刷する → { success, reason }
  print: () => ipcRenderer.invoke('afc:print'),
  // 保存したファイルをエクスプローラーで表示する
  showItem: (file) => ipcRenderer.invoke('afc:show-item', String(file)),
});
