// Only the temporary Linux copy uses this entry. Playwright forces --password-store=basic
// after processing command line arguments, which disables Electron safeStorage on Linux.
const { app } = require('electron');
app.commandLine.removeSwitch('password-store');
app.commandLine.appendSwitch('password-store', 'gnome-libsecret');
require('../../dist-electron/main.cjs');
