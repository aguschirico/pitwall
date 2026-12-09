// Every panel can orchestrate, but only one does the work: whichever panel
// refreshes first after the shared snapshot goes stale reads the registry,
// the reports, git and gh, and writes the snapshot; the others read it.
// The snapshot holds every session, the writer's own included: each panel
// leaves out its own session when it draws. PR chips are asked of GitHub at
// most once a minute per front, whatever the refresh interval: `prAt` says
// when each was fetched, and a newer snapshot carries the chip over.
import type { Hook } from 'claude-code'

import { buildFronts, CLOSED_KEEP_MS, type Front } from './fronts'
import { fetchGit, type GitInfo } from './git'
import { repoMainLine, type FetchRecord, type MainLine } from './mainline'
import { dismissFronts, readOverrides } from './overrides'
import { branchGone, fetchPr, type PrChip } from './pr'
import { foldParked, inferReport, parseLive, readLiveSessions, readReports, type Io, type LiveSession } from './registry'
import { parseReport, reportPath, type Report } from './report'
import { readInstalledVersion } from './version'

type Engine = Parameters<Hook<'session.start'>>[0]

export const PR_TTL_MS = 60_000

export type Snapshot = {
  v: 1
  at: number
  by: string
  reports: Report[]
  inferred: Report[]
  live: LiveSession[]
  pr: Record<string, PrChip | null>
  // When each front's PR chip was fetched; a snapshot written before this has none.
  prAt: Record<string, number>
  git: Record<string, GitInfo | null>
  // Each repository's local main against origin's, keyed by its main working
  // tree, and when the panel last fetched origin's main there.
  mainLines: Record<string, MainLine | null>
  fetches: Record<string, FetchRecord>
  // The pitwall Claude Code has installed: a session on an older one needs a restart.
  installed: string | null
}

export function snapshotPath(claudeHome: string): string {
  return `${claudeHome}/pitwall/snapshot.json`
}

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined
}

function listOf<T>(value: unknown, parse: (text: string) => T | null): T[] {
  if (!Array.isArray(value)) return []
  return value.map(item => parse(JSON.stringify(item))).filter((item): item is T => item !== null)
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function recordOf<T>(value: unknown): Record<string, T> {
  // Written by this mod as JSON of its own types; a wrong shape only blanks a chip.
  return typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value)) : {}
}

export function parseSnapshot(text: string): Snapshot | null {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  const at = field(data, 'at')
  const by = field(data, 'by')
  if (field(data, 'v') !== 1 || typeof at !== 'number' || typeof by !== 'string') return null
  return {
    v: 1,
    at,
    by,
    reports: listOf(field(data, 'reports'), parseReport),
    inferred: listOf(field(data, 'inferred'), parseReport),
    live: listOf(field(data, 'live'), parseLive),
    pr: recordOf<PrChip | null>(field(data, 'pr')),
    prAt: Object.fromEntries(Object.entries(recordOf<unknown>(field(data, 'prAt'))).filter((entry): entry is [string, number] => typeof entry[1] === 'number')),
    git: recordOf<GitInfo | null>(field(data, 'git')),
    mainLines: recordOf<MainLine | null>(field(data, 'mainLines')),
    fetches: recordOf<FetchRecord>(field(data, 'fetches')),
    installed: stringOrNull(field(data, 'installed')),
  }
}

export async function readSnapshot(io: Io, claudeHome: string): Promise<Snapshot | null> {
  try {
    return parseSnapshot(await io.read(snapshotPath(claudeHome)))
  } catch {
    return null
  }
}

// Reports of sessions gone for longer than a closed front can show (7 days) are deleted, so
// the folder (read on every computed refresh) stays the size of recent work.
async function pruneOld(io: Io, claudeHome: string, reports: Report[], live: LiveSession[], now: number): Promise<Report[]> {
  const liveIds = new Set(live.map(one => one.sessionId))
  const old = reports.filter(one => !liveIds.has(one.sessionId) && now - one.updatedAt > CLOSED_KEEP_MS)
  await Promise.all(old.map(one => io.run(['rm', '-f', reportPath(claudeHome, one.sessionId)]).catch(() => null)))
  return reports.filter(one => !old.includes(one))
}

function ownBranch(front: Front): boolean {
  return front.repoRoot !== null && front.branch !== null && !front.id.includes('#session:')
}

async function isOver(io: Io, front: Front, chip: PrChip | null): Promise<boolean> {
  if (front.section !== 'closed' || !ownBranch(front) || front.repoRoot === null || front.branch === null) return false
  return chip?.state === 'MERGED' || branchGone(io, front.repoRoot, front.branch)
}

// The worktree of the front's newest session, against the repo's main line.
async function gitFor(io: Io, front: Front): Promise<GitInfo | null> {
  const [newest] = [...front.sessions].sort((a, b) => b.report.updatedAt - a.report.updatedAt)
  return newest ? fetchGit(io, newest.report.cwd, ownBranch(front)) : null
}

type PrLookup = { pr: PrChip | null; at: number | null }

// The front's PR chip: the previous snapshot's when fetched less than a
// minute ago, else asked of GitHub now.
async function prFor(io: Io, front: Front, previous: Snapshot | null, now: number): Promise<PrLookup> {
  if (!ownBranch(front) || front.repoRoot === null || front.branch === null) return { pr: null, at: null }
  const at = previous?.prAt[front.id]
  if (previous && at !== undefined && now - at < PR_TTL_MS) return { pr: previous.pr[front.id] ?? null, at }
  return { pr: await fetchPr(io, front.repoRoot, front.branch), at: now }
}

async function sessionsNow(io: Io, claudeHome: string, now: number) {
  const open = await readLiveSessions(io, claudeHome)
  // Pruned before folding: a parked session's report still says which terminal it is on.
  const { live, reports } = foldParked(open, await pruneOld(io, claudeHome, await readReports(io, claudeHome), open, now))
  const reported = new Set(reports.map(one => one.sessionId))
  const inferred = await Promise.all(live.filter(one => !reported.has(one.sessionId)).map(one => inferReport(io, claudeHome, one)))
  return { live, reports, inferred }
}

// Every repository on the panel, its origin main fetched first when due, so
// the rows measured against it next see the fresh one.
async function mainLinesOf(io: Io, fronts: Front[], previous: Snapshot | null, now: number) {
  const roots = [...new Set(fronts.flatMap(front => (front.repoRoot === null ? [] : [front.repoRoot])))]
  const read = await Promise.all(roots.map(async root => ({ root, ...(await repoMainLine(io, root, previous?.fetches[root], now)) })))
  return {
    mainLines: Object.fromEntries(read.map(one => [one.root, one.main])),
    fetches: Object.fromEntries(read.flatMap(one => (one.fetch === null ? [] : [[one.root, one.fetch]]))),
  }
}

// `previous` is the last snapshot read, stale or not: it lends recent PR chips
// and when each repository was last fetched.
export async function computeSnapshot($: Engine, io: Io, claudeHome: string, now: number, previous: Snapshot | null = null): Promise<Snapshot> {
  const { live, reports, inferred } = await sessionsNow(io, claudeHome, now)
  const fronts = buildFronts({ reports, inferred, live, overrides: await readOverrides($), now })
  const { mainLines, fetches } = await mainLinesOf(io, fronts, previous, now)
  const judged = await Promise.all(
    fronts.map(async front => {
      const { pr, at } = await prFor(io, front, previous, now)
      return { front, pr, prAt: at, over: await isOver(io, front, pr), git: await gitFor(io, front) }
    }),
  )
  await dismissFronts($, judged.filter(one => one.over).map(one => one.front.id), now)
  const snapshot: Snapshot = {
    v: 1,
    at: now,
    by: await $.session.id(),
    reports,
    inferred,
    live,
    pr: Object.fromEntries(judged.map(one => [one.front.id, one.pr])),
    prAt: Object.fromEntries(judged.flatMap(one => (one.prAt === null ? [] : [[one.front.id, one.prAt]]))),
    git: Object.fromEntries(judged.map(one => [one.front.id, one.git])),
    mainLines,
    fetches,
    installed: await readInstalledVersion(io, claudeHome),
  }
  await $.fs.write(snapshotPath(claudeHome), JSON.stringify(snapshot))
  return snapshot
}
