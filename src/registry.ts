// Reads what the machine knows about its sessions: the registry Claude Code
// keeps of live sessions, the reports the reporter writes, and, for a session
// without a report, the tail of its transcript.
import type { Hook, ProcessRunInit } from 'claude-code'

import { fallbackClassification } from './classify'
import { cutMessage, parseReport, reportDir, type Report } from './report'

type Engine = Parameters<Hook<'session.start'>>[0]

// The little of the engine the registry needs; tests hand in a fake.
export type Io = {
  list: (path: string) => Promise<{ name: string }[]>
  read: (path: string) => Promise<string>
  run: (argv: readonly string[], init?: ProcessRunInit) => Promise<{ exitCode: number; stdout: string }>
}

export function ioFrom($: Engine): Io {
  return {
    list: path => $.fs.list(path),
    read: path => $.fs.read(path),
    run: (argv, init) => $.process.run(argv, init),
  }
}

export type LiveSession = {
  sessionId: string
  name: string
  pid: number
  status: string
  cwd: string
  updatedAt: number
  // 'user' when the session was renamed (by the user, or by this mod's /rename).
  nameSource?: string
  startedAt?: number
  // A background session's job, and the job a session sent to the background
  // left its terminal showing.
  jobId?: string
  parkedJobId?: string
  // The process whose terminal shows this session, when it is not its own.
  terminalPid?: number
}

const TAIL_BYTES = 200_000

async function readJsonFiles(io: Io, dir: string): Promise<string[]> {
  let entries: { name: string }[]
  try {
    entries = await io.list(dir)
  } catch {
    return []
  }
  const texts = await Promise.all(
    entries
      .filter(entry => entry.name.endsWith('.json'))
      .map(entry => io.read(`${dir}/${entry.name}`).catch(() => '')),
  )
  return texts.filter(text => text !== '')
}

export async function readReports(io: Io, claudeHome: string): Promise<Report[]> {
  const texts = await readJsonFiles(io, reportDir(claudeHome))
  return texts.map(parseReport).filter((report): report is Report => report !== null)
}

export function parseLive(text: string): LiveSession | null {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof data !== 'object' || data === null) return null
  const pick = (key: string): unknown => Reflect.get(data, key)
  const [pid, sessionId, cwd] = [pick('pid'), pick('sessionId'), pick('cwd')]
  if (typeof pid !== 'number' || typeof sessionId !== 'string' || typeof cwd !== 'string') return null
  const name = pick('name')
  const status = pick('status')
  const updatedAt = pick('updatedAt')
  const nameSource = pick('nameSource')
  const [startedAt, terminalPid] = [pick('startedAt'), pick('terminalPid')]
  const [jobId, parkedJobId] = [pick('jobId'), pick('parkedJobId')]
  return {
    sessionId,
    pid,
    cwd,
    name: typeof name === 'string' ? name : sessionId.slice(0, 8),
    status: typeof status === 'string' ? status : 'unknown',
    updatedAt: typeof updatedAt === 'number' ? updatedAt : 0,
    ...(typeof nameSource === 'string' && { nameSource }),
    ...(typeof startedAt === 'number' && { startedAt }),
    ...(typeof jobId === 'string' && { jobId }),
    ...(typeof parkedJobId === 'string' && { parkedJobId }),
    ...(typeof terminalPid === 'number' && { terminalPid }),
  }
}

async function alivePids(io: Io, pids: number[]): Promise<Set<number>> {
  if (pids.length === 0) return new Set()
  const run = await io.run(['ps', '-p', pids.join(','), '-o', 'pid='])
  return new Set(run.stdout.split('\n').map(line => Number(line.trim())).filter(pid => pid > 0))
}

export async function readLiveSessions(io: Io, claudeHome: string): Promise<LiveSession[]> {
  const texts = await readJsonFiles(io, `${claudeHome}/sessions`)
  const sessions = texts.map(parseLive).filter((one): one is LiveSession => one !== null)
  const alive = await alivePids(io, sessions.map(one => one.pid))
  return sessions.filter(one => alive.has(one.pid))
}

// Sending a session to the background starts a second one, with its own id,
// that carries the conversation on; the first stays alive, parked on the
// terminal that shows it. They are one session: the job's, reached on the
// parked one's terminal. One active since the job started is not folded: it
// was taken up again, or it is another conversation that only views the job.
export function foldParked(live: LiveSession[], reports: Report[]): { live: LiveSession[]; reports: Report[] } {
  const parkedByJob = new Map(
    live.flatMap(parked => {
      const job = live.find(one => one.jobId !== undefined && one.jobId === parked.parkedJobId)
      return job?.startedAt !== undefined && parked.updatedAt <= job.startedAt ? [[job.sessionId, parked] as const] : []
    }),
  )
  const folded = new Set([...parkedByJob.values()].map(one => one.sessionId))
  const terminalOf = (sessionId: string | undefined) => reports.find(one => one.sessionId === sessionId)?.terminal
  return {
    live: live
      .filter(one => !folded.has(one.sessionId))
      .map(one => {
        const parked = parkedByJob.get(one.sessionId)
        return parked ? { ...one, terminalPid: parked.pid } : one
      }),
    reports: reports
      .filter(one => !folded.has(one.sessionId))
      .map(one => {
        const terminal = terminalOf(parkedByJob.get(one.sessionId)?.sessionId)
        return terminal ? { ...one, terminal } : one
      }),
  }
}

export function transcriptPath(claudeHome: string, cwd: string, sessionId: string): string {
  return `${claudeHome}/projects/${cwd.replace(/[/.]/g, '-')}/${sessionId}.jsonl`
}

type TranscriptTail = { title: string | null; branch: string | null; cwd: string | null; lastText: string | null }

function textOf(message: unknown): string | null {
  const content: unknown = typeof message === 'object' && message !== null ? Reflect.get(message, 'content') : null
  if (!Array.isArray(content)) return null
  const texts = content
    .map((block: unknown) => (typeof block === 'object' && block !== null ? Reflect.get(block, 'text') : null))
    .filter((text): text is string => typeof text === 'string' && text.trim() !== '')
  return texts.length > 0 ? texts.join('\n') : null
}

function readRow(tail: TranscriptTail, row: Record<string, unknown>): TranscriptTail {
  if (row.type === 'ai-title' && typeof row.aiTitle === 'string') return { ...tail, title: row.aiTitle }
  if (row.type !== 'assistant') return tail
  return {
    ...tail,
    branch: typeof row.gitBranch === 'string' ? row.gitBranch : tail.branch,
    cwd: typeof row.cwd === 'string' ? row.cwd : tail.cwd,
    lastText: textOf(row.message) ?? tail.lastText,
  }
}

export function parseTail(text: string): TranscriptTail {
  let tail: TranscriptTail = { title: null, branch: null, cwd: null, lastText: null }
  for (const line of text.split('\n')) {
    try {
      const row: unknown = JSON.parse(line)
      if (typeof row === 'object' && row !== null && !Array.isArray(row)) tail = readRow(tail, { ...row })
    } catch {
      // The first line of a tail is usually cut; any line that is not JSON is skipped.
    }
  }
  return tail
}

async function repoRootOf(io: Io, cwd: string): Promise<string | null> {
  const run = await io.run(['git', '-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'])
  const dir = run.stdout.trim()
  if (run.exitCode !== 0 || dir === '') return null
  return dir.endsWith('/.git') ? dir.slice(0, -'/.git'.length) : dir
}

export async function inferReport(io: Io, claudeHome: string, live: LiveSession): Promise<Report> {
  const run = await io.run(['tail', '-c', String(TAIL_BYTES), transcriptPath(claudeHome, live.cwd, live.sessionId)])
  const tail = parseTail(run.exitCode === 0 ? run.stdout : '')
  const cwd = tail.cwd ?? live.cwd
  const isWaiting = live.status === 'idle' && tail.lastText !== null
  const found = fallbackClassification(tail.lastText ?? '')
  return {
    v: 1,
    sessionId: live.sessionId,
    cwd,
    repoRoot: await repoRootOf(io, cwd),
    branch: tail.branch,
    title: tail.title,
    activity: null,
    state: isWaiting ? 'waiting' : live.status === 'idle' ? 'idle' : 'running',
    waiting: isWaiting ? { ...found, kind: 'review', since: live.updatedAt, classified: false } : null,
    updatedAt: live.updatedAt,
    lastMessage: tail.lastText === null ? null : cutMessage(tail.lastText),
    aiTitle: tail.title,
    steps: [],
  }
}
