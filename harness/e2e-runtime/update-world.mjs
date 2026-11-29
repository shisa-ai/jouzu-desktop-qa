import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// The installed-app world for updates (Windows), isolated like every other world:
//   - the earlier version is installed by its own installer into a throwaway folder (/D=);
//   - the app's data, WebView profile and user folders are throwaway too (LOCALAPPDATA, APPDATA,
//     USERPROFILE point into the case's root; managed_paths.rs reads LOCALAPPDATA);
//   - the update the app downloads installs where the installer's registry entry says the app is,
//     which is that throwaway folder;
//   - afterwards the throwaway installation is removed by the harness: its processes ended, its
//     folder deleted, the registry entries put back. The product's uninstaller is never used to clean up:
//     it deletes Jouzu Desktop's folders under the account's real Local AppData (the Windows known
//     folder, not the LOCALAPPDATA variable the world sets; installer.nsi, Section Uninstall), so on an
//     account with its own Jouzu Desktop it would remove that installation's runtime, app and logs.
//   - a case that tests the uninstaller itself (UPD-003's last step, INST-005) runs it only when the
//     account's real Local AppData has no Jouzu Desktop folder; otherwise that step gives no verdict.
// The machine's own Jouzu Desktop is never moved, closed or changed.
//
// The installer's per-user registry entries have fixed names (the uninstall entry, the install
// location the update follows, the installer language). They are saved before the test installs
// and put back exactly afterwards, so an installation already on the machine keeps its entries.
// The test installs with /NS (no shortcuts), so no shortcut of the machine's own app is touched.
//
// The saved entries are kept outside the case's world but inside the run's own folder
// (QA_REGISTRY_BACKUP; the suite runner sets <run folder>/registry-backup, a lone exam uses
// <ABN_OUT>/registry-backup), one folder per case with a pending.json. Nothing is written to
// the account's own folders. They are put back when the case ends, in the exam's finally as well, and the
// suite runner puts back any that are still pending after a case ended, timed out or crashed,
// before it deletes the world:
//   node harness/e2e-runtime/update-world.mjs --restore-pending
//
//   ABN_UPDATE_FROM_RELEASE  the last release's installer (setup .exe), for UPD-001 and UPD-005
//   ABN_UPDATE_FROM_RC       the previous release candidate's installer, for UPD-002 and UPD-003
//   ABN_UPDATE_TO            the version under test the feed must offer (for example 2.0.0-rc.1)

const PRODUCT = 'Jouzu Desktop';
const UNINSTALL_KEY = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${PRODUCT}`;
const ps = script => execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** The throwaway places of one case. */
export function updatePaths(root) {
  return {
    install: join(root, 'install'),
    localappdata: join(root, 'localappdata'),
    appdata: join(root, 'appdata'),
    profile: join(root, 'profile'),
    managed: join(root, 'localappdata', 'Shisa.ai', 'JouzuDesktop'),
  };
}

const KEYS = [UNINSTALL_KEY, `HKCU\\Software\\Shisa, Inc.\\${PRODUCT}`, 'HKCU\\Software\\Shisa.ai\\JouzuDesktop\\Preferences'];
/** Single values the installer or app writes into shared keys (saved and put back alone, the rest of the key untouched). */
const VALUES = [{ key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', name: PRODUCT }];
function readValue({ key, name }) {
  try {
    const text = execFileSync('reg.exe', ['query', key, '/v', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const m = text.match(new RegExp(`^\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+(REG_\\w+)\\s+(.*)$`, 'm'));
    return m ? { type: m[1], data: m[2].trim() } : null;
  } catch { return null; }
}
function writeValue({ key, name }, saved) {
  if (saved) execFileSync('reg.exe', ['add', key, '/v', name, '/t', saved.type, '/d', saved.data, '/f'], { stdio: 'ignore' });
  else try { execFileSync('reg.exe', ['delete', key, '/v', name, '/f'], { stdio: 'ignore' }); } catch { /* none now */ }
}

/** The account's real Jouzu Desktop folder: the Local AppData known folder, which the product's
 *  uninstaller uses whatever LOCALAPPDATA says (installer.nsi). */
export function accountJouzuFolder() {
  const local = ps('[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)').trim();
  return local ? join(local, 'Shisa.ai', 'JouzuDesktop') : null;
}
/** Why the product's uninstaller may not run on this account, or null when it may. */
export function uninstallerUnsafe() {
  const folder = accountJouzuFolder();
  if (!folder) return 'the account\'s Local AppData folder could not be read';
  if (existsSync(folder)) return 'this account has its own Jouzu Desktop folder in its Local AppData, which the product\'s uninstaller deletes parts of whatever the installation it removes (installer.nsi, Section Uninstall); the uninstaller is not run here';
  return null;
}

/** Where saved registry entries wait until they are put back (outside every case's world). */
export function backupRoot() {
  return resolve(process.env.QA_REGISTRY_BACKUP ?? join(process.env.ABN_OUT ?? process.cwd(), 'registry-backup'));
}

/** Save the installer's fixed registry entries as they are now (an entry that does not exist is saved as absent).
 *  install: the throwaway installation they are saved for, uninstalled again if they are put back later by restorePending. */
export function saveKeys(install) {
  const dir = join(backupRoot(), `${Date.now()}-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  const keys = KEYS.map((key, index) => {
    const file = join(dir, `key-${index}.reg`);
    try { execFileSync('reg.exe', ['export', key, file, '/y'], { stdio: 'ignore' }); return { key, file }; } catch { return { key, file: null }; }
  });
  const values = VALUES.map(value => ({ ...value, saved: readValue(value) }));
  writeFileSync(join(dir, 'pending.json'), `${JSON.stringify({ savedAt: new Date().toISOString(), pid: process.pid, install, keys, values }, null, 2)}\n`);
  return { dir, keys, values };
}
/** Put those entries back exactly as saved, then drop the backup. */
export function restoreKeys(saved) {
  if (!saved) return;
  for (const { key, file } of saved.keys ?? []) {
    try { execFileSync('reg.exe', ['delete', key, '/f'], { stdio: 'ignore' }); } catch { /* none now */ }
    if (file && existsSync(file)) execFileSync('reg.exe', ['import', file], { stdio: 'ignore' });
  }
  for (const value of saved.values ?? []) writeValue(value, value.saved);
  rmSync(saved.dir, { recursive: true, force: true });
}

/** Every backup not yet put back: the throwaway installation removed first, then the entries put back,
 *  newest first, so the oldest backup (the account as it was before any test) is what remains. */
export async function restorePending() {
  const root = backupRoot();
  if (!existsSync(root)) return [];
  const done = [];
  for (const name of readdirSync(root).sort().reverse()) {
    const dir = join(root, name);
    let pending; try { pending = JSON.parse(readFileSync(join(dir, 'pending.json'), 'utf8')); } catch { continue; }
    if (pending.install && existsSync(pending.install)) { try { await removeInstallation({ install: pending.install }); } catch { /* the entries are put back regardless */ } }
    restoreKeys({ dir, keys: pending.keys, values: pending.values });
    done.push({ savedAt: pending.savedAt, install: pending.install });
  }
  return done;
}

/** Processes started from the throwaway installation (the app, its host, its runtimes' Node). */
export function appProcesses(install) {
  const folder = install.toLowerCase().replace(/'/g, "''");
  const text = ps(`Get-CimInstance Win32_Process | Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.ToLower().StartsWith('${folder}')) -or ($_.CommandLine -and $_.CommandLine.ToLower().Contains('${folder}')) } | ForEach-Object { "$($_.ProcessId)|$($_.Name)" }`);
  return text.trim().split(/\r?\n/).filter(Boolean).map(line => { const [pid, name] = line.trim().split('|'); return { pid: Number(pid), name }; });
}
export function endAppProcesses(install) {
  const pids = appProcesses(install).map(row => row.pid);
  if (pids.length) try { execFileSync('taskkill.exe', [...pids.flatMap(pid => ['/PID', String(pid)]), '/T', '/F'], { stdio: 'ignore' }); } catch { /* gone */ }
  return pids.length;
}

/** Run an installer or uninstaller silently and wait for it. */
export async function runSilently(program, args = ['/S'], timeout = 10 * 60_000, env = process.env) {
  const child = spawn(program, args, { stdio: 'ignore', windowsHide: true, env });
  return new Promise((resolveCode, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${program} did not finish within ${timeout / 60_000} min`)); }, timeout);
    child.on('exit', value => { clearTimeout(timer); resolveCode(value); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
  });
}

/** What the registry says is installed for this user. */
export function installedVersion() {
  try {
    const text = execFileSync('reg.exe', ['query', UNINSTALL_KEY, '/v', 'DisplayVersion'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return text.match(/DisplayVersion\s+REG_SZ\s+(\S+)/)?.[1] ?? null;
  } catch { return null; }
}

/** Install the earlier version into the throwaway folder. NSIS takes /D= last and unquoted. */
export async function installInto(installer, paths, env) {
  mkdirSync(paths.install, { recursive: true });
  const code = await runSilently(installer, ['/S', '/NS', `/D=${paths.install}`], 10 * 60_000, env);
  const exe = join(paths.install, `${PRODUCT}.exe`);
  if (!existsSync(exe)) throw new Error(`the installer ended (${code}) without installing ${exe}`);
  return exe;
}

/** Remove the throwaway installation without the product's uninstaller: end its processes and delete its
 *  folder. Its registry entries are put back by restoreKeys; it was installed with /NS, so it has no shortcuts. */
export async function removeInstallation(paths) {
  const until = Date.now() + 120_000;
  while (existsSync(paths.install)) {
    endAppProcesses(paths.install);
    try { rmSync(paths.install, { recursive: true, force: true, maxRetries: 5, retryDelay: 1_000 }); } catch (error) { if (Date.now() > until) throw new Error(`the test installation ${paths.install} could not be deleted: ${error.message}`); }
    if (existsSync(paths.install)) await new Promise(r => setTimeout(r, 1_000));
  }
  return { removed: true };
}

/** Run the product's own silent uninstaller (a case that tests it). Refuses when it is not safe on this account. */
export async function uninstallFrom(paths, env) {
  const unsafe = uninstallerUnsafe();
  if (unsafe) return { removed: false, unsafe };
  endAppProcesses(paths.install);
  const uninstaller = join(paths.install, 'uninstall.exe');
  if (existsSync(uninstaller)) await runSilently(uninstaller, ['/S'], 5 * 60_000, env);
  // The NSIS uninstaller runs from a temporary copy and returns at once: wait for the app to go.
  const exe = join(paths.install, `${PRODUCT}.exe`);
  const until = Date.now() + 120_000;
  while (existsSync(exe) && Date.now() < until) await new Promise(r => setTimeout(r, 1_000));
  return { removed: !existsSync(exe) };
}

/** Start the installed app as a person does, its window open to the test over CDP on port. */
export function startInstalled(paths, env, port, cwd) {
  const child = spawn(join(paths.install, `${PRODUCT}.exe`), [], { env: { ...env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` }, cwd, stdio: 'ignore', detached: true });
  child.unref();
  return child.pid;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename) && process.argv.includes('--restore-pending')) {
  const done = await restorePending();
  for (const item of done) console.log(`put back the registry entries saved ${item.savedAt}${item.install ? ` (test installation ${item.install})` : ''}`);
}
