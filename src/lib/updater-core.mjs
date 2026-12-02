// Client-approved release updater for VynGrid. Plain ESM so the worker runs on Node 20 without a TypeScript loader.
import { createHash, createPublicKey, randomUUID, sign, verify } from 'node:crypto'
import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'

export const PACKAGE_LIMIT = 32 * 1024 * 1024
export const ASSET = 'vyngrid-release.json'
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]']
// Changing any of these needs a manual, operator-reviewed upgrade: dependencies, build config, auth, secrets handling and the updater itself.
const immutable = new Set([
  'package.json', 'package-lock.json', 'next.config.ts', 'tsconfig.json', 'postcss.config.mjs',
  'tailwind.config.ts', 'next-env.d.ts', 'src/auth.ts', 'src/auth.config.ts', 'src/proxy.ts',
  'src/lib/admin-password.server.ts', 'src/lib/credentials.server.ts', 'src/lib/config.server.ts',
  'src/lib/updater-core.mjs', 'src/app/api/settings/updater/route.ts', 'src/app/api/health/route.ts',
])
const REQUIRED_GUARDS = ['package.json', 'package-lock.json', 'src/auth.ts', 'src/lib/updater-core.mjs']
const PHASES = ['verified', 'approved', 'revalidating', 'backing_up', 'stopping', 'applying', 'building',
  'restarting', 'health_checking', 'installed', 'rolling_back', 'rolled_back', 'failed', 'manual_recovery']
const FINAL = new Set(['verified', 'failed', 'installed', 'rolled_back'])

export const sha256 = data => createHash('sha256').update(data).digest('hex')
const object = value => typeof value === 'object' && value !== null && !Array.isArray(value)
const isCommit = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)

function safeName(name) {
  if (typeof name !== 'string' || name.length > 240 || !/^[a-zA-Z0-9_@()[\]./-]+$/.test(name) ||
    name.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.') ||
      /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(part))) {
    throw new Error('Release contains an unsafe path.')
  }
}

/** Classifies a repository path. Anything outside src/, public/, scripts/ and the root build files is never packaged. */
export function pathKind(name) {
  if (typeof name !== 'string') throw new Error('Release contains an unsafe path.')
  if (!immutable.has(name) && !/^(src|public|scripts)\//.test(name)) return 'excluded'
  safeName(name)
  const lower = name.toLowerCase()
  if ([...immutable].some(entry => entry.toLowerCase() === lower) || lower.startsWith('scripts/') ||
    /(^|\/)migrations?(\/|[.-])/.test(lower)) return 'guard'
  if (/^src\/(app|lib|types|components|hooks)\/.*\.(tsx?|jsx?|mjs|css)$/.test(name) ||
    /^public\/.*\.(svg|png|jpe?g|webp|ico|gif|woff2?)$/.test(name)) return 'application'
  return 'guard'
}

function hashMap(value, kind) {
  if (!object(value) || Object.keys(value).length > 10000) throw new Error('Invalid release file manifest.')
  const seen = new Set()
  for (const [name, hash] of Object.entries(value)) {
    if (pathKind(name) !== kind || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new Error('Invalid or protected release path.')
    }
    const folded = name.toLowerCase()
    if (seen.has(folded)) throw new Error('Case-colliding release paths.')
    seen.add(folded)
  }
  return value
}

export function readManifest(envelope, publicKey) {
  if (!object(envelope) || typeof envelope.manifest !== 'string' || typeof envelope.signature !== 'string' ||
    Buffer.byteLength(envelope.manifest) > PACKAGE_LIMIT ||
    createPublicKey(publicKey).asymmetricKeyType !== 'ed25519' ||
    !verify(null, Buffer.from(envelope.manifest), publicKey, Buffer.from(envelope.signature, 'base64'))) {
    throw new Error('Release manifest signature is not trusted.')
  }
  const m = JSON.parse(envelope.manifest)
  const c = object(m) ? m.compatibility : null
  if (!object(m) || m.protocol !== 1 || m.product !== 'vyngrid' || typeof m.version !== 'string' ||
    !/^v?\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(m.version) || !isCommit(m.commit) ||
    typeof m.publishedAt !== 'string' || !Number.isFinite(Date.parse(m.publishedAt)) ||
    !object(c) || c.dataCompatible !== true || c.rollbackSafe !== true ||
    !Array.isArray(c.from) || !c.from.every(isCommit) || typeof c.statement !== 'string' || !c.statement.trim()) {
    throw new Error('Invalid release metadata or missing publisher-confirmed data/rollback compatibility.')
  }
  hashMap(m.files, 'application')
  const guards = hashMap(m.guards, 'guard')
  if (!REQUIRED_GUARDS.every(name => guards[name])) {
    throw new Error('Release is missing required dependency, authentication or updater guards.')
  }
  return m
}

export function readPackage(text, publicKey) {
  if (Buffer.byteLength(text) > PACKAGE_LIMIT) throw new Error('Release package exceeds size limit.')
  const envelope = JSON.parse(text)
  const manifest = readManifest(envelope, publicKey)
  if (!object(envelope.files) || Object.keys(envelope.files).length !== Object.keys(manifest.files).length) {
    throw new Error('Package inventory does not match manifest.')
  }
  for (const [name, hash] of Object.entries(manifest.files)) {
    const encoded = envelope.files[name]
    if (typeof encoded !== 'string' || Buffer.from(encoded, 'base64').toString('base64') !== encoded ||
      sha256(Buffer.from(encoded, 'base64')) !== hash) throw new Error(`Package checksum failed: ${name}`)
  }
  return { envelope, manifest }
}

async function absent(filename) {
  try { await fs.lstat(filename); return false }
  catch (error) { if (error?.code === 'ENOENT') return true; throw error }
}

async function checkedPath(root, name) {
  safeName(name)
  let current = root
  const parts = name.split('/')
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i])
    if (await absent(current)) continue
    const stat = await fs.lstat(current)
    if (stat.isSymbolicLink() || (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) {
      throw new Error(`Non-regular or linked path: ${name}`)
    }
  }
  return current
}

async function localHash(root, name) {
  const filename = await checkedPath(root, name)
  return await absent(filename) ? null : sha256(await fs.readFile(filename))
}

export async function compareRelease(root, baseline, next) {
  const result = { added: [], changed: [], deleted: [], conflicts: [], blockers: [] }
  if (next.commit === baseline.commit) result.blockers.push('This release is already installed.')
  if (!next.compatibility.from.includes(baseline.commit)) result.blockers.push('Publisher has not confirmed data compatibility with the installed commit.')
  for (const name of new Set([...Object.keys(baseline.guards), ...Object.keys(next.guards)])) {
    if (baseline.guards[name] !== next.guards[name]) result.blockers.push(`Dependency, migration or protected file changed: ${name}`)
  }
  for (const name of new Set([...Object.keys(baseline.files), ...Object.keys(next.files)])) {
    const oldHash = baseline.files[name], newHash = next.files[name]
    if (!oldHash) result.added.push(name)
    else if (!newHash) result.deleted.push(name)
    else if (oldHash !== newHash) result.changed.push(name)
    try { if (await localHash(root, name) !== (oldHash ?? null)) result.conflicts.push(name) }
    catch { result.conflicts.push(`${name} (unreadable or unsafe path)`) }
  }
  for (const [name, hash] of Object.entries(baseline.guards)) {
    try { if (await localHash(root, name) !== hash) result.conflicts.push(name) }
    catch { result.conflicts.push(`${name} (unreadable or unsafe path)`) }
  }
  return result
}

/** Signs the given repository files. `names` should come from `git ls-files` of a clean checkout. */
export async function packageRelease(root, names, metadata, privateKey) {
  const files = {}, guards = {}, payload = {}
  for (const name of [...names].sort()) {
    const kind = pathKind(name)
    if (kind === 'excluded') continue
    const bytes = await fs.readFile(await checkedPath(root, name))
    if (kind === 'guard') guards[name] = sha256(bytes)
    else { files[name] = sha256(bytes); payload[name] = bytes.toString('base64') }
  }
  const manifest = JSON.stringify({ ...metadata, files, guards })
  const text = JSON.stringify({ manifest, signature: sign(null, Buffer.from(manifest), privateKey).toString('base64'), files: payload })
  readPackage(text, createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString())
  return text
}

function outside(root, filename) {
  const relative = path.relative(root, path.resolve(filename))
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
}

export async function loadConfig() {
  const filename = process.env.VYNGRID_UPDATER_CONFIG
  if (!filename) return null
  const config = JSON.parse(await fs.readFile(filename, 'utf8'))
  const commands = object(config) ? config.commands : null
  if (!path.isAbsolute(filename) || !object(config) || typeof config.root !== 'string' || !path.isAbsolute(config.root) ||
    typeof config.stateDir !== 'string' || !path.isAbsolute(config.stateDir) ||
    typeof config.repository !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(config.repository) ||
    typeof config.publicKey !== 'string' || typeof config.enabled !== 'boolean' ||
    !Array.isArray(config.approverUsernames) || !config.approverUsernames.every(name => typeof name === 'string' && name.trim()) ||
    !object(commands) || !['stop', 'build', 'start'].every(key => Array.isArray(commands[key]) && commands[key].length > 0 &&
      commands[key].every(arg => typeof arg === 'string' && arg.length > 0)) ||
    typeof config.healthUrl !== 'string' || typeof config.appOrigin !== 'string') {
    throw new Error('Invalid updater operator configuration.')
  }
  if (await fs.realpath(config.root) !== path.resolve(config.root) ||
    await fs.realpath(config.stateDir) !== path.resolve(config.stateDir)) throw new Error('Updater directories must not be symlinks.')
  if (!outside(config.root, filename) || !outside(config.root, config.stateDir)) {
    throw new Error('Updater configuration and state must be outside the application.')
  }
  const health = new URL(config.healthUrl)
  if (health.protocol !== 'http:' || !LOOPBACK.includes(health.hostname) || health.username || health.password) {
    throw new Error('Updater health URL must use loopback HTTP.')
  }
  const origin = new URL(config.appOrigin)
  if (origin.origin !== config.appOrigin || origin.username || origin.password ||
    (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && LOOPBACK.includes(origin.hostname)))) {
    throw new Error('Updater appOrigin must be an explicit HTTPS origin (or loopback HTTP for local testing).')
  }
  return config
}

export function installationBlock(config) {
  if (!config.enabled) return 'Installation is disabled by the operator.'
  const v = config.validation
  if (!object(v) || v.platform !== process.platform || v.protocol !== 1 || typeof v.evidence !== 'string' || !v.evidence.trim()) {
    return 'Target-platform installation, failure and rollback validation has not been recorded.'
  }
  return null
}

/** The single VynGrid administrator may approve only when the host operator lists that username. */
export function authorizeApprover(config, username) {
  if (typeof username !== 'string' || !config.approverUsernames.includes(username)) {
    throw new Error('Only an administrator listed by the host operator (approverUsernames) can approve host updates.')
  }
  return username
}

export async function atomicJson(filename, value) {
  const temp = `${filename}.${randomUUID()}.tmp`
  const file = await fs.open(temp, 'wx', 0o600)
  try { await file.writeFile(JSON.stringify(value)); await file.sync() } finally { await file.close() }
  await fs.rename(temp, filename)
  if (process.platform !== 'win32') {
    const directory = await fs.open(path.dirname(filename), 'r')
    try { await directory.sync() } finally { await directory.close() }
  }
}

export async function lockState(config) {
  const lock = path.join(config.stateDir, 'lock')
  try { await fs.mkdir(lock, { mode: 0o700 }) }
  catch (error) {
    if (error?.code === 'EEXIST') throw new Error('Updater is locked. An active worker or interrupted operation requires operator inspection.')
    throw error
  }
  await atomicJson(path.join(lock, 'owner.json'), { pid: process.pid, at: new Date().toISOString() })
  return async () => { await fs.unlink(path.join(lock, 'owner.json')); await fs.rmdir(lock) }
}

export async function isLocked(config) {
  return !await absent(path.join(config.stateDir, 'lock'))
}

export async function readCheck(config) {
  const filename = path.join(config.stateDir, 'check.json')
  return await absent(filename) ? null : JSON.parse(await fs.readFile(filename, 'utf8'))
}

export async function getJob(config) {
  const filename = path.join(config.stateDir, 'status.json')
  if (await absent(filename)) return null
  const job = JSON.parse(await fs.readFile(filename, 'utf8'))
  const valid = object(job) && typeof job.id === 'string' && /^[a-f0-9-]{36}$/.test(job.id) && PHASES.includes(job.phase) &&
    Number.isFinite(Date.parse(job.updatedAt)) && Number.isFinite(Date.parse(job.expiresAt)) &&
    /^[a-f0-9]{64}$/.test(job.digest) && /^[a-f0-9]{64}$/.test(job.baselineDigest) &&
    object(job.release) && typeof job.release.version === 'string' && isCommit(job.release.commit) &&
    typeof job.release.publishedAt === 'string' && object(job.changes) &&
    ['added', 'changed', 'deleted', 'conflicts', 'blockers'].every(key => Array.isArray(job.changes[key]) &&
      job.changes[key].every(value => typeof value === 'string')) &&
    (job.approvedBy === undefined || typeof job.approvedBy === 'string')
  if (!valid) throw new Error('Durable updater status is invalid. Operator inspection is required.')
  return job
}

async function saveJob(config, job, phase, error) {
  job.phase = phase
  job.updatedAt = new Date().toISOString()
  job.error = error
  await atomicJson(path.join(config.stateDir, 'status.json'), job)
}

export async function installed(config) {
  const baseline = JSON.parse(await fs.readFile(path.join(config.stateDir, 'baseline.json'), 'utf8'))
  return { baseline, manifest: readManifest(baseline, config.publicKey) }
}

function githubHeaders(accept) {
  const token = process.env.VYNGRID_RELEASE_TOKEN
  return { Accept: accept, ...(token ? { Authorization: `Bearer ${token}` } : {}) }
}

export async function readLimitedText(response, limit = PACKAGE_LIMIT) {
  if (!response.body) throw new Error('Request or release download returned an empty body.')
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.length
      if (size > limit) throw new Error('Request or release download exceeds size limit.')
      chunks.push(Buffer.from(value))
    }
  } finally { await reader.cancel() }
  return Buffer.concat(chunks).toString('utf8')
}

export async function latestPackage(config) {
  const response = await fetch(`https://api.github.com/repos/${config.repository}/releases/latest`,
    { headers: githubHeaders('application/vnd.github+json'), signal: AbortSignal.timeout(30000) })
  if (!response.ok) throw new Error(`GitHub release check failed (HTTP ${response.status}).`)
  const release = await response.json()
  if (!object(release) || release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)) {
    throw new Error('GitHub did not return a stable published release.')
  }
  const assets = release.assets.filter(asset => object(asset) && asset.name === ASSET)
  if (assets.length !== 1 || typeof assets[0].id !== 'number' || typeof assets[0].size !== 'number' || assets[0].size > PACKAGE_LIMIT) {
    throw new Error(`Published release ${release.tag_name ?? ''} has no valid ${ASSET} package.`)
  }
  const download = await fetch(`https://api.github.com/repos/${config.repository}/releases/assets/${assets[0].id}`,
    { headers: githubHeaders('application/octet-stream'), signal: AbortSignal.timeout(30000) })
  if (!download.ok) throw new Error(`Release download failed (HTTP ${download.status}).`)
  const text = await readLimitedText(download)
  if (readPackage(text, config.publicKey).manifest.version !== release.tag_name) throw new Error('Release tag does not match signed version.')
  return text
}

export async function verifyCandidate(config, text) {
  const previous = await getJob(config)
  if (previous && !FINAL.has(previous.phase)) throw new Error('An approval, installation or manual recovery is already pending.')
  const { baseline, manifest: base } = await installed(config)
  const { manifest: next } = readPackage(text, config.publicKey)
  const changes = await compareRelease(config.root, base, next)
  const now = new Date()
  const job = {
    id: randomUUID(), phase: 'verified', updatedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 15 * 60 * 1000).toISOString(),
    release: { version: next.version, commit: next.commit, publishedAt: next.publishedAt },
    digest: sha256(JSON.stringify(JSON.parse(text))), baselineDigest: sha256(baseline.manifest), changes,
  }
  await atomicJson(path.join(config.stateDir, 'candidate.json'), JSON.parse(text))
  await saveJob(config, job, 'verified')
  return job
}

/** Read-only check: downloads, verifies and compares the latest release. Never changes application files. */
export async function checkLatest(config, fetchPackage = latestPackage) {
  const unlock = await lockState(config)
  try {
    const previous = await getJob(config)
    if (previous && !FINAL.has(previous.phase)) throw new Error('An installation or recovery is pending.')
    try {
      const job = await verifyCandidate(config, await fetchPackage(config))
      await atomicJson(path.join(config.stateDir, 'check.json'), { status: 'verified', at: job.updatedAt })
      return job
    } catch (error) {
      await atomicJson(path.join(config.stateDir, 'check.json'), {
        status: 'failed', at: new Date().toISOString(), error: error instanceof Error ? error.message : 'Release check failed.',
      })
      throw error
    }
  } finally { await unlock() }
}

export async function approveCandidate(config, id, username) {
  const unlock = await lockState(config)
  try {
    const blocker = installationBlock(config)
    if (blocker) throw new Error(blocker)
    authorizeApprover(config, username)
    if ((await readCheck(config))?.status === 'failed') throw new Error('The latest release check failed. Verify again before approval.')
    const job = await getJob(config)
    if (!job || job.id !== id || job.phase !== 'verified' || Date.parse(job.expiresAt) <= Date.now()) {
      throw new Error('Verification is missing, superseded or expired. Verify again.')
    }
    if (job.changes.blockers.length || job.changes.conflicts.length) throw new Error('Release has blockers or local conflicts.')
    job.approvedBy = username
    job.approvedAt = new Date().toISOString()
    await saveJob(config, job, 'approved')
    return job
  } finally { await unlock() }
}

class CommandTimeout extends Error {}

async function runCommand(config, argv, log, commit) {
  const output = await fs.open(log, 'a', 0o600)
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(argv[0], argv.slice(1), {
        cwd: config.root, shell: false, stdio: ['ignore', output.fd, output.fd],
        env: { ...process.env, ...(commit ? { VYNGRID_BUILD_COMMIT: commit } : {}) },
        detached: process.platform !== 'win32',
      })
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        if (process.platform === 'win32') child.kill('SIGKILL')
        else if (child.pid) process.kill(-child.pid, 'SIGKILL')
      }, 10 * 60 * 1000)
      child.once('error', error => { clearTimeout(timer); reject(error) })
      child.once('close', code => {
        clearTimeout(timer)
        if (code === 0 && !timedOut) resolve()
        else reject(timedOut ? new CommandTimeout('Updater command timed out.') : new Error(`Updater command failed (exit ${code}). See protected worker log.`))
      })
    })
  } finally { await output.close() }
}

export async function verifyHealth(config, commit, attempts = 10) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetch(config.healthUrl, { signal: AbortSignal.timeout(3000), cache: 'no-store' })
      const body = await response.json()
      if (response.ok && object(body) && body.status === 'ok' && body.commit === commit) return
    } catch { /* Retry transient connection failures during restart. */ }
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw new Error('Application health check failed or returned the wrong release commit.')
}

async function verifyStopped(config) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try { await fetch(config.healthUrl, { signal: AbortSignal.timeout(3000), cache: 'no-store' }) }
    catch (error) {
      const cause = object(error) && object(error.cause) ? error.cause : null
      if (cause?.code === 'ECONNREFUSED' || (Array.isArray(cause?.errors) && cause.errors.length &&
        cause.errors.every(e => e?.code === 'ECONNREFUSED'))) return
      throw new Error('Could not confirm the application stopped. Recovery requires operator inspection.')
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  throw new Error('Application still responds after the stop command.')
}

async function copyRegularTree(source, target) {
  const stat = await fs.lstat(source)
  if (stat.isSymbolicLink()) throw new Error('Build backup contains a symlink.')
  if (stat.isDirectory()) {
    await fs.mkdir(target, { recursive: true, mode: 0o700 })
    for (const name of await fs.readdir(source)) await copyRegularTree(path.join(source, name), path.join(target, name))
  } else if (stat.isFile()) {
    await fs.copyFile(source, target)
  } else throw new Error('Build backup contains a non-regular file.')
}

export async function installApproved(config) {
  const unlock = await lockState(config)
  let keepLock = false
  try {
    const job = await getJob(config)
    if (!job || job.phase !== 'approved') return
    const blocker = installationBlock(config)
    if (blocker) { await saveJob(config, job, 'failed', blocker); return }
    let stopped = false, modified = false, backedUp = false, hadBuild = false
    let base, affected = []
    const backup = path.join(config.stateDir, `backup-${job.id}`)
    const buildDir = path.join(config.root, '.next')
    const log = path.join(backup, 'worker.log')
    try {
      await saveJob(config, job, 'revalidating')
      if (!job.approvedBy || Date.parse(job.expiresAt) <= Date.now()) throw new Error('Installation approval is invalid or expired.')
      authorizeApprover(config, job.approvedBy)
      const text = await fs.readFile(path.join(config.stateDir, 'candidate.json'), 'utf8')
      if (sha256(text) !== job.digest) throw new Error('Approved package changed.')
      const { envelope, manifest: next } = readPackage(text, config.publicKey)
      const current = await installed(config)
      base = current.manifest
      if (sha256(current.baseline.manifest) !== job.baselineDigest) throw new Error('Installed baseline changed after verification.')
      const changes = await compareRelease(config.root, base, next)
      if (changes.blockers.length || changes.conflicts.length) throw new Error('Revalidation detected conflicts or protected changes.')
      affected = [...changes.added, ...changes.changed, ...changes.deleted]

      await saveJob(config, job, 'backing_up')
      await fs.mkdir(backup, { mode: 0o700 })
      await atomicJson(path.join(backup, 'baseline.json'), current.baseline)
      await atomicJson(path.join(backup, 'inventory.json'), { affected, baseline: base.files, job })
      for (const name of affected) {
        if (!base.files[name]) continue
        const destination = path.join(backup, 'files', ...name.split('/'))
        await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
        await fs.copyFile(await checkedPath(config.root, name), destination)
        if (sha256(await fs.readFile(destination)) !== base.files[name]) throw new Error('Affected-file backup checksum failed.')
      }
      hadBuild = !await absent(buildDir)
      if (hadBuild) await copyRegularTree(buildDir, path.join(backup, 'build'))
      backedUp = true

      // A failed stop is ambiguous, so from here on every failure goes through recovery.
      stopped = true
      await saveJob(config, job, 'stopping')
      await runCommand(config, config.commands.stop, log)
      await verifyStopped(config)
      const afterStop = await compareRelease(config.root, base, next)
      if (afterStop.blockers.length || afterStop.conflicts.length) throw new Error('Files changed while stopping the application.')

      await saveJob(config, job, 'applying')
      modified = true
      for (const name of affected) {
        const destination = await checkedPath(config.root, name)
        if (!next.files[name]) await fs.unlink(destination)
        else {
          await fs.mkdir(path.dirname(destination), { recursive: true })
          await fs.writeFile(destination, Buffer.from(envelope.files[name], 'base64'))
        }
      }
      await saveJob(config, job, 'building')
      await runCommand(config, config.commands.build, log, next.commit)
      if ((await fs.lstat(buildDir)).isSymbolicLink()) throw new Error('Build directory is a symlink.')
      await saveJob(config, job, 'restarting')
      await runCommand(config, config.commands.start, log)
      await saveJob(config, job, 'health_checking')
      await verifyHealth(config, next.commit)
      // The new baseline is committed only after the new release is healthy.
      await atomicJson(path.join(config.stateDir, 'baseline.json'), { manifest: envelope.manifest, signature: envelope.signature })
      await saveJob(config, job, 'installed')
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Installation failed.'
      if (error instanceof CommandTimeout && process.platform === 'win32') {
        keepLock = true
        await saveJob(config, job, 'manual_recovery', `${message} Windows child-process termination cannot be confirmed; inspect and stop descendants before recovery.`)
        return
      }
      if (!stopped) { await saveJob(config, job, 'failed', message); return }
      try {
        if (!base || !backedUp) throw new Error('A complete backup is unavailable.')
        for (const [name, hash] of Object.entries(base.guards)) {
          if (await localHash(config.root, name) !== hash) throw new Error('Protected files changed; automatic recovery is unsafe.')
        }
        await saveJob(config, job, 'rolling_back', message)
        await runCommand(config, config.commands.stop, log)
        await verifyStopped(config)
        if (modified) {
          const candidate = readPackage(await fs.readFile(path.join(config.stateDir, 'candidate.json'), 'utf8'), config.publicKey)
          for (const name of affected) {
            const hash = await localHash(config.root, name)
            if (hash !== (candidate.manifest.files[name] ?? null) && hash !== (base.files[name] ?? null)) {
              throw new Error('Concurrent file changes make rollback unsafe.')
            }
          }
          for (const name of affected) {
            const destination = await checkedPath(config.root, name)
            if (!base.files[name]) { if (!await absent(destination)) await fs.unlink(destination) }
            else {
              const bytes = await fs.readFile(path.join(backup, 'files', ...name.split('/')))
              if (sha256(bytes) !== base.files[name]) throw new Error('Backup checksum failed.')
              await fs.mkdir(path.dirname(destination), { recursive: true })
              await fs.writeFile(destination, bytes)
            }
          }
          if (!await absent(buildDir)) {
            if ((await fs.lstat(buildDir)).isSymbolicLink()) throw new Error('Build directory became a symlink.')
            await fs.rm(buildDir, { recursive: true })
          }
          if (hadBuild) await copyRegularTree(path.join(backup, 'build'), buildDir)
        }
        const savedBaseline = JSON.parse(await fs.readFile(path.join(backup, 'baseline.json'), 'utf8'))
        readManifest(savedBaseline, config.publicKey)
        if (sha256(savedBaseline.manifest) !== job.baselineDigest) throw new Error('Backup baseline changed.')
        await atomicJson(path.join(config.stateDir, 'baseline.json'), savedBaseline)
        await runCommand(config, config.commands.start, log)
        await verifyHealth(config, base.commit)
        await saveJob(config, job, 'rolled_back', message)
      } catch {
        keepLock = true
        await saveJob(config, job, 'manual_recovery', `${message} Automatic recovery was unsafe or failed; the lock is retained. Inspect the backup and worker log.`)
      }
    }
  } finally { if (!keepLock) await unlock() }
}
