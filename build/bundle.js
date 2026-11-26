#!/usr/bin/env node
'use strict';
/**
 * Build one setup file for one website.
 *
 * The output is not "SiteApp, which can open your site". It is your site, as a
 * Windows program: its own name, its own icon, its own entry in Add/Remove
 * Programs, and a desktop shortcut that opens it directly. Nothing on screen
 * says SiteApp.
 *
 *   node build/bundle.js --url https://example.com --name "My System"
 *   node build/bundle.js --url http://10.0.0.5:8080/#/login \
 *        --name "الديوان الإلكتروني" \
 *        --with "C:\\Downloads\\scan-agent.exe"
 *
 * Options
 *   --url <url>          the site to wrap                          (required)
 *   --name <name>        what the program is called                (default: from the site)
 *   --icon <file>        art to use instead of the site's own
 *   --with <file>        an installer to run as part of this one   (repeatable)
 *   --version <x.y.z>    the program's version                     (default: 1.0.0)
 *   --offline <mode>     none | cache-first | stale-while-revalidate
 *   --out <dir>          where to write the setup                  (default: dist)
 *
 * How it works: the site is installed once into a throwaway SiteApp home, which
 * is what renders the icon and settles the manifest. Those two artefacts are
 * copied into `build/seed/`, electron-builder packs that folder into the app's
 * resources, and src/main/core/seed.js installs it on first run. Anything given
 * with --with is packed alongside and run by the installer, so the client gets
 * one file and one install.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SEED = path.join(ROOT, 'build', 'seed');

/* ------------------------------------------------------------------ args */

function parseArgs(argv) {
  const args = { with: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    if (key === 'with') args.with.push(String(value));
    else args[key] = value;
  }
  return args;
}

function fail(message) {
  console.error(`error  ${message}`);
  process.exit(1);
}

/* ------------------------------------------------------------- the build */

/** Install the site into a throwaway home, purely to settle its manifest and icon. */
function harvest(args) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'siteapp-bundle-'));
  const cli = path.join(ROOT, 'cli', 'siteapp.js');

  const flags = [cli, 'install', String(args.url), '--no-desktop'];
  if (args.name) flags.push('--name', String(args.name));
  if (args.icon) flags.push('--icon', String(args.icon));
  if (args.offline) flags.push('--offline', String(args.offline));

  console.log(`> reading ${args.url}`);
  const run = spawnSync(process.execPath, flags, {
    env: { ...process.env, SITEAPP_HOME: home, ELECTRON_RUN_AS_NODE: '' },
    encoding: 'utf8',
  });
  if (run.status !== 0) {
    console.error(run.stdout || '');
    console.error(run.stderr || '');
    fail('could not read that site.');
  }

  const registryFile = path.join(home, 'registry.json');
  if (!fs.existsSync(registryFile)) fail('the install produced no registry.');
  const apps = Object.values(JSON.parse(fs.readFileSync(registryFile, 'utf8')).apps || {});
  if (!apps.length) fail('the install produced no app.');
  return { home, record: apps[0] };
}

/** Copy the manifest, its icon, and any bundled installers into build/seed. */
function writeSeed(record, args) {
  fs.rmSync(SEED, { recursive: true, force: true });
  fs.mkdirSync(SEED, { recursive: true });

  // The portable form: no derived ids, no null-valued keys nobody set.
  const manifestLib = require(path.join(ROOT, 'src', 'main', 'core', 'manifest'));
  const manifest = manifestLib.toPortable(record.manifest);

  const png = record.icons && record.icons.png;
  if (png && fs.existsSync(png)) {
    fs.copyFileSync(png, path.join(SEED, 'icon.png'));
    manifest.icon = 'icon.png';
  }
  const ico = record.icons && record.icons.ico;
  if (ico && fs.existsSync(ico)) fs.copyFileSync(ico, path.join(SEED, 'icon.ico'));

  fs.writeFileSync(path.join(SEED, 'siteapp.config.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const bundled = [];
  if (args.with.length) {
    const dir = path.join(SEED, 'bundled');
    fs.mkdirSync(dir, { recursive: true });
    for (const source of args.with) {
      if (!fs.existsSync(source)) fail(`--with file not found: ${source}`);
      // Spaces and brackets in a filename become quoting problems inside NSIS.
      const safe = path.basename(source).replace(/[^\w.-]+/g, '-');
      fs.copyFileSync(source, path.join(dir, safe));
      bundled.push(safe);
      console.log(`> bundling ${path.basename(source)} (${(fs.statSync(source).size / 1048576).toFixed(1)} MB)`);
    }
  }
  return { manifest, bundled, ico: fs.existsSync(path.join(SEED, 'icon.ico')) };
}

/**
 * An NSIS fragment that runs each bundled installer after ours finishes, and
 * makes no attempt to uninstall them: they are separate programs with their own
 * entries in Add/Remove Programs, and silently removing one would be rude.
 */
function writeNsisInclude(bundled) {
  const file = path.join(ROOT, 'build', 'bundled-installers.nsh');
  if (!bundled.length) {
    fs.rmSync(file, { force: true });
    return null;
  }
  const lines = ['!macro customInstall'];
  for (const name of bundled) {
    lines.push(`  DetailPrint "Running ${name}..."`);
    lines.push(`  ExecWait '"$INSTDIR\\resources\\seed\\bundled\\${name}"'`);
  }
  lines.push('!macroend', '');
  fs.writeFileSync(file, lines.join('\n'), 'utf8');
  return file;
}

function slugify(name) {
  return (
    String(name)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'siteapp'
  );
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.url || args.url === true) fail('--url is required.');

  const { home, record } = harvest(args);
  const { manifest, bundled, ico } = writeSeed(record, args);
  fs.rmSync(home, { recursive: true, force: true });

  const name = String(args.name || manifest.name);
  const slug = slugify(name);
  const version = args.version === undefined || args.version === true ? '1.0.0' : String(args.version);
  const include = writeNsisInclude(bundled);

  const config = {
    appId: `com.siteapp.bundle.${slug}`,
    productName: name,
    // electron-builder reads the version from package.json; override it for
    // this build only rather than editing the file.
    extraMetadata: { version },
    directories: { output: String(args.out || 'dist'), buildResources: 'build' },
    files: ['src/**/*', 'package.json', '!**/*.map'],
    extraResources: [{ from: 'build/seed', to: 'seed' }],
    win: {
      target: [{ target: 'nsis', arch: ['x64'] }],
      artifactName: `${slug}-Setup-\${version}.exe`,
      ...(ico ? { icon: 'build/seed/icon.ico' } : {}),
    },
    nsis: {
      oneClick: false,
      perMachine: false,
      allowToChangeInstallationDirectory: true,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      shortcutName: name,
      ...(include ? { include: 'build/bundled-installers.nsh' } : {}),
    },
  };

  const configFile = path.join(ROOT, 'build', 'bundle.electron-builder.json');
  fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`, 'utf8');

  console.log(`> building ${name} ${version}`);
  // Call electron-builder's entry directly rather than through npx: Node
  // refuses to spawn a .cmd without a shell, and a shell would need this
  // config path quoted on every platform.
  const builderCli = require.resolve('electron-builder/cli.js');
  const builder = spawnSync(
    process.execPath,
    [builderCli, '--config', configFile, '--win'],
    {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
    },
  );
  if (builder.status !== 0) {
    fail(`electron-builder failed${builder.error ? `: ${builder.error.message}` : ` (exit ${builder.status})`}.`);
  }

  const out = path.join(ROOT, String(args.out || 'dist'));
  const setup = fs
    .readdirSync(out)
    .filter((f) => f.startsWith(`${slug}-Setup-`) && f.endsWith('.exe'))
    .map((f) => path.join(out, f))[0];

  console.log('');
  console.log(`  ${setup}`);
  if (setup) console.log(`  ${(fs.statSync(setup).size / 1048576).toFixed(1)} MB`);
  console.log('');
  console.log(`  Installs "${name}", opens ${manifest.start_url}`);
  if (bundled.length) console.log(`  Also runs: ${bundled.join(', ')}`);
}

if (require.main === module) main();
module.exports = { parseArgs, slugify, writeNsisInclude };
