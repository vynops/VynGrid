// Publisher tool: run in a clean clone of the release tag on the publisher's machine. Never run with keys on the server.
import { execFileSync } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { ASSET, packageRelease } from '../src/lib/updater-core.mjs'

const git = args => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
if (git(['status', '--porcelain']).trim()) throw new Error('Publish releases only from a clean checkout, including untracked files.')
const commit = git(['rev-parse', 'HEAD']).trim()
const names = git(['ls-files', '-z']).split('\0').filter(Boolean)
const { RELEASE_VERSION: version, RELEASE_COMPATIBLE_FROM: from = '', RELEASE_COMPATIBILITY_STATEMENT: statement,
  RELEASE_SIGNING_KEY_FILE: keyFile, RELEASE_OUTPUT: output = ASSET } = process.env
if (!version || !statement || !keyFile || process.env.RELEASE_DATA_COMPATIBLE !== 'true' || process.env.RELEASE_ROLLBACK_SAFE !== 'true') {
  throw new Error('Set RELEASE_VERSION, RELEASE_SIGNING_KEY_FILE, RELEASE_COMPATIBILITY_STATEMENT, RELEASE_DATA_COMPATIBLE=true and RELEASE_ROLLBACK_SAFE=true. RELEASE_COMPATIBLE_FROM lists installed commit SHAs this release can upgrade.')
}
const text = await packageRelease(process.cwd(), names, {
  protocol: 1, product: 'vyngrid', version, commit, publishedAt: new Date().toISOString(),
  compatibility: { from: from.split(',').map(value => value.trim()).filter(Boolean), dataCompatible: true, rollbackSafe: true, statement },
}, await readFile(keyFile, 'utf8'))
await writeFile(output, text, { flag: 'wx', mode: 0o600 })
const manifest = JSON.parse(JSON.parse(text).manifest)
console.log(`Signed ${output}: ${manifest.version} ${commit.slice(0, 12)}, ${Object.keys(manifest.files).length} application files, ${Object.keys(manifest.guards).length} guards.`)
