import bcrypt from 'bcryptjs'
import { NextRequest, NextResponse } from 'next/server'
import { auth } from '@/auth'
import { getAdminPasswordHash } from '@/lib/admin-password.server'
import {
  approveCandidate, authorizeApprover, checkLatest, getJob, installationBlock, installed, isLocked, loadConfig,
  readCheck, readLimitedText,
} from '@/lib/updater-core.mjs'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const noStore = { 'Cache-Control': 'no-store' }
const approvalAttempts = new Map<string, number[]>()

async function adminName(): Promise<string | null> {
  const session = await auth()
  const name = session?.user?.name
  return name && name === (process.env.GRID_ADMIN_USER ?? 'admin').trim() ? name : null
}

function canApprove(config: { approverUsernames: string[] }, username: string) {
  try { authorizeApprover(config, username); return true } catch { return false }
}

export async function GET() {
  const username = await adminName()
  if (!username) return NextResponse.json({ error: 'Administrator authentication required.' }, { status: 403 })
  try {
    const config = await loadConfig()
    if (!config) {
      return NextResponse.json({
        enabled: false, installed: null, approver: false, disabledReason: 'Disabled by default.',
        error: 'Updater is not configured on this host. Installed and latest releases are unknown.',
      }, { headers: noStore })
    }
    const job = await getJob(config)
    const inRecovery = Boolean(job && !['verified', 'failed', 'approved', 'installed', 'rolled_back'].includes(job.phase))
    const { manifest } = await installed(config)
    const disabledReason = installationBlock(config)
    return NextResponse.json({
      enabled: !disabledReason, disabledReason,
      installed: inRecovery ? null : { version: manifest.version, commit: manifest.commit, publishedAt: manifest.publishedAt },
      error: inRecovery ? 'Installation is in progress or interrupted. The installed release is not yet confirmed.' : undefined,
      job, check: await readCheck(config), locked: await isLocked(config), approver: canApprove(config, username),
    }, { headers: noStore })
  } catch {
    return NextResponse.json({
      enabled: false, installed: null,
      error: 'Updater configuration, trusted baseline or durable status could not be read. Installed and latest releases are unknown.',
    }, { status: 503, headers: noStore })
  }
}

export async function POST(request: NextRequest) {
  const username = await adminName()
  if (!username) return NextResponse.json({ error: 'Administrator authentication required.' }, { status: 403 })
  try {
    const config = await loadConfig()
    if (!config) return NextResponse.json({ error: 'Updater is not configured.' }, { status: 409 })
    if (request.headers.get('origin') !== config.appOrigin) {
      return NextResponse.json({ error: 'Update requests must come from the operator-configured application origin.' }, { status: 403 })
    }
    if (Number(request.headers.get('content-length')) > 2048) return NextResponse.json({ error: 'Update request is too large.' }, { status: 413 })
    const body: unknown = JSON.parse(await readLimitedText(request, 2048))
    if (typeof body !== 'object' || body === null || !('action' in body)) {
      return NextResponse.json({ error: 'An update action is required.' }, { status: 400 })
    }
    if (body.action === 'verify') {
      const job = await checkLatest(config)
      console.info(`[VynGrid updater] ${username} verified release ${job.release.version}`)
      return NextResponse.json(job)
    }
    if (body.action === 'approve' && 'id' in body && typeof body.id === 'string' &&
      'approval' in body && body.approval === 'INSTALL THIS RELEASE') {
      const now = Date.now()
      const recent = (approvalAttempts.get(username) ?? []).filter(at => now - at < 60_000)
      if (recent.length >= 5) return NextResponse.json({ error: 'Too many approval attempts. Try again later.' }, { status: 429 })
      approvalAttempts.set(username, [...recent, now])
      if (!canApprove(config, username)) {
        return NextResponse.json({ error: 'Your account is not listed as an update approver by the host operator.' }, { status: 403 })
      }
      const hash = getAdminPasswordHash()
      const password = 'password' in body && typeof body.password === 'string' ? body.password : ''
      if (!hash || !password || !(await bcrypt.compare(password, hash))) {
        return NextResponse.json({ error: 'Confirm your current administrator password to approve installation.' }, { status: 403 })
      }
      const job = await approveCandidate(config, body.id, username)
      console.info(`[VynGrid updater] ${username} approved installation of ${job.release.version}`)
      return NextResponse.json(job)
    }
    return NextResponse.json({ error: 'Explicit approval of a verified release is required.' }, { status: 400 })
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Update operation failed.' }, { status: 409 })
  }
}
