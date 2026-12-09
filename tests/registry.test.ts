import { expect, test } from 'claude-code/testing'

import { foldParked, inferReport, parseLive, readLiveSessions, readReports, transcriptPath, type Io } from '../src/registry'
import { serializeReport, type Report } from '../src/report'

type Files = Record<string, string>
type Ran = { exitCode: number; stdout: string }

const REPORT: Report = {
  v: 1,
  sessionId: 'a',
  cwd: '/repo',
  repoRoot: '/repo',
  branch: 'feat/x',
  title: null,
  activity: null,
  state: 'running',
  waiting: null,
  updatedAt: 1,
}

const ok = (stdout: string): Ran => ({ exitCode: 0, stdout })

function disk(files: Files, run: (argv: readonly string[]) => Ran = () => ok('')): Io {
  return {
    list: async path =>
      Object.keys(files)
        .filter(file => file.startsWith(`${path}/`))
        .map(file => ({ name: file.slice(path.length + 1) })),
    read: async path => {
      const text = files[path]
      if (text === undefined) throw new Error('ENOENT')
      return text
    },
    run: async argv => run(argv),
  }
}

const DIR = '/h/.claude/pitwall/reports'

test('a half written report between two good ones is skipped', async () => {
  const io = disk({
    [`${DIR}/a.json`]: serializeReport(REPORT),
    [`${DIR}/b.json`]: '{"v":1,"sess',
    [`${DIR}/c.json`]: serializeReport({ ...REPORT, sessionId: 'c' }),
  })
  const reports = await readReports(io, '/h/.claude')
  expect(reports.map(one => one.sessionId).sort()).toEqual(['a', 'c'])
})

const SESSION = (pid: number, id: string) =>
  JSON.stringify({ pid, sessionId: id, cwd: '/repo', name: `n${pid}`, status: 'idle', updatedAt: 5 })

test('a registered session whose process is gone is not live', async () => {
  const io = disk(
    { '/h/.claude/sessions/10.json': SESSION(10, 'a'), '/h/.claude/sessions/11.json': SESSION(11, 'b'), '/h/.claude/sessions/10.abc.key': 'k' },
    argv => (argv[0] === 'ps' ? ok('   10\n') : ok('')),
  )
  const lives = await readLiveSessions(io, '/h/.claude')
  expect(lives.map(one => one.sessionId)).toEqual(['a'])
})

test('the transcript of a session lives under its start folder', async () => {
  expect(transcriptPath('/h/.claude', '/Users/me/src/app/.worktrees/f2.1', 's')).toBe(
    '/h/.claude/projects/-Users-me-src-app--worktrees-f2-1/s.jsonl',
  )
})

test('a session without a report is inferred from its transcript tail', async () => {
  const tail = [
    JSON.stringify({ type: 'ai-title', aiTitle: 'Search handoff' }),
    JSON.stringify({
      type: 'assistant',
      cwd: '/repo/.worktrees/f',
      gitBranch: 'feat/f',
      message: { content: [{ type: 'text', text: '\nShall I push and open a PR?\nrest' }] },
    }),
  ].join('\n')
  const io = disk({}, argv => {
    if (argv[0] === 'tail') return ok(`{"partial line\n${tail}\n`)
    if (argv.includes('--git-common-dir')) return ok('/repo/.git\n')
    return ok('')
  })
  const live = { sessionId: 's', name: 'n', pid: 1, status: 'idle', cwd: '/repo', updatedAt: 7 }
  const inferred = await inferReport(io, '/h/.claude', live)

  expect(inferred.title).toBe('Search handoff')
  expect(inferred.branch).toBe('feat/f')
  expect(inferred.repoRoot).toBe('/repo')
  expect(inferred.state).toBe('waiting')
  expect(inferred.waiting?.why).toBe('Shall I push and open a PR?')
})

test('the registry says whether the user named the session', async () => {
  const io = disk(
    { '/h/.claude/sessions/10.json': JSON.stringify({ pid: 10, sessionId: 'a', cwd: '/repo', name: 'Coordinador', nameSource: 'user' }) },
    argv => (argv[0] === 'ps' ? ok('10\n') : ok('')),
  )
  expect((await readLiveSessions(io, '/h/.claude'))[0]?.nameSource).toBe('user')
})

// A conversation sent to the background: its first process stays parked on the
// terminal that shows the job, and the job runs under a session id of its own.
const PARKED = { sessionId: 'old', name: 'Offer', pid: 10, status: 'idle', cwd: '/repo', updatedAt: 100, parkedJobId: 'j1' }
const JOB = { sessionId: 'new', name: 'Offers', pid: 20, status: 'busy', cwd: '/repo', updatedAt: 900, startedAt: 105, jobId: 'j1' }
const PARKED_REPORT: Report = { ...REPORT, sessionId: 'old', terminal: { program: 'ghostty' } }
const JOB_REPORT: Report = { ...REPORT, sessionId: 'new', terminal: { program: null } }

test('a session sent to the background is one session, reached on the terminal that shows it', () => {
  const folded = foldParked([PARKED, JOB], [PARKED_REPORT, JOB_REPORT])
  expect(folded.live).toEqual([{ ...JOB, terminalPid: 10 }])
  expect(folded.reports).toEqual([{ ...JOB_REPORT, terminal: { program: 'ghostty' } }])
})

test('a parked session without a report still folds into its job', () => {
  const folded = foldParked([PARKED, JOB], [JOB_REPORT])
  expect(folded.live.map(one => one.sessionId)).toEqual(['new'])
  expect(folded.reports).toEqual([JOB_REPORT])
})

test('a parked session stays when its job is gone', () => {
  expect(foldParked([PARKED], [PARKED_REPORT])).toEqual({ live: [PARKED], reports: [PARKED_REPORT] })
})

test('a session active since the job started is its own: taken up again, or only viewing the job', () => {
  const active = { ...PARKED, updatedAt: 106 }
  expect(foldParked([active, JOB], [PARKED_REPORT, JOB_REPORT])).toEqual({ live: [active, JOB], reports: [PARKED_REPORT, JOB_REPORT] })
})

test('the job fields survive a trip through the snapshot', () => {
  const live = { ...JOB, parkedJobId: 'j2', terminalPid: 10 }
  expect(parseLive(JSON.stringify(live))).toEqual(live)
})
