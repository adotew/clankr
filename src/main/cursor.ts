import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { homedir } from 'node:os'
import type { AgentEvent } from '../shared'
import { shellEnv } from './pi'

// The user's `cursor-agent`, found through their login shell's PATH.
export const cursorBin = 'cursor-agent'

// `cursor-agent models` prints "<id> - <name>" lines.
export async function cursorModels(): Promise<{ id: string; name: string }[]> {
  const out = await collect(spawn(cursorBin, ['models'], { cwd: homedir(), env: await shellEnv }))
  return out.split('\n').flatMap((line) => {
    const m = line.match(/^(\S+) - (.+)$/)
    return m ? [{ id: m[1], name: m[2].trim() }] : []
  })
}

const collect = (proc: ChildProcessWithoutNullStreams) =>
  new Promise<string>((resolve, reject) => {
    let out = ''
    let err = ''
    proc.stdout.setEncoding('utf8').on('data', (c: string) => (out += c))
    proc.stderr.setEncoding('utf8').on('data', (c: string) => (err += c))
    proc.on('error', reject)
    proc.on('exit', (code) => (code ? reject(new Error(err.trim() || `cursor-agent exited with code ${code}`)) : resolve(out)))
  })

// The subset of `--output-format stream-json` records this app reads.
type ToolResult = { success?: Record<string, unknown>; rejected?: { reason?: string }; error?: Record<string, unknown> }
type CursorRecord =
  | { type: 'system'; subtype: 'init'; session_id: string }
  | { type: 'assistant'; message: { content: { type: string; text?: string }[] }; timestamp_ms?: number; model_call_id?: string }
  | {
      type: 'tool_call'
      subtype: 'started' | 'completed'
      call_id: string
      tool_call: Record<string, { args?: Record<string, unknown>; result?: ToolResult }>
    }
  | { type: 'result'; subtype: string; is_error: boolean; result?: string }
  | { type: 'thinking' | 'user' }

// Tool calls arrive as e.g. `{ shellToolCall: { args, result } }`; the names match Claude's where the UI knows them.
const toolNames: Record<string, string> = { shell: 'Bash', read: 'Read', edit: 'Edit', write: 'Write', delete: 'Delete' }

function tool(call: Extract<CursorRecord, { type: 'tool_call' }>['tool_call']) {
  const key = Object.keys(call).find((k) => k.endsWith('ToolCall')) ?? 'unknownToolCall'
  const kind = key.slice(0, -'ToolCall'.length)
  return { name: toolNames[kind] ?? kind, ...call[key] }
}

function resultText({ success, rejected, error }: ToolResult): { text: string; isError: boolean } {
  if (rejected)
    return { text: rejected.reason || 'Not allowed by your Cursor permissions (~/.cursor/cli-config.json).', isError: true }
  const s = success ?? error ?? {}
  const text = [s.interleavedOutput, s.content, s.diffString, s.message, s.errorMessage, s.error].find(
    (v) => typeof v === 'string' && v,
  )
  return { text: typeof text === 'string' ? text : JSON.stringify(s), isError: !success }
}

// Live records to UI events. Text streams as deltas; assistant records with a model_call_id or without a timestamp
// repeat text already streamed.
function toEvents(r: CursorRecord, state: { inText: boolean }): AgentEvent[] {
  switch (r.type) {
    case 'assistant': {
      if (r.model_call_id || !r.timestamp_ms) return []
      const text = r.message.content.map((c) => c.text ?? '').join('')
      const start = !state.inText
      state.inText = true
      return start ? [{ kind: 'text', text }] : [{ kind: 'delta', text }]
    }
    case 'tool_call': {
      state.inText = false
      const t = tool(r.tool_call)
      if (r.subtype === 'started') return [{ kind: 'tool', id: r.call_id, name: t.name, input: t.args ?? {} }]
      return [{ kind: 'result', id: r.call_id, ...resultText(t.result ?? {}) }]
    }
    case 'result':
      return r.is_error || r.subtype !== 'success' ? [{ kind: 'error', text: r.result || r.subtype }] : []
    default:
      return []
  }
}

// One `cursor-agent -p` run per turn, continuing `chatId` when set. No `--force`: tools the user's Cursor
// permissions don't allow are rejected. `--trust` only skips the workspace-trust prompt, which -p can't show.
export class CursorTurn {
  private proc: ChildProcessWithoutNullStreams
  private stopped = false
  chatId?: string
  done: Promise<void>

  constructor(prompt: string, opts: { cwd: string; env: NodeJS.ProcessEnv; model?: string; chatId?: string }, emit: (e: AgentEvent) => void) {
    this.chatId = opts.chatId
    const args = ['-p', '--trust', '--output-format', 'stream-json', '--stream-partial-output', '--workspace', opts.cwd]
    if (opts.model) args.push('--model', opts.model)
    if (opts.chatId) args.push('--resume', opts.chatId)
    this.proc = spawn(cursorBin, [...args, '--', prompt], { cwd: opts.cwd, env: opts.env })
    this.proc.stdin.end()

    const state = { inText: false }
    let buf = ''
    let stderr = ''
    this.proc.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      buf += chunk
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 1)
        let r: CursorRecord
        try {
          r = JSON.parse(line)
        } catch {
          continue
        }
        if (r.type === 'system' && r.subtype === 'init') this.chatId = r.session_id
        toEvents(r, state).forEach(emit)
      }
    })
    this.proc.stderr.setEncoding('utf8').on('data', (c: string) => (stderr = (stderr + c).slice(-2000)))
    this.done = new Promise((resolve, reject) => {
      this.proc.on('error', reject)
      // A crash or outside kill exits with a signal and no code.
      this.proc.on('exit', (code, signal) =>
        (code || signal) && !this.stopped
          ? reject(new Error(stderr.trim() || `cursor-agent exited with ${code ? `code ${code}` : signal}`))
          : resolve(),
      )
    })
  }

  stop() {
    this.stopped = true
    this.proc.kill('SIGINT')
    setTimeout(() => this.proc.kill('SIGKILL'), 5000).unref()
  }
}
