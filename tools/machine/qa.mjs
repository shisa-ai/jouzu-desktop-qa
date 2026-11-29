#!/usr/bin/env node
// One command for a test machine: check it, fetch the package under test, run the round.
//
//   node tools/machine/qa.mjs check   --role <role> [--version <version>]
//   node tools/machine/qa.mjs package --role <role> --version <version>
//   node tools/machine/qa.mjs run     --role <role> --version <version> [--trial]
//
// Everything lives in one fixed folder, QA_HOME (default: <home>/jouzu-qa), made by
// tools/machine/setup.ps1 (Windows) or tools/machine/setup.sh (macOS, Linux):
//   tools/                portable Node.js, GitHub CLI and (Windows) 7-Zip; never on PATH
//   repo/                 this repository, downloaded as an archive (.qa-commit names the commit)
//   rounds/<commit>/      this repository at the commit a frozen plan names
//   gh-config/            the GitHub CLI's sign-in for QA, apart from the account's own
//   browsers/             Playwright's Chromium (PLAYWRIGHT_BROWSERS_PATH)
//   credentials.env       NAME=value lines, readable only by this account, never in the repository
//   packages/<version>/   the release assets, checked against SHA256SUMS.txt, and the unpacked app
//   product/<version>/    the product's desktop extensions of that version
//   runs/<version>/<role>/  the run folder (results, evidence); never committed
// Nothing is installed on the machine and nothing is added to PATH, so the product under test
// sees the machine as it is (a machine without Git stays without Git). No Git is needed.
// Nothing here names a machine or a person. Credentials are read from the environment first,
// then from credentials.env; their values are never printed.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { ROLES, ROLE_REQUIREMENTS, platformName, roleProblems } from '../../harness/run/common.mjs';

const PRODUCT_REPO = 'shisa-ai/jouzu-desktop';
export const CREDENTIALS = [
  ['GH_TOKEN', 'reads the product release assets (not needed when gh is signed in under QA_HOME/gh-config)', 'optional'],
  ['QA_BOT_TOKEN', 'files FAILs and ERRORs as issues (the QA bot; Issues read and write on the product and QA repositories only)'],
  ['JOUZU_QA_SHISA_KEY', 'IMG-001 (paid QA account)'],
  ['JOUZU_QA_SHISA_FREE_KEY', 'IMG-002 (free QA account)'],
  ['JOUZU_QA_CHATGPT_AUTH', 'IMG-001 (ChatGPT QA account entry, JSON)'],
];
const repoRoot = resolve(import.meta.dirname, '..', '..');
const qaHome = resolve(process.env.QA_HOME ?? join(homedir(), 'jouzu-qa'));
const [command, ...rest] = process.argv.slice(2);
const args = Object.fromEntries(rest.reduce((pairs, item, index, all) => item.startsWith('--') ? [...pairs, [item.slice(2), all[index + 1] && !all[index + 1].startsWith('--') ? all[index + 1] : true]] : pairs, []));

if (!['check', 'package', 'run'].includes(command)) usage();
if (!ROLES.includes(args.role)) usage(`--role must be one of ${ROLES.join(', ')}`);
if (command !== 'check' && typeof args.version !== 'string') usage('--version <version> is required');
const role = args.role;
const version = typeof args.version === 'string' ? args.version : null;

function usage(problem) {
  if (problem) console.error(problem);
  console.error('usage: node tools/machine/qa.mjs check|package|run --role <role> [--version <version>] [--trial]');
  process.exit(2);
}
const windows = process.platform === 'win32';
const have = (name, ...probe) => spawnSync(name, probe.length ? probe : ['--version'], { stdio: 'ignore' }).status === 0;
/** The portable tools in QA_HOME/tools. None is looked up on PATH. */
const ghPath = join(qaHome, 'tools', 'gh', 'bin', windows ? 'gh.exe' : 'gh');
const sevenZipPath = join(qaHome, 'tools', '7zip', '7z.exe');
const npmCli = windows ? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js') : join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
const ghEnv = () => ({ ...process.env, GH_CONFIG_DIR: join(qaHome, 'gh-config'), ...(loadCredentials().GH_TOKEN ? { GH_TOKEN: loadCredentials().GH_TOKEN } : {}) });
/** Where a command name is found on PATH, or null: a fact about what the product under test can see. */
function onPath(name) {
  for (const dir of (process.env.PATH ?? process.env.Path ?? '').split(delimiter).filter(Boolean)) for (const ext of windows ? ['.exe', '.cmd', '.bat'] : ['']) if (existsSync(join(dir, name + ext))) return join(dir, name + ext);
  return null;
}

/** credentials.env: NAME=value per line. The environment wins. */
export function loadCredentials(file = join(qaHome, 'credentials.env'), env = process.env) {
  const found = {};
  if (existsSync(file)) for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m && m[2] && !m[2].startsWith('#')) found[m[1]] = m[2].replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1');
  }
  for (const [name] of CREDENTIALS) if (env[name]) found[name] = env[name];
  return found;
}
function planOf(v) {
  // QA_PLAN: the plan file of the copy that started this round (a frozen plan's commit is older than the plan).
  const file = process.env.QA_PLAN && existsSync(process.env.QA_PLAN) ? process.env.QA_PLAN : join(repoRoot, 'release-checks', v, 'plan.json');
  return existsSync(file) ? { file, plan: JSON.parse(readFileSync(file, 'utf8')) } : null;
}
function elevated() {
  if (process.platform === 'win32') { try { execFileSync('net', ['session'], { stdio: 'ignore' }); return true; } catch { return false; } }
  return typeof process.getuid === 'function' && process.getuid() === 0;
}
// ---- check: everything a run needs, each line OK / MISSING / NOTE. Exit 0 only when nothing is MISSING. ----
function check() {
  const lines = [];
  const ok = (what) => lines.push(['OK', what]);
  const missing = (what, fix) => lines.push(['MISSING', fix ? `${what}. ${fix}` : what]);
  const note = (what) => lines.push(['NOTE', what]);
  const want = ROLE_REQUIREMENTS[role];
  ok(`QA_HOME ${qaHome === resolve(join(homedir(), 'jouzu-qa')) ? '<home>/jouzu-qa' : '(set by QA_HOME)'}`);
  if (resolve(repoRoot) !== resolve(join(qaHome, 'repo'))) note('this copy of the repository is not QA_HOME/repo; the round runs from QA_HOME/repo');
  for (const problem of roleProblems(role, { ...process.env, ABN_UPDATE_FROM_RELEASE: 'x', ABN_UPDATE_FROM_RC: 'x', ABN_UPDATE_TO: 'x' })) missing(problem);
  if (want.platform === platformName()) ok(`platform ${want.platform}`);
  const major = Number(process.versions.node.split('.')[0]);
  major >= 22 ? ok(`Node.js ${process.versions.node}`) : missing(`Node.js 22 or later (this is ${process.versions.node})`, 'Run the setup script again');
  resolve(process.execPath).startsWith(resolve(qaHome)) ? ok('Node.js from QA_HOME/tools') : note('Node.js is not the portable one in QA_HOME/tools');
  have(ghPath) ? ok('GitHub CLI in QA_HOME/tools') : missing('GitHub CLI in QA_HOME/tools, to download the release assets', 'Run the setup script again');
  if (have(ghPath)) {
    const probe = version ? ['api', `repos/${PRODUCT_REPO}/releases/tags/v${version}`, '--jq', '.tag_name'] : ['api', `repos/${PRODUCT_REPO}`, '--jq', '.full_name'];
    spawnSync(ghPath, probe, { stdio: 'ignore', env: ghEnv() }).status === 0 ? ok(`the product releases can be read${version ? ` (v${version} exists)` : ''}`) : missing(`the product releases cannot be read${version ? ` or v${version} does not exist` : ''}`, 'Set GH_TOKEN in QA_HOME/credentials.env, or sign in once with the GitHub CLI in QA_HOME/tools with GH_CONFIG_DIR set to QA_HOME/gh-config (README "Test machines")');
  }
  if (platformName() === 'windows') have(sevenZipPath, 'i') ? ok('7-Zip in QA_HOME/tools') : missing('7-Zip in QA_HOME/tools, to unpack the Windows installer', 'Run the setup script again');
  for (const name of ['git', 'node', 'gh']) { const found = onPath(name); if (found) note(`${name} is on this account's PATH (${found.replace(homedir(), '<home>')}): the product under test can see it. QA does not use it.`); }
  if (platformName() === 'linux') for (const tool of [['xvfb-run', '-h'], ['dbus-run-session', '--version'], ['WebKitWebDriver', '--version']]) have(...tool) ? ok(tool[0]) : missing(tool[0], 'Run the setup script again');
  existsSync(join(repoRoot, 'node_modules', 'yaml')) ? ok('npm packages') : missing('npm packages', 'Run the setup script again');
  const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(qaHome, 'browsers');
  existsSync(browsers) && readdirSync(browsers).some(name => name.startsWith('chromium')) ? ok('Playwright Chromium') : missing('Playwright Chromium in QA_HOME/browsers', 'Run the setup script again');
  elevated() ? missing('this account is an administrator or root; the runner refuses it (docs/QA.md 5.3)', 'Use a normal user account') : ok('normal user account');
  const credentials = loadCredentials();
  for (const [name, use, optional] of CREDENTIALS) credentials[name] ? ok(`${name} is set`) : optional ? note(`${name} is not set: ${use}`) : missing(`${name} is not set: ${use}`, `Put it in QA_HOME/credentials.env (README "Credentials")`);
  try { const fs = statfsSync(qaHome); const freeGB = fs.bavail * fs.bsize / 1e9; freeGB >= 20 ? ok(`${freeGB.toFixed(0)} GB free`) : missing(`only ${freeGB.toFixed(1)} GB free; a round needs 20 GB`); } catch { note('free disk space could not be read'); }
  if (version) {
    const found = planOf(version);
    if (!found) missing(`no plan for ${version}`, `Add release-checks/${version}/plan.json`);
    else {
      const { plan } = found;
      plan.frozen && plan.qaCommit ? ok(`plan ${plan.planId ?? version} is frozen at ${plan.qaCommit.slice(0, 7)}`) : note(`plan ${plan.planId ?? version} is not frozen: only a trial run (--trial) is possible`);
      if (plan.roles && !plan.roles[role]) missing(`the plan for ${version} has no role ${role}`);
      if (role === 'windows-upgrade' && !(plan.updateFrom?.release && plan.updateFrom?.rc)) missing('the plan names no updateFrom.release and updateFrom.rc for the update cases');
    }
  }
  for (const [state, what] of lines) console.log(`${state.padEnd(7)} ${what}`);
  const bad = lines.filter(([state]) => state === 'MISSING').length;
  console.log(bad ? `\n${bad} thing(s) missing. Nothing was run.` : '\nThis machine is ready for the role.');
  return bad === 0;
}

// ---- package: the release assets of <version>, checked and unpacked, and the env the runner needs. ----
function gh(...argv) { execFileSync(ghPath, argv, { stdio: 'inherit', env: ghEnv() }); }
function sha256(file) { return createHash('sha256').update(readFileSync(file)).digest('hex'); }
function download(v, pattern, folder) {
  mkdirSync(folder, { recursive: true });
  const asset = () => readdirSync(folder).find(name => new RegExp(`^${pattern.replace(/[.]/g, '\\.').replace(/\*/g, '.*')}$`).test(name));
  if (!asset()) gh('release', 'download', `v${v}`, '-R', PRODUCT_REPO, '-p', pattern, '-p', 'SHA256SUMS.txt', '-D', folder, '--clobber');
  const name = asset();
  if (!name) throw new Error(`v${v} has no asset ${pattern}`);
  const sums = existsSync(join(folder, 'SHA256SUMS.txt')) ? readFileSync(join(folder, 'SHA256SUMS.txt'), 'utf8') : '';
  const line = sums.split(/\r?\n/).find(row => row.trim().endsWith(name));
  if (!line) throw new Error(`SHA256SUMS.txt of v${v} does not list ${name}`);
  if (line.trim().split(/\s+/)[0].toLowerCase() !== sha256(join(folder, name))) throw new Error(`the checksum of ${name} does not match SHA256SUMS.txt`);
  return join(folder, name);
}
function extensions(v) {
  const folder = join(qaHome, 'product', v);
  const target = join(folder, 'packaging', 'desktop', 'extensions');
  if (!existsSync(target)) {
    // The product's source archive of that tag (no Git): only the extensions folder is kept.
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    const archive = join(folder, 'source.tar.gz');
    writeFileSync(archive, execFileSync(ghPath, ['api', `repos/${PRODUCT_REPO}/tarball/v${v}`], { env: ghEnv(), maxBuffer: 1 << 30 }));
    execFileSync('tar', ['-xzf', archive, '-C', folder, '--strip-components=1'], { stdio: 'inherit' });
    rmSync(archive);
    if (!existsSync(target)) throw new Error(`v${v} of the product has no packaging/desktop/extensions`);
  }
  return target;
}
function preparePackage() {
  const folder = join(qaHome, 'packages', version);
  const env = { ABN_UPDATE_TO: version, ABN_EXTENSIONS: extensions(version) };
  const platform = platformName();
  if (platform === 'windows') {
    const setup = download(version, '*_x64-setup.exe', folder);
    const unpacked = join(folder, 'unpacked');
    if (!existsSync(unpacked)) execFileSync(sevenZipPath, ['x', '-y', `-o${unpacked}`, setup], { stdio: 'ignore' });
    env.ABN_INSTALL = unpacked;
    env.ABN_SETUP = setup;   // INST-005 installs it into a throwaway folder
    if (role === 'windows-upgrade') {
      const { plan } = planOf(version);
      env.ABN_UPDATE_FROM_RELEASE = download(plan.updateFrom.release, '*_x64-setup.exe', join(qaHome, 'packages', plan.updateFrom.release));
      env.ABN_UPDATE_FROM_RC = download(plan.updateFrom.rc, '*_x64-setup.exe', join(qaHome, 'packages', plan.updateFrom.rc));
    }
  } else if (platform === 'macos') {
    const dmg = download(version, '*_aarch64.dmg', folder);
    const app = join(folder, 'app', 'Jouzu Desktop.app');
    if (!existsSync(app)) {
      const mount = join(folder, 'mount');
      mkdirSync(mount, { recursive: true });
      execFileSync('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mount, dmg], { stdio: 'ignore' });
      try { mkdirSync(join(folder, 'app'), { recursive: true }); cpSync(join(mount, 'Jouzu Desktop.app'), app, { recursive: true, verbatimSymlinks: true }); }
      finally { execFileSync('hdiutil', ['detach', mount], { stdio: 'ignore' }); }
    }
    env.ABN_INSTALL = join(app, 'Contents', 'Resources');
    env.ABN_APP = join(app, 'Contents', 'MacOS', 'jouzu-desktop');
  } else {
    const deb = download(version, '*_amd64.deb', folder);
    const unpacked = join(folder, 'unpacked');
    if (!existsSync(unpacked)) execFileSync('dpkg', ['-x', deb, unpacked], { stdio: 'inherit' });
    env.ABN_INSTALL = join(unpacked, 'usr', 'lib', 'Jouzu Desktop');
  }
  writeFileSync(join(folder, `env-${role}.json`), JSON.stringify(env, null, 2) + '\n');
  console.log(`Package ${version} ready for ${role}: ${join(folder, `env-${role}.json`)}`);
  return env;
}

// ---- run: the round's plan at its frozen commit, as a normal user, results in QA_HOME/runs. ----
function run() {
  const found = planOf(version);
  if (!found) usage(`no plan release-checks/${version}/plan.json`);
  const { file, plan } = found;
  const trial = args.trial === true;
  if (!trial && !(plan.frozen && plan.qaCommit)) { console.error(`The plan for ${version} is not frozen. Freeze it (plan "frozen" and "qaCommit"), or pass --trial for a run that files nothing.`); process.exit(2); }
  if (!trial && commitOf(repoRoot) !== plan.qaCommit) {
    // The round runs the commit its plan froze: that commit's copy, fetched once into QA_HOME/rounds.
    const round = roundCopy(plan.qaCommit);
    const again = spawnSync(process.execPath, [join(round, 'tools', 'machine', 'qa.mjs'), ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, QA_HOME: qaHome, QA_PLAN: file } });
    process.exit(again.status ?? 1);
  }
  if (!check()) process.exit(2);
  const { GH_TOKEN: _readToken, ...credentials } = loadCredentials();
  const env = { ...process.env, ...credentials, ...preparePackage(), PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(qaHome, 'browsers'), QA_COMMIT: commitOf(repoRoot) ?? '' };
  // Nothing of QA_HOME on the PATH the product sees.
  for (const key of ['PATH', 'Path']) if (env[key]) env[key] = env[key].split(delimiter).filter(dir => !resolve(dir).startsWith(resolve(qaHome))).join(delimiter);
  const out = join(qaHome, 'runs', version, role);
  const argv = [join(repoRoot, 'harness', 'run', 'run-suite.mjs'), '--version', version, '--out', out, '--role', role, '--plan', file];
  if (plan.baselineVersion) argv.push('--baseline', plan.baselineVersion);
  if (trial) argv.push('--no-issues');
  console.log(`\nRunning ${version} as ${role}${trial ? ' (trial: no issues filed)' : ''}. Results: ${out}`);
  const linux = platformName() === 'linux';
  const result = spawnSync(linux ? 'xvfb-run' : process.execPath, linux ? ['-a', process.execPath, ...argv] : argv, { env, cwd: repoRoot, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}

/** The commit a copy of this repository is: its .qa-commit (written by setup or roundCopy). */
function commitOf(root) {
  const file = join(root, '.qa-commit');
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : null;
}
/** This repository at <commit>, in QA_HOME/rounds/<commit>, with its npm packages. Downloaded once. */
function roundCopy(commit) {
  const folder = join(qaHome, 'rounds', commit);
  if (commitOf(folder) === commit) return folder;
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  const archive = join(qaHome, 'rounds', `${commit}.tar.gz`);
  writeFileSync(archive, execFileSync(ghPath, ['api', `repos/shisa-ai/jouzu-desktop-qa/tarball/${commit}`], { env: ghEnv(), maxBuffer: 1 << 30 }));
  execFileSync('tar', ['-xzf', archive, '-C', folder, '--strip-components=1'], { stdio: 'inherit' });
  rmSync(archive);
  execFileSync(process.execPath, [npmCli, 'install', '--no-audit', '--no-fund'], { cwd: folder, stdio: 'inherit' });
  writeFileSync(join(folder, '.qa-commit'), commit + '\n');
  return folder;
}

if (command === 'check') process.exit(check() ? 0 : 1);
if (command === 'package') { if (!check()) process.exit(2); preparePackage(); }
if (command === 'run') run();
