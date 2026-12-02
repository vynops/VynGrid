import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  approveCandidate, checkLatest, compareRelease, getJob, installApproved, installed, loadConfig, packageRelease,
  pathKind, readPackage,
} from '../src/lib/updater-core.mjs'

const keys = generateKeyPairSync('ed25519')
const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const C1 = '1'.repeat(40), C2 = '2'.repeat(40)
const meta = (version, commit, from) => ({
  protocol: 1, product: 'vyngrid', version, commit, publishedAt: new Date().toISOString(),
  compatibility: { from, dataCompatible: true, rollbackSafe: true, statement: 'No data changes.' },
})

// Fake app: start spawns a detached health server reporting the commit baked into .next/BUILD by the build command.
const SERVER = `const http=require('http'),fs=require('fs');const port=+process.argv[2];
http.createServer((q,s)=>{let c=null;try{c=fs.readFileSync('.next/BUILD','utf8')}catch{}s.setHeader('content-type','application/json');s.end(JSON.stringify({status:'ok',commit:c}))}).listen(port,'127.0.0.1',()=>fs.writeFileSync('app.pid',String(process.pid)))`
const START = `const {spawn}=require('child_process'),fs=require('fs');try{fs.unlinkSync('app.pid')}catch{}
spawn(process.execPath,['server.cjs',process.argv[1]],{detached:true,stdio:'ignore'}).unref();
const t=Date.now();(function w(){if(fs.existsSync('app.pid'))return;if(Date.now()-t>5000)process.exit(1);setTimeout(w,50)})()`
const STOP = `const fs=require('fs');try{process.kill(+fs.readFileSync('app.pid','utf8'))}catch{}`
const BUILD = `const fs=require('fs');if(fs.existsSync(process.argv[1]))process.exit(3);fs.mkdirSync('.next',{recursive:true});fs.writeFileSync('.next/BUILD',process.env.VYNGRID_BUILD_COMMIT)`

async function freePort() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function write(root, files) {
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true })
    await fs.writeFile(path.join(root, name), text)
  }
}

const v1 = {
  'package.json': '{}', 'package-lock.json': '{}', 'src/auth.ts': 'auth', 'src/lib/updater-core.mjs': 'core',
  'src/app/page.tsx': 'one', 'src/lib/old.ts': 'old', 'config.grid.json': '{"client":true}', '.env.local': 'SECRET=1',
}
const v2 = { ...v1, 'src/app/page.tsx': 'two', 'src/lib/new.ts': 'new' }
delete v2['src/lib/old.ts']

async function fixture(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vyngrid-updater-')))
  const root = path.join(dir, 'app'), stateDir = path.join(dir, 'state'), pub = path.join(dir, 'pub')
  await fs.mkdir(stateDir); await fs.mkdir(pub)
  await write(root, { ...v1, 'server.cjs': SERVER })
  const port = await freePort()
  const failBuild = path.join(dir, 'fail-build')
  const config = {
    enabled: true, root, stateDir, repository: 'vynops/VynGrid', publicKey, approverUsernames: ['admin'],
    healthUrl: `http://127.0.0.1:${port}/api/health`, appOrigin: 'https://grid.example.com',
    validation: { platform: process.platform, protocol: 1, evidence: 'test' },
    commands: { stop: [process.execPath, '-e', STOP], build: [process.execPath, '-e', BUILD, failBuild], start: [process.execPath, '-e', START, String(port)] },
  }
  const configFile = path.join(dir, 'updater.json')
  await fs.writeFile(configFile, JSON.stringify(config))
  process.env.VYNGRID_UPDATER_CONFIG = configFile
  const loaded = await loadConfig()
  const build = async (files, version, commit, from) => {
    await fs.rm(pub, { recursive: true, force: true }); await write(pub, files)
    return packageRelease(pub, Object.keys(files), meta(version, commit, from), privateKey)
  }
  const baseText = await build(v1, 'v1.0.0', C1, [])
  const base = JSON.parse(baseText)
  await fs.writeFile(path.join(stateDir, 'baseline.json'), JSON.stringify({ manifest: base.manifest, signature: base.signature }))
  await write(root, { '.next/BUILD': C1 })
  execFileSync(config.commands.start[0], config.commands.start.slice(1), { cwd: root })
  t.after(async () => {
    try { process.kill(Number(await fs.readFile(path.join(root, 'app.pid'), 'utf8'))) } catch { /* already stopped */ }
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  })
  return { config: loaded, root, stateDir, failBuild, build }
}

test('classifies paths and protects data, secrets, config and dependencies', () => {
  assert.equal(pathKind('src/app/page.tsx'), 'application')
  assert.equal(pathKind('public/logo.svg'), 'application')
  for (const name of ['package.json', 'next.config.ts', 'src/auth.ts', 'src/proxy.ts', 'scripts/x.mjs', 'src/lib/migrations/1.ts']) {
    assert.equal(pathKind(name), 'guard', name)
  }
  for (const name of ['config.grid.json', '.env.local', 'data/product-credentials.enc.json', 'node_modules/x/index.js', '.next/BUILD', 'README.md']) {
    assert.equal(pathKind(name), 'excluded', name)
  }
  assert.throws(() => pathKind('src/app/../../etc/passwd'))
  assert.throws(() => pathKind('src/app/x.ts\r'))
})

test('rejects tampered packages and missing compatibility confirmation', async t => {
  const { build } = await fixture(t)
  const text = await build(v2, 'v1.1.0', C2, [C1])
  const envelope = JSON.parse(text)
  envelope.files['src/app/page.tsx'] = Buffer.from('evil').toString('base64')
  assert.throws(() => readPackage(JSON.stringify(envelope), publicKey), /checksum/)
  const forged = JSON.parse(text)
  forged.manifest = forged.manifest.replace('v1.1.0', 'v9.9.9')
  assert.throws(() => readPackage(JSON.stringify(forged), publicKey), /signature/)
  const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()
  assert.throws(() => readPackage(text, other), /signature/)
})

test('reports added, changed, deleted, conflicts and blockers', async t => {
  const { config, root, build } = await fixture(t)
  const { manifest: base } = await installed(config)
  const next = readPackage(await build({ ...v2, 'package.json': '{"x":1}' }, 'v1.1.0', C2, []), publicKey).manifest
  await fs.writeFile(path.join(root, 'src/app/page.tsx'), 'local edit')
  const report = await compareRelease(root, base, next)
  assert.deepEqual(report.added, ['src/lib/new.ts'])
  assert.deepEqual(report.changed, ['src/app/page.tsx'])
  assert.deepEqual(report.deleted, ['src/lib/old.ts'])
  assert.deepEqual(report.conflicts, ['src/app/page.tsx'])
  assert.ok(report.blockers.some(b => b.includes('data compatibility')))
  assert.ok(report.blockers.some(b => b.includes('package.json')))
})

test('installs an approved release, then rolls back a failed build', async t => {
  const { config, root, stateDir, failBuild, build } = await fixture(t)
  const v2Text = await build(v2, 'v1.1.0', C2, [C1])
  const job = await checkLatest(config, async () => v2Text)
  assert.equal(job.phase, 'verified')
  await assert.rejects(approveCandidate(config, job.id, 'intruder'), /approverUsernames/)
  await approveCandidate(config, job.id, 'admin')
  await installApproved(config)
  assert.equal((await getJob(config)).phase, 'installed', (await getJob(config)).error)
  assert.equal(await fs.readFile(path.join(root, 'src/app/page.tsx'), 'utf8'), 'two')
  await assert.rejects(fs.access(path.join(root, 'src/lib/old.ts')))
  assert.equal(await fs.readFile(path.join(root, 'config.grid.json'), 'utf8'), '{"client":true}')
  assert.equal(await fs.readFile(path.join(root, '.env.local'), 'utf8'), 'SECRET=1')
  assert.equal((await installed(config)).manifest.commit, C2)

  const C3 = '3'.repeat(40)
  const v3 = { ...v2, 'src/app/page.tsx': 'three' }
  const v3Text = await build(v3, 'v1.2.0', C3, [C2])
  const job3 = await checkLatest(config, async () => v3Text)
  await approveCandidate(config, job3.id, 'admin')
  await fs.writeFile(failBuild, '1')
  await installApproved(config)
  const after = await getJob(config)
  assert.equal(after.phase, 'rolled_back', after.error)
  assert.equal(await fs.readFile(path.join(root, 'src/app/page.tsx'), 'utf8'), 'two')
  assert.equal(await fs.readFile(path.join(root, '.next/BUILD'), 'utf8'), C2)
  assert.equal((await installed(config)).manifest.commit, C2)
  await assert.rejects(fs.access(path.join(stateDir, 'lock')))
})

test('blocks approval when local files conflict and when disabled', async t => {
  const { config, root, build } = await fixture(t)
  await fs.writeFile(path.join(root, 'src/app/page.tsx'), 'client hotfix')
  const job = await checkLatest(config, async () => build(v2, 'v1.1.0', C2, [C1]))
  assert.deepEqual(job.changes.conflicts, ['src/app/page.tsx'])
  await assert.rejects(approveCandidate(config, job.id, 'admin'), /conflicts/)
  await assert.rejects(approveCandidate({ ...config, enabled: false }, job.id, 'admin'), /disabled/)
  assert.equal(await fs.readFile(path.join(root, 'src/app/page.tsx'), 'utf8'), 'client hotfix')
})
