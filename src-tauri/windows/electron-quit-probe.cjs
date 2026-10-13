// Opt-in regression fixture. Uses isolated user data and never exits Codex.
const { app, BrowserWindow, Menu } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const directory = process.argv[2];
fs.mkdirSync(path.join(directory, 'user-data'), { recursive: true });
app.setPath('userData', path.join(directory, 'user-data'));
let window;
let prewarm;
let quitCount = 0;
function report(phase) {
  fs.writeFileSync(path.join(directory, 'state.json'), JSON.stringify({ phase, quitCount }));
}
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  app.on('before-quit', (event) => {
    event.preventDefault();
    quitCount += 1;
    report('quit-received');
  });
  app.on('second-instance', () => {
    window.show();
    window.focus();
    // The native test gives this hidden prewarm window a taskbar style that
    // scores higher than the restored main window.
    prewarm ??= new BrowserWindow({ width: 200, height: 140, show: false, title: '' });
    prewarm.setTitle('');
    report('activated');
  });
  app.whenReady().then(async () => {
    window = new BrowserWindow({ width: 200, height: 140, show: false, frame: false });
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: 'File', submenu: [{ role: 'quit', accelerator: 'Ctrl+Q' }] },
    ]));
    await window.loadURL('data:text/html,<title>Codex quit regression fixture</title>');
    window.show();
    window.hide();
    report('hidden');
    setInterval(() => {
      if (fs.existsSync(path.join(directory, 'stop'))) app.exit(0);
    }, 25);
  });
}
