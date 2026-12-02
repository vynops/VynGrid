import { NextResponse } from 'next/server'

export const dynamic = 'force-dynamic'

export async function GET() {
  const commit = process.env.VYNGRID_BUILD_COMMIT
  return NextResponse.json(
    { status: 'ok', service: 'vyngrid', commit: commit && /^[a-f0-9]{40}$/.test(commit) ? commit : null },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}
