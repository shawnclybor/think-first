// think-first's decision, kept free of the engine so tests and readers can see it whole.
//
// Two triggers, both defined by what is at stake rather than how hard the task feels:
//   1. Before a WRITE, unless a thinking step succeeded in the last 10 minutes.
//   2. Before RETRYING a write that just failed. A failed read retries freely.
// A successful sequentialthinking call satisfies both for TTL_MS (0.4.0: a new user message
// no longer clears it; the step simply expires), or until the next failed write.
//
// Shell tools (device_bash, Desktop Commander start_process) are classified by their
// command, not their name: a command with no write signal is a read. See isShellWrite.
//
// A scheduled run (prompt origin `scheduled-trigger`) has nobody to answer a block, so in
// it every block becomes a warning: the call runs and Claude is told what it skipped.

export type Patterns = { res: RegExp[]; errors: string[] }
export type Mode = 'enforce' | 'warn'
export type Decision =
  | { kind: 'allow'; note?: string }
  | { kind: 'deny'; reason: string }
  | { kind: 'warn'; reason: string }

// Prompts that continue work already under way rather than start a new request. Every
// other origin (the person typing, -p, a phone, a schedule, a peer, a channel) resets.
export const CONTINUES = new Set(['task-notification', 'observer-activity', 'auto-continuation'])

// The engine's origin for "a scheduled task, routine or /loop firing its stored prompt"
// (PromptOrigin in the claude-code types). Nobody is there to read a block.
export const UNATTENDED = new Set(['scheduled-trigger'])

// How long one successful thinking step covers writes.
export const TTL_MS = 10 * 60 * 1000

export type State = {
  thoughtUntil: number        // epoch ms until which the last thinking step covers writes; 0 = none
  failed: Set<string>         // tools whose last WRITE call errored, with no thinking step since
  thinkErrors: number         // consecutive thinking-tool errors of any kind (1.6.0: parameter errors count)
  degraded: string | null     // the thinking tool is unavailable; why
  unattended: boolean         // the last new request came from a schedule
  origin: string              // origin of the last RESETTING request (the one that set unattended), for the log
}

export const newState = (): State =>
  ({ thoughtUntil: 0, failed: new Set(), thinkErrors: 0, degraded: null, unattended: false, origin: '' })

// ---- shell tools --------------------------------------------------------------------------

export const isShellTool = (tool: string): boolean =>
  tool === 'device_bash' || tool.endsWith('__device_bash') || tool.endsWith('Desktop_Commander__start_process')

// Write signals in a shell command. Biased toward WRITE: a false write costs one thinking
// step, a false read lets a write through ungated. Word rules run on the raw command, so a
// quoted `rm` still counts; the redirect rule runs with quoted text removed, so `grep "a>b"`
// does not.
const W = String.raw`(?:^|[\s;&|(\x60{!])`   // a command position, roughly: start or after a separator
const WRITE_WORDS: RegExp[] = [
  new RegExp(W + String.raw`(?:sudo\s+)?(?:rm|rmdir|unlink|mv|cp|mkdir|touch|ln|chmod|chown|chgrp|tee|truncate|dd|shred|install|rsync|scp|patch|trash|mkfifo|wget)(?=\s|$|;|\|)`),
  new RegExp(W + String.raw`(?:kill|pkill|killall)(?=\s|$)`),
  /\bsed\b[^|;&\n]*\s-(?:[a-zA-Z]*i|-in-place)/,
  /\bperl\b[^|;&\n]*\s-[a-zA-Z]*i/,
  /\bgit\b(?:\s+-[Cc]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+(?:commit|push|pull|reset|checkout|switch|restore|stash|clean|rm|mv|add|merge|rebase|cherry-pick|revert|tag|am|apply|init|clone|worktree)\b/,
  /\b(?:npm|pnpm|yarn|pip3?|uv|brew|gem|cargo|apt|apt-get)\s+(?:\S+\s+)?(?:install|i|ci|add|uninstall|remove|rm|upgrade|update|run|exec|link)\b/,
  /\bcurl\b[^|;&\n]*\s(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--request\s+(?:POST|PUT|PATCH|DELETE)|-d\b|--data|-F\b|--form|-T\b|--upload-file|-o\b|-O\b|--output)/i,
  /\bfind\b[^|;&\n]*\s-(?:delete|exec|execdir|ok)\b/,
  /\btar\s+-?[a-zA-Z]*[cxru]/,
  new RegExp(W + String.raw`(?:zip|unzip|gzip|gunzip)(?=\s)`),
  /\b(?:defaults\s+(?:write|delete)|launchctl\s+(?:load|unload|bootstrap|bootout|enable|disable|kickstart|start|stop|remove|submit)|crontab\s+(?!-l))/,
  /\bclaude\s+(?:plugin|mcp)\s+(?:install|uninstall|add|remove|enable|disable|update|marketplace)\b/,
  /<</,   // any heredoc or here-string: what it feeds cannot be inspected
  // Interpreters run code this gate cannot read (python3 -, python3 -c, a script, a REPL).
  new RegExp(W + String.raw`(?:python3?|node|bash|sh|zsh|perl|ruby|npx|tsx|deno|bun|osascript|make|xargs|ssh|eval|source|exec)(?=\s|$)(?!\s+(?:--version|-[vV])(?:\s|$))(?!\s+-m\s+json\.tool\b)`),
]
const BENIGN_REDIRECTS = /&>>?\s*\/dev\/null|\d*>>?\s*\/dev\/null|\d*>&\d+|\d*>&-/g
const LOOKUPS = /\b(?:which|type|command\s+-v)(?:[ \t]+[^\s;&|]+)+/g
const QUOTED = /'[^']*'|"(?:[^"\\]|\\.)*"/g

// true = the command writes, or cannot be read. Never throws.
export function isShellWrite(command: unknown): boolean {
  if (typeof command !== 'string' || command.trim() === '') return true
  const raw = command.replace(LOOKUPS, ' ')
  if (WRITE_WORDS.some(re => re.test(raw))) return true
  const bare = raw.replace(QUOTED, "''").replace(BENIGN_REDIRECTS, ' ')
  return />/.test(bare)
}

// Is this call a write? Shell tools by command; everything else by the `writes` patterns.
export const isWrite = (tool: string, writes: Patterns, args: Record<string, unknown> = {}): boolean =>
  isShellTool(tool) ? isShellWrite(args.command) : matches(writes, tool)

export const isThinkTool = (tool: string): boolean =>
  tool === 'sequentialthinking' || tool.endsWith('__sequentialthinking')

// A malformed call (wrong or missing parameters). Until 1.5.1 these never counted toward
// "unavailable", on the theory that the server answered so it is healthy. Kept for
// classification only; see onThinkError for why they now count.
export const isMalformed = (text: string): boolean => /-32602|invalid (params|arguments)|validation/i.test(text)

// 1.6.4 (2026-12-04, KB 42c25bc3-529a-8183): a write that never reached its tool is not a
// failed write, so its retry needs no thinking step. Two cases: another hook refused the call
// (59 "last call failed" blocks: 23 followed a check-send-text refusal), or the model's input
// could not be parsed. A classifier interruption is NOT here on purpose: "it may have
// partially or fully completed", so a write must be checked before it is retried.
export function neverRan(r: { deny?: unknown; text?: unknown }): boolean {
  if (r.deny !== undefined) return true
  return /hook error|could not be parsed as JSON|InputValidationError/i.test(String(r.text ?? ''))
}

// 1.6.0 (2026-11-04, AA Task 40e25bc3): after DEGRADE_AFTER consecutive errors from the
// thinking tool, of ANY kind, writes are allowed with an `ST DEGRADED` disclosure.
//
// Why parameter errors now count. On 2026-11-04 the bridged thinking tool returned
// `-32602 ... expected number, received NaN at thoughtNumber` on every well-formed call for a
// whole session. The tool was listed, so the absence check never fired, and -32602 was
// excluded from the count, so degraded mode never fired either: every write and every
// device_bash write stayed blocked and nothing from that session was filed. The same tool
// worked first try in a later session, so the fault was intermittent, not a caller bug the
// model could fix. The case that matters most: a session picked up on the phone reaches the
// thinking server through the Mac, so it can be listed while every call fails.
//
// One error still blocks: a genuine caller mistake gets one chance to fix the call. Absence
// stays conclusive on the first answer. A successful thinking call resets the count.
export const DEGRADE_AFTER = 2

export function onThinkError(s: State, text: string): void {
  s.thinkErrors += 1
  if (isAbsent(text) || s.thinkErrors >= DEGRADE_AFTER) {
    s.degraded = `${s.thinkErrors} consecutive thinking-tool error(s); last: ${text.slice(0, 200)}`
  }
}

// A thinking tool that ERRORS is not the same as one that is GONE.
//
// When the bridge carrying the local MCPs drops, the thinking tool leaves the tool list.
// Measured 2026-10-12 (claude -p, a plugin-dir copy of this mod, the thinking server left
// out): the model's call to the missing tool is refused by the engine with "No such tool
// available" BEFORE any tool.call hook runs, so this mod never sees it. Waiting for that
// error to set `degraded` therefore waits forever, and every write stays blocked. A
// scheduled daily-briefing run (2026-10-12) and email-review (2026-09-30) both lost their
// writes this way.
//
// So the gate asks the engine directly, and only when it is about to block:
// `$.tool.list()` returns every tool the model has, deferred ones included (measured the
// same day: a never-loaded deferred thinking tool is listed). No thinking tool listed means
// the step cannot be taken, so the call goes through with a note the model must disclose.
// A listed thinking tool that simply was not called still blocks. See register.ts.
export const hasThinkTool = (names: readonly string[]): boolean => names.some(isThinkTool)

export const ABSENT_NOTE =
  'think-first: no sequential-thinking tool is available in this session (its server is not ' +
  'connected; in a cloud session the bridge to the computer is usually down), so this call ran ' +
  'without a thinking step. Say in your reply that the thinking step was unavailable.'

// Kept as a second route: a thinking tool that IS listed but whose server answers that the
// tool is unavailable is conclusive on the first answer.
export const isAbsent = (text: string): boolean =>
  /no such tool|tool not found|unknown tool|not available|does not offer this tool/i.test(text)

// Patterns separated by ";" or newlines: a glob ("*" matches anything) or /regex/flags.
export function parsePatterns(text: string): Patterns {
  const res: RegExp[] = []
  const errors: string[] = []
  for (const raw of text.split(/[;\n]/)) {
    const p = raw.trim()
    if (!p || p.startsWith('#')) continue
    const m = /^\/(.+)\/([a-z]*)$/.exec(p)
    try {
      res.push(m ? new RegExp(m[1]!, m[2]) :
        new RegExp('^' + p.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$'))
    } catch (err) {
      errors.push(`"${p}" is not a valid pattern (${String(err)})`)
    }
  }
  return { res, errors }
}

export const matches = (p: Patterns, tool: string): boolean => p.res.some(re => re.test(tool))

const HOW =
  'Call the sequentialthinking tool to plan it, then retry this same call. ' +
  'Send its short number fields first and `thought` last. If that tool errors ' + DEGRADE_AFTER + ' times ' +
  'in a row (any error, a parameter error included), or its server is unreachable, the turn drops ' +
  'to degraded mode and the retry is allowed through \u2014 then say in your reply that the ' +
  'thinking step was unavailable and why. One error alone still blocks. A broken thinking server ' +
  'must not strand a run; report the degradation, do not abandon the work.'

// 2026-12-12, KB 43425bc3-529a-81bb / 40c25bc3-529a-8166 instance 7. Why: this note used to end
// "Say in your report that it ran without a thinking step." Six consecutive digests duly reported
// warn-on-scheduled-runs as a flag, which KB 40c25bc3 had already retired as designed behaviour,
// and the 7th opened a task against it. The runs were obeying THIS STRING, injected at the moment
// of action, over a KB entry one layer away. So the hook stops ordering the report. The run
// condition stays visible via the block log, which now persists to logs/think-first/.
export const SCHEDULED_NOTE =
  ' (Scheduled run, so think-first only warns: the call ran. Designed behaviour, recorded in the block log — note it as a run condition if useful, never as a flag, finding or defect.)'

// chaos-engineer, same session: SCHEDULED_NOTE was appended by verdict() to ALL THREE of its
// branches, so "never as a flag" would also have covered a gate whose own settings are broken —
// a real defect — and a blind write retry. Only the no-thinking-step branch is the retired
// non-defect, so the other two get their own suffix and keep asking to be reported.
export const SCHEDULED_SETTINGS_NOTE =
  " (Scheduled run, so think-first only warns: the call ran. But the gate's own settings are broken, which IS a defect — report it.)"
export const SCHEDULED_RAN_NOTE =
  ' (Scheduled run, so think-first only warns: the call ran.)'

export function decide(
  tool: string, s: State, writes: Patterns, retries: Patterns, mode: Mode,
  now = 0, args: Record<string, unknown> = {},
): Decision {
  if (isThinkTool(tool)) return { kind: 'allow' }
  const verdict = (reason: string, note: string = SCHEDULED_NOTE): Decision =>
    s.unattended ? { kind: 'warn', reason: reason + note } :
    mode === 'warn' ? { kind: 'warn', reason } : { kind: 'deny', reason }

  const errors = [...writes.errors, ...retries.errors]
  if (errors.length > 0 && tool.startsWith('mcp__')) {
    return verdict(`think-first: blocked ${tool} because its settings have errors. ${errors.join('; ')}. Fix them with /plugin configure.`, SCHEDULED_SETTINGS_NOTE)
  }

  const write = isWrite(tool, writes, args)
  const retrying = write && s.failed.has(tool) && matches(retries, tool)
  const writing = write && !(s.thoughtUntil > now)
  if (!retrying && !writing) return { kind: 'allow' }

  if (s.degraded) {
    return { kind: 'allow', note: `think-first: ST DEGRADED — sequential thinking is unavailable this turn (${s.degraded}), so this call ran without a thinking step. Say so in your reply.` }
  }
  if (retrying) {
    return verdict(`think-first: blocked ${tool} because its last call failed and no thinking step has run since. Work out why first. ${HOW}`, SCHEDULED_RAN_NOTE)
  }
  // 1.6.2, 2026-11-11 (KB 41525bc3-529a-81ec): say WHEN the last step expired. A step that ran
  // and then lapsed (a long write payload took 10m24s to arrive) read as "the gate missed my
  // step", and a session stopped on Two Strikes instead of re-thinking.
  const when = s.thoughtUntil > 0
    ? ` The last thinking step DID run, but it expired ${Math.max(0, Math.round((now - s.thoughtUntil) / 1000))} s ago (each step covers writes for ${TTL_MS / 60000} minutes after it runs). Nothing is broken: think again and retry.`
    : ' No thinking step has run yet in this session.'
  return verdict(`think-first: blocked ${tool} because it is a write and no thinking step has run in the last ${TTL_MS / 60000} minutes.${when} ${HOW}`)
}
