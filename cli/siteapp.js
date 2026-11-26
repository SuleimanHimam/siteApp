#!/usr/bin/env node
'use strict';
/**
 * The `siteapp` command line.
 *
 *   siteapp install ./siteapp.config.json   install from a manifest (section 5)
 *   siteapp install https://example.com     install a URL directly
 *                                           --name, --icon, --offline, --no-desktop
 *   siteapp init [dir]                      scaffold a siteapp.config.json
 *   siteapp validate ./siteapp.config.json  check a manifest without installing
 *   siteapp list                            what is installed
 *   siteapp launch <id|slug>                run an installed app
 *   siteapp uninstall <id|slug>             remove one, data and all
 *   siteapp open [url]                      browser mode
 *   siteapp launcher                        the Program Launcher
 *   siteapp where                           print the data locations
 *
 * Commands that only touch JSON run in plain Node. Anything that renders an
 * icon or opens a window is handed to the Electron binary.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const manifestLib = require(path.join(ROOT, 'src/main/core/manifest'));
const registry = require(path.join(ROOT, 'src/main/core/registry'));
const { paths } = require(path.join(ROOT, 'src/main/core/paths'));

/* ------------------------------------------------------------------ util */

const colour = process.stdout.isTTY && !process.env.NO_COLOR;
const c = {
  dim: (s) => (colour ? `[2m${s}[0m` : s),
  bold: (s) => (colour ? `[1m${s}[0m` : s),
  green: (s) => (colour ? `[32m${s}[0m` : s),
  red: (s) => (colour ? `[31m${s}[0m` : s),
  yellow: (s) => (colour ? `[33m${s}[0m` : s),
  cyan: (s) => (colour ? `[36m${s}[0m` : s),
};

function fail(message, code = 1) {
  console.error(`${c.red('error')} ${message}`);
  process.exit(code);
}

/** Locate the Electron binary that runs the app. */
function electronBinary() {
  if (process.env.SITEAPP_EXE) return process.env.SITEAPP_EXE;
  // A packaged install ships its own executable next to this script.
  const packaged = path.join(ROOT, process.platform === 'win32' ? 'SiteApp.exe' : 'SiteApp');
  if (fs.existsSync(packaged)) return packaged;
  try {
    const binary = require('electron');
    if (typeof binary === 'string' && fs.existsSync(binary)) return binary;
  } catch {
    /* electron is a devDependency; it may not be installed */
  }
  return null;
}

/**
 * Run the app with the given arguments.
 * @param {boolean} wait block until it exits (used by install/uninstall)
 */
function runApp(args, { wait = false, detached = false } = {}) {
  const binary = electronBinary();
  if (!binary) {
    fail(
      'could not find the SiteApp runtime.\n' +
        '       Run `npm install` in the project, or set SITEAPP_EXE to the executable.',
    );
  }
  const argv = [ROOT, ...args];
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  if (wait) {
    const result = spawnSync(binary, argv, { stdio: 'inherit', env });
    return result.status ?? 1;
  }
  const child = spawn(binary, argv, {
    stdio: 'ignore',
    detached: detached || process.platform !== 'win32',
    env,
  });
  child.unref();
  return 0;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** exp;
  return `${value >= 10 || exp === 0 ? Math.round(value) : value.toFixed(1)} ${units[exp]}`;
}

/* -------------------------------------------------------------- commands */

function cmdHelp() {
  console.log(`
${c.bold('siteapp')} - turn websites into installable programs

${c.bold('Usage')}
  siteapp <command> [options]

${c.bold('Commands')}
  ${c.cyan('install')} <manifest|url>   Install a site-app. Accepts a siteapp.config.json
                            path or a plain URL.
      --desktop             also create a desktop shortcut
      --name <name>         override the app name (URL form only)

  ${c.cyan('init')} [dir]               Write a starter siteapp.config.json.
      --url <url>           start_url to put in it
      --name <name>         app name

  ${c.cyan('validate')} <manifest>      Check a manifest and print what it resolves to.
  ${c.cyan('list')}                     List installed site-apps.
      --json                machine-readable output
  ${c.cyan('launch')} <id|slug>         Launch an installed site-app.
  ${c.cyan('uninstall')} <id|slug>      Remove an app, its data and its shortcuts.
  ${c.cyan('open')} [url]               Open browser mode.
  ${c.cyan('launcher')}                 Open the Program Launcher.
  ${c.cyan('where')}                    Print where SiteApp keeps its data.

${c.dim('Docs: see README.md and SiteApp-Browser-Documentation.md')}
`);
}

function cmdInstall(args) {
  const target = args._[0];
  if (!target) fail('install needs a manifest path or a URL.\n       siteapp install ./siteapp.config.json');

  const looksLikeUrl = /^https?:\/\//i.test(target) || (!fs.existsSync(target) && /\./.test(target) && !target.endsWith('.json'));

  let manifestPath = target;
  let temporary = null;

  if (looksLikeUrl) {
    // Build a throwaway manifest so the URL form and the file form share a path.
    const result = manifestLib.validate({
      start_url: target,
      name: args.name,
      icon: typeof args.icon === 'string' ? args.icon : undefined,
      offline: typeof args.offline === 'string' ? args.offline : undefined,
    });
    if (!result.ok) fail(`that URL is not usable:\n       ${result.errors.join('\n       ')}`);
    temporary = path.join(os.tmpdir(), `siteapp-cli-${Date.now()}.json`);
    fs.writeFileSync(temporary, JSON.stringify(manifestLib.toPortable(result.value), null, 2));
    manifestPath = temporary;
    console.log(`Installing ${c.bold(result.value.name)} from ${result.value.start_url}…`);
  } else {
    if (!fs.existsSync(manifestPath)) fail(`no such file: ${manifestPath}`);
    const result = manifestLib.readFile(manifestPath);
    if (!result.ok) fail(`${manifestPath} is not a valid manifest:\n       ${result.errors.join('\n       ')}`);
    for (const warning of result.warnings) console.log(`${c.yellow('note')} ${warning}`);
    console.log(`Installing ${c.bold(result.value.name)}…`);
  }

  const flags = [`--install=${path.resolve(manifestPath)}`];
  // A desktop shortcut is the default; --no-desktop turns it off.
  if (args.desktop) flags.push('--desktop-shortcut');
  else if (args['no-desktop']) flags.push('--no-desktop-shortcut');
  const code = runApp(flags, { wait: true });

  if (temporary) {
    try {
      fs.unlinkSync(temporary);
    } catch {
      /* best effort */
    }
  }
  process.exit(code);
}

function cmdInit(args) {
  const dir = path.resolve(args._[0] || process.cwd());
  const file = path.join(dir, 'siteapp.config.json');
  if (fs.existsSync(file) && !args.force) {
    fail(`${file} already exists. Pass --force to overwrite.`);
  }
  fs.mkdirSync(dir, { recursive: true });

  const name = args.name || path.basename(dir).replace(/[-_]+/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
  const template = {
    name,
    short_name: manifestLib.shortenAtWord(name, 18),
    start_url: args.url || 'http://localhost:3000',
    icon: './icon-512.png',
    window: { width: 1200, height: 800, resizable: true, chrome: 'none' },
    permissions: ['notifications'],
    offline: 'none',
    category: 'development',
    platforms: ['desktop'],
    dev: { liveReload: true, watch: ['./src'], openDevTools: false },
  };

  fs.writeFileSync(file, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
  console.log(`${c.green('created')} ${file}`);
  console.log(`\nEdit it, then run:\n  ${c.cyan(`siteapp install ${path.relative(process.cwd(), file) || file}`)}`);
}

function cmdValidate(args) {
  const file = args._[0];
  if (!file) fail('validate needs a manifest path.');
  const result = manifestLib.readFile(file);

  for (const warning of result.warnings) console.log(`${c.yellow('warning')} ${warning}`);
  if (!result.ok) {
    for (const error of result.errors) console.error(`${c.red('error')}   ${error}`);
    process.exit(1);
  }
  console.log(`${c.green('valid')}   ${path.resolve(file)}\n`);
  console.log(JSON.stringify(manifestLib.toPortable(result.value), null, 2));
  console.log(`\n${c.dim(`id: ${result.value.id}   slug: ${result.value.slug}`)}`);
}

function cmdList(args) {
  const apps = registry.list();
  if (args.json) {
    console.log(JSON.stringify(apps, null, 2));
    return;
  }
  if (!apps.length) {
    console.log('No site-apps installed yet.');
    console.log(`\nTry: ${c.cyan('siteapp install https://example.com')}`);
    return;
  }

  const rows = apps.map((app) => ({
    name: app.name,
    slug: app.slug || '',
    url: app.manifest.start_url,
    category: app.manifest.category || '',
  }));
  const width = (key) => Math.max(key.length, ...rows.map((r) => String(r[key]).length));
  const widths = { name: width('name'), slug: width('slug'), category: width('category') };

  console.log(
    c.dim(
      `${'NAME'.padEnd(widths.name)}  ${'SLUG'.padEnd(widths.slug)}  ${'CATEGORY'.padEnd(widths.category)}  URL`,
    ),
  );
  for (const row of rows) {
    console.log(
      `${c.bold(row.name.padEnd(widths.name))}  ${row.slug.padEnd(widths.slug)}  ${row.category.padEnd(
        widths.category,
      )}  ${c.dim(row.url)}`,
    );
  }
  console.log(`\n${apps.length} app${apps.length === 1 ? '' : 's'} in ${c.dim(paths.root)}`);
}

function resolveApp(needle) {
  if (!needle) fail('which app? Pass an id or slug - see `siteapp list`.');
  const record = registry.find(needle);
  if (!record) fail(`no installed app matches "${needle}". Run \`siteapp list\` to see what is installed.`);
  return record;
}

function cmdLaunch(args) {
  const record = resolveApp(args._[0]);
  console.log(`Launching ${c.bold(record.name)}…`);
  runApp([`--siteapp=${record.id}`]);
}

function cmdUninstall(args) {
  const record = resolveApp(args._[0]);
  if (!args.yes) {
    console.log(`This permanently deletes ${c.bold(record.name)}'s data, cache and shortcuts.`);
    console.log(`Re-run with ${c.cyan('--yes')} to confirm.`);
    process.exit(1);
  }
  process.exit(runApp([`--uninstall=${record.id}`], { wait: true }));
}

function cmdOpen(args) {
  const url = args._[0];
  runApp(url ? [`--url=${url}`] : []);
}

function cmdLauncher() {
  runApp(['--launcher']);
}

function cmdWhere() {
  const entries = [
    ['data root', paths.root],
    ['registry', paths.registry],
    ['apps', paths.apps],
    ['logs', paths.logs],
  ];
  const width = Math.max(...entries.map(([label]) => label.length));
  for (const [label, value] of entries) {
    const exists = fs.existsSync(value);
    console.log(`${label.padEnd(width)}  ${value} ${exists ? c.dim('(exists)') : c.dim('(not created yet)')}`);
  }
  const apps = registry.list();
  if (apps.length) {
    let total = 0;
    const { dirSize } = require(path.join(ROOT, 'src/main/core/stats'));
    for (const app of apps) total += dirSize(paths.appDir(app.id));
    console.log(`\n${apps.length} app(s), ${formatBytes(total)} on disk`);
  }
}

/* ------------------------------------------------------------------ main */

/** Minimal flag parser: --flag, --key value, and positionals. */
function parse(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      args._.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args[key] = next;
      i++;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parse(rest);

  // The CLI and the app share one data directory, so they share its upgrades.
  try {
    require(path.join(ROOT, 'src/main/core/migrate')).run();
  } catch (err) {
    console.error(`${c.yellow('warn')} could not upgrade installed data: ${err.message}`);
  }

  switch (command) {
    case 'install':
    case 'i':
      return cmdInstall(args);
    case 'init':
      return cmdInit(args);
    case 'validate':
    case 'check':
      return cmdValidate(args);
    case 'list':
    case 'ls':
      return cmdList(args);
    case 'launch':
    case 'run':
      return cmdLaunch(args);
    case 'uninstall':
    case 'remove':
    case 'rm':
      return cmdUninstall(args);
    case 'open':
    case 'browse':
      return cmdOpen(args);
    case 'launcher':
    case 'dashboard':
      return cmdLauncher();
    case 'where':
    case 'paths':
      return cmdWhere();
    case 'help':
    case '--help':
    case '-h':
    case undefined:
      return cmdHelp();
    case '--version':
    case '-v':
      return console.log(require(path.join(ROOT, 'package.json')).version);
    default:
      console.error(`${c.red('error')} unknown command "${command}"`);
      cmdHelp();
      process.exit(1);
  }
}

main();
