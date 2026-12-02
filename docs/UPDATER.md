# VynGrid client-approved updater

VynGrid can show its installed release, compare it with the latest signed GitHub release, and, if the host operator turns installation on, install that release after the administrator approves it. **Installation is disabled by default.** If the updater is not configured, Settings shows the installed and latest releases as *unknown*.

## How it works

1. **Publish (publisher laptop).** `npm run release:package` signs a single `vyngrid-release.json` with Ed25519. The file contains the commit, publish date, a SHA-256 for every application file, guard hashes for protected files, and the publisher's data and rollback compatibility confirmation. Upload it to the GitHub release.
2. **Check (read-only).** On *Settings → About & Updates*, **Check latest & verify** downloads the latest stable release package and checks its signature and checksums against the trusted baseline. It then lists the files that would be **added, changed and deleted**, plus **conflicts** (local files that differ from the baseline) and **blockers**. A failed check is recorded and shown as failed. Checking never changes application files.
3. **Approve.** The administrator types `INSTALL THIS RELEASE` and their current password. Approval is accepted only when installation is enabled, target-platform validation has been recorded, the username is in `approverUsernames`, the check is less than 15 minutes old, and the release has no conflicts or blockers.
4. **Install (independent worker).** `npm run updater:worker` holds a durable lock (`<stateDir>/lock`) and writes each phase to `<stateDir>/status.json`. It then:
   1. revalidates the release;
   2. backs up the affected files and `.next`;
   3. stops the app and confirms it has stopped;
   4. writes only the changed application files;
   5. builds with `VYNGRID_BUILD_COMMIT` set;
   6. starts the app;
   7. confirms that `/api/health` reports the new commit.
   
   The new baseline is recorded only after a healthy start. If any step fails, the worker restores the backup and restarts the previous build, as long as that is safe. If it isn't, the worker keeps the lock and sets `manual_recovery`.

### What the updater never touches

- **Blocked releases.** A release is blocked, and must go through a manual upgrade, if it changes any of these:
  - dependency or build files: `package.json`, `package-lock.json`, `next.config.ts`, `tsconfig.json`, Tailwind or PostCSS config;
  - authentication or secrets code: `src/auth*.ts`, `src/proxy.ts`, `src/lib/*.server.ts`;
  - the updater itself, the health route, `scripts/`, or anything under migrations.
- **Never packaged or installed:** client data and configuration: `data/`, `config.grid.json`, `.env*`, `node_modules`, `.next`, docs.
- **Compatibility confirmation required.** A release is also blocked unless the publisher lists the installed commit in `compatibility.from`.

## Publisher setup (once, on the laptop)

```powershell
New-Item -ItemType Directory -Force "$HOME\vyngrid-keys" | Out-Null; Set-Location "$HOME\vyngrid-keys"
node -e "const c=require('crypto'),fs=require('fs');if(fs.existsSync('publisher-private.pem'))throw Error('exists');const k=c.generateKeyPairSync('ed25519');fs.writeFileSync('publisher-public.pem',k.publicKey.export({type:'spki',format:'pem'}),{flag:'wx'});fs.writeFileSync('publisher-private.pem',k.privateKey.export({type:'pkcs8',format:'pem'}),{flag:'wx'});console.log('Fingerprint: '+c.createHash('sha256').update(k.publicKey.export({type:'spki',format:'der'})).digest('hex'))"
icacls publisher-private.pem /inheritance:r /grant:r "${env:USERNAME}:R"
```

Back up the private key offline. Never commit it and never copy it to the server.

## Publishing a release

In a **clean clone of the release tag** (Node 20+):

```powershell
$env:RELEASE_VERSION = "v1.12.3"                     # must equal the GitHub tag
$env:RELEASE_COMPATIBLE_FROM = "<installed 40-char commit SHA>[,<sha>...]"   # empty for the first baseline release
$env:RELEASE_COMPATIBILITY_STATEMENT = "No data or config format changes."
$env:RELEASE_DATA_COMPATIBLE = "true"; $env:RELEASE_ROLLBACK_SAFE = "true"
$env:RELEASE_SIGNING_KEY_FILE = "$HOME\vyngrid-keys\publisher-private.pem"
$env:RELEASE_OUTPUT = "$HOME\vyngrid-release-v1.12.3\vyngrid-release.json"
npm run release:package
```

Upload `vyngrid-release.json` to the GitHub release. Add `VYNGRID_DATA_COMPATIBLE: true` to the release notes for people reading them.

## Host operator setup (server; do not enable without approval)

1. **Create a state directory outside the app**, for example `/home/vyngrid/vyngrid-updater/state`, with mode `700` and owned by `vyngrid`.
2. **Write `/home/vyngrid/vyngrid-updater/updater.json`** with mode `600`:

   ```json
   {
     "enabled": false,
     "root": "/home/vyngrid/vyngrid",
     "stateDir": "/home/vyngrid/vyngrid-updater/state",
     "repository": "vynops/VynGrid",
     "publicKey": "-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----\n",
     "approverUsernames": ["admin"],
     "healthUrl": "http://127.0.0.1:3015/api/health",
     "appOrigin": "https://grid.example.com",
     "commands": {
       "stop": ["pm2", "stop", "vyngrid"],
       "build": ["npm", "run", "build"],
       "start": ["pm2", "start", "vyngrid", "--update-env"]
     }
   }
   ```

   Confirm the public-key fingerprint out of band. `approverUsernames` must contain the VynGrid admin username (`GRID_ADMIN_USER`), because VynGrid has a single administrator account.
3. **Point the app and the worker at the config** with `VYNGRID_UPDATER_CONFIG=/home/vyngrid/vyngrid-updater/updater.json`, and build once with `VYNGRID_BUILD_COMMIT=$(git rev-parse HEAD)` so that `/api/health` reports the commit. If the repository is private, set `VYNGRID_RELEASE_TOKEN` (read-only); keep it in the environment, never in the repo.
4. **Provision the trusted baseline** from the signed package of the release that is installed now. Do this while the updater is still disabled:
   `npm run updater:baseline -- /path/vyngrid-release.json --trust-installed-release`
5. **Run the worker as a separate process:** `pm2 start npm --name vyngrid-updater -- run updater:worker`. Its environment must also contain `VYNGRID_UPDATER_CONFIG`.
6. **Enable installation, only after testing on an isolated copy of the server.** Set `"enabled": true` and add:
   `"validation": { "platform": "linux", "protocol": 1, "evidence": "<date, host, what was tested: install, conflict, failed build rollback>" }`

### Recovery

- **`failed` or `rolled_back`:** the app runs the previous release. Check again when ready.
- **`manual_recovery`** (or any other phase with the lock held): automatic rollback was unsafe or did not work.
  1. Stop the worker.
  2. Inspect `<stateDir>/backup-<id>/` (`files/`, `build/`, `baseline.json`, `worker.log`) and restore what is needed.
  3. Confirm `/api/health`.
  4. Then remove `<stateDir>/lock` and `status.json`.

## Limitations

- **Application files only.** Dependency, build, authentication, migration and updater changes are blocked and need a manual upgrade.
- **Exact match to the baseline.** Any local edit to a release file is a conflict that blocks installation.
- **One administrator.** Approval means password re-entry plus the operator's `approverUsernames` list.
- **No rollback across data changes.** Data stays as it is, so rollback is offered only for releases the publisher marks `dataCompatible` and `rollbackSafe`.
- **Build time.** Building needs the full dev dependencies already installed, and the app is offline while it builds (usually a few minutes).
