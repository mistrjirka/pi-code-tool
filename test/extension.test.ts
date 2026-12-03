import { gzipSync } from 'node:zlib'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Session } from '../src/core/session.js'
import { decodeSessionState } from '../src/pi/state-codec.js'
import { describe, expect, it } from 'vitest'
import managedExtension, { APPROVAL_CHOICES, createPythonExtension } from '../src/pi/extension.js'
import type { HostTool } from '../src/index.js'

type AnyTool = {
  name: string
  description: string
  execute: (
    id: string,
    params: { code?: string; reset?: boolean; resume?: boolean; abandon?: boolean; output?: string; wait?: string; cancel?: string; offset?: number; limit?: number },
    signal?: AbortSignal,
    onUpdate?: (partial: unknown) => void,
    ctx?: unknown,
  ) => Promise<{ content: { type: string; text: string }[]; details: Record<string, unknown> }>
}

async function loadExtension(options: Parameters<typeof createPythonExtension>[0] = {}) {
  const tools: AnyTool[] = []
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => void)[]>()
  const api = {
    registerTool: (tool: AnyTool) => tools.push(tool),
    on: (event: string, handler: (event: unknown, ctx: unknown) => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
    },
  }
  await createPythonExtension({ toolStore: false, ...options })(api as never)
  if (tools.length !== 1) throw new Error('expected exactly one registered tool')
  return { tool: tools[0], handlers }
}

const greet: HostTool = {
  name: 'greet',
  description: 'Greet someone.',
  params: [{ name: 'name', type: 'str' }],
  returns: 'str',
  execute: ([name]) => `hello ${name}`,
}

describe('python pi extension', () => {
  it('registers a code tool with stubs and rules in the description', async () => {
    const { tool } = await loadExtension({ tools: [greet], noBuiltins: true })
    expect(tool.name).toBe('code')
    expect(tool.description).toContain('def greet(name: str) -> str:')
    expect(tool.description).toContain('Call listed helpers as Python functions')
    expect(tool.description).toContain('print(ls("."))')
    expect(tool.description).toContain('WITHOUT `await`')
  })

  it('lists the actually-importable modules in the rules', async () => {
    const { tool } = await loadExtension({ noBuiltins: true })
    expect(tool.description).toContain('ONLY these modules exist:')
    expect(tool.description).toMatch(/exist:.*\bjson\b/)
    expect(tool.description).toMatch(/exist:.*\bpathlib\b/)
    // The pinned Monty 1.0.0 supports time, so the live rules include it.
    expect(tool.description).toMatch(/exist:[^\n]*\btime\b/)
  })

  it('preloads common imports and allows normal Python variable reassignment across cells', async () => {
    const { tool, handlers } = await loadExtension({ noBuiltins: true, bridgePiTools: false })
    expect(tool.description).toContain('automatically import re, json, pathlib, os, math')
    expect((await tool.execute('one', { code: 'p = "first"; assert re.findall("a", "banana") == ["a", "a", "a"]' })).details.status).toBe('ok')
    const second = await tool.execute('two', { code: 'p = "second"; [p, json.loads("123"), str(Path("a")), math.sqrt(9), os.getcwd()]' })
    expect(second.details.status, second.content[0].text).toBe('ok')
    expect(second.content[0].text).toContain('["second",123,"a",3,"/"]')
    handlers.get('session_start')![0]({}, { sessionManager: { getBranch: () => [
      { type: 'message', message: { toolName: 'code', details: second.details } },
    ] } })
    expect((await tool.execute('three', { code: 'p = 10; p + 1' })).content[0].text).toBe('=> 11')
  })

  it('supports string and callable regex replacements and recursive read-only globbing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'code-defaults-'))
    try {
      await mkdir(join(root, 'sub'))
      await writeFile(join(root, 'a.py'), 'a')
      await writeFile(join(root, 'sub', 'b.py'), 'b')
      await writeFile(join(root, 'sub', 'no.txt'), 'n')
      const { tool } = await loadExtension({ root, noBuiltins: true, bridgePiTools: false })
      const regex = await tool.execute('regex', { code: 'print(re_subn("a", "x", "banana", 2)); print(re_sub(r"a", lambda m: "X", "banana")); print(re_subn(re.compile("a"), "x", "banana"))' })
      expect(regex.details.status, regex.content[0].text).toBe('ok')
      expect(regex.content[0].text).toContain("('bxnxna', 2)")
      expect(regex.content[0].text).toContain('bXnXnX')
      expect(regex.content[0].text).toContain("('bxnxnx', 3)")
      const glob = await tool.execute('glob', { code: '[str(p) for p in path_glob("/workspace", "**/*.py")]' })
      expect(glob.details.status, glob.content[0].text).toBe('ok')
      expect(glob.content[0].text).toBe('=> ["/workspace/a.py","/workspace/sub/b.py"]')
      const escape = await tool.execute('escape', { code: 'open("/workspace/a.py", "w").write("bad")' })
      expect(escape.details.status).toBe('error')
      expect(escape.content[0].text).toMatch(/read-only/i)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('preserves old strict checkpoints, then enables defaults on explicit reset', async () => {
    const old = new Session({ typeCheck: true })
    await old.run('p = "first"; kept = 42')
    const { tool, handlers } = await loadExtension({ noBuiltins: true, bridgePiTools: false })
    handlers.get('session_start')![0]({}, { sessionManager: { getBranch: () => [
      { type: 'message', message: { toolName: 'code', details: { state: old.dump() } } },
    ] } })
    expect((await tool.execute('old', { code: 'kept' })).content[0].text).toBe('=> 42')
    const failure = await tool.execute('old-error', { code: 'p = "second"' })
    expect(failure.details.status).toBe('error')
    expect(failure.content[0].text).toContain('previous strict checker')
    const fresh = await tool.execute('reset', { reset: true, code: 'p = "first"; json.loads("42")' })
    expect(fresh.content[0].text).toBe('=> 42')
    expect((await tool.execute('after', { code: 'p = "second"; p' })).content[0].text).toBe('=> "second"')
  })

  it('ignores inert execution placeholders but refuses real conflicting control IDs', async () => {
    const { tool } = await loadExtension({ noBuiltins: true, bridgePiTools: false })
    const ok = await tool.execute('p', { code: '2 + 2', output: '0', cancel: 'false', offset: 0, limit: 7168 })
    expect(ok.content[0].text).toBe('=> 4')
    const conflict = await tool.execute('p2', { code: 'raise AssertionError("must not run")', output: '12345678-1234-1234-1234-123456789abc' })
    expect(conflict.details.status).toBe('error')
    expect(conflict.content[0].text).toContain('do not combine')
  })

  it('honors a custom tool name', async () => {
    const { tool } = await loadExtension({ toolName: 'python', noBuiltins: true })
    expect(tool.name).toBe('python')
  })

  it('mounts the workspace, bridges pi tools, and includes builtins by default', async () => {
    const { tool } = await loadExtension({ root: '/tmp' })
    expect(tool.description).toContain('def http_get(')
    // bridged pi tools, with mutating ones called out as approval-gated
    expect(tool.description).toContain('def grep(')
    expect(tool.description).toContain('def bash(')
    expect(tool.description).toContain('bash/edit/write/bash_result pause the script')
    // the read-only mount replaces read_file; bridged ls replaces list_files
    expect(tool.description).not.toContain('def read_file(')
    expect(tool.description).not.toContain('def list_files(')
    expect(tool.description).toContain('/workspace')
    expect(tool.description).toContain('The /workspace path exists only inside Python')
    expect(tool.description).toContain('write()/edit() helpers to change files')
    expect(tool.description).toContain('edits=[{"oldText": "old text", "newText": "new text"}]')
    expect(tool.description).not.toContain('change real files with the regular edit/write tools')
  })

  it('keeps list_files and skips pi tools when the bridge is off', async () => {
    const { tool } = await loadExtension({ root: '/tmp', bridgePiTools: false })
    expect(tool.description).toContain('def list_files(')
    expect(tool.description).not.toContain('def bash(')
    expect(tool.description).not.toContain('helpers to change files')
  })

  it('runs bash through the managed default without requiring an RPC approval UI', async () => {
    const tools: AnyTool[] = []
    await managedExtension({ registerTool: (tool: AnyTool) => tools.push(tool), on() {} } as never)
    const [tool] = tools
    expect(tool.description).not.toContain('pause the script for per-call user approval')
    const result = await tool.execute('managed', { code: 'print(bash("printf noninteractive-ok"))' }, undefined, undefined, {
      hasUI: true,
      ui: { select: async () => { throw new Error('Unexpected approval dialog') } },
    })
    expect(result.details.status).toBe('ok')
    expect(result.content[0].text).toContain('noninteractive-ok')
  })

  it('asks via ctx.ui.select for gated calls and honors the answer', async () => {
    const { tool } = await loadExtension({ root: process.cwd() })
    const titles: string[] = []
    const makeCtx = (answer: string) => ({
      hasUI: true,
      ui: {
        select: async (title: string, _options: string[]) => {
          titles.push(title)
          return answer
        },
      },
    })
    const denied = await tool.execute(
      't1',
      { code: 'bash("echo hi")' },
      undefined,
      undefined,
      makeCtx(APPROVAL_CHOICES.deny),
    )
    expect(denied.details.status).not.toBe('ok')
    expect(denied.content[0].text).toContain('PermissionError')
    expect(titles[0]).toContain('bash("echo hi")')

    const approved = await tool.execute(
      't2',
      { code: 'bash("echo hi").strip()' },
      undefined,
      undefined,
      makeCtx(APPROVAL_CHOICES.approve),
    )
    expect(approved.content[0].text).toContain('hi')

    // the dialog must show the whole call, not a 110-char prefix — the user
    // approves what they can read
    const long = `bash("echo start-${'x'.repeat(150)}-end")`
    await tool.execute('t3', { code: long }, undefined, undefined, makeCtx(APPROVAL_CHOICES.deny))
    expect(titles[2]).toContain('-end')
  })

  it('suspends on "Decide later" and resumes across a simulated restart', async () => {
    const { tool, handlers } = await loadExtension({ root: process.cwd() })
    const makeCtx = (answer: string) => ({
      hasUI: true,
      ui: { select: async () => answer },
    })

    const suspended = await tool.execute(
      't1',
      { code: 'pre = len("xy")\nout = bash("echo approved-later")\nf"{pre}:{out.strip()}"' },
      undefined,
      undefined,
      makeCtx(APPROVAL_CHOICES.suspend),
    )
    expect(suspended.details.status).not.toBe('ok')
    expect(suspended.content[0].text).toContain('[suspended]')
    expect(suspended.content[0].text).toContain('"resume": true')

    // restart pi: state (including the suspension) restores from details
    const sessionStart = handlers.get('session_start')![0]
    sessionStart(
      {},
      {
        sessionManager: {
          getBranch: () => [
            { type: 'message', message: { toolName: 'code', details: suspended.details } },
          ],
        },
      },
    )

    const resumed = await tool.execute(
      't2',
      { resume: true },
      undefined,
      undefined,
      makeCtx(APPROVAL_CHOICES.approve),
    )
    expect(resumed.details.status).toBe('ok')
    expect(resumed.content[0].text).toContain('2:approved-later')
  })

  it('persists explicit abandonment of a suspension even when the next run fails', async () => {
    const { tool, handlers } = await loadExtension({ root: process.cwd() })
    const makeCtx = (answer: string) => ({
      hasUI: true,
      ui: { select: async () => answer },
    })

    const suspended = await tool.execute(
      't1',
      { code: 'bash("echo pending")' },
      undefined,
      undefined,
      makeCtx(APPROVAL_CHOICES.suspend),
    )
    expect(suspended.content[0].text).toContain('[suspended]')

    // different code is rejected while the suspension is protected
    const blocked = await tool.execute('t2', { code: '1 / 0' })
    expect(blocked.content[0].text).toContain('script is suspended')
    expect(blocked.content[0].text).toContain('new code was not run')

    // explicit abandon discards the suspension, then the requested code runs
    const failed = await tool.execute('t3', { abandon: true, code: '1 / 0' })
    expect(failed.content[0].text).toContain('discarded the previously suspended script')
    expect(failed.content[0].text).toContain('ZeroDivisionError')

    // a restart restored from the FAILED run's details must not resurrect it
    const sessionStart = handlers.get('session_start')![0]
    sessionStart(
      {},
      {
        sessionManager: {
          getBranch: () => [
            { type: 'message', message: { toolName: 'code', details: failed.details } },
          ],
        },
      },
    )
    const resumed = await tool.execute('t4', { resume: true })
    expect(resumed.content[0].text).toContain('nothing is suspended')
  })

  it('explains when there is nothing to resume', async () => {
    const { tool } = await loadExtension({ noBuiltins: true, bridgePiTools: false })
    const result = await tool.execute('t1', { resume: true })
    expect(result.content[0].text).toContain('nothing is suspended')
  })

  it('denies gated calls headlessly unless autoApprove is set', async () => {
    const { tool } = await loadExtension({ root: process.cwd() })
    const headless = await tool.execute(
      't1',
      { code: 'bash("echo hi")' },
      undefined,
      undefined,
      { hasUI: false, ui: {} },
    )
    expect(headless.details.status).not.toBe('ok')
    expect(headless.content[0].text).toContain('PermissionError')

    const { tool: auto } = await loadExtension({ root: process.cwd(), autoApprove: true })
    const allowed = await auto.execute(
      't1',
      { code: 'bash("echo hi").strip()' },
      undefined,
      undefined,
      { hasUI: false, ui: {} },
    )
    expect(allowed.content[0].text).toContain('hi')
  })

  it('provides read_file when the mount is disabled', async () => {
    const { tool } = await loadExtension({ root: '/tmp', mountWorkspace: false })
    expect(tool.description).toContain('def read_file(')
    expect(tool.description).not.toContain('/workspace')
  })

  it('reads workspace files through the mount with open()', async () => {
    const { tool } = await loadExtension({ root: process.cwd() })
    const result = await tool.execute('t1', {
      code: 'import json\njson.loads(open("/workspace/package.json").read())["name"]',
    })
    const { default: pkg } = await import('../package.json', { with: { type: 'json' } })
    expect(result.content[0].text).toBe(`=> "${pkg.name}"`)
  })

  it('falls back to read_file when the mount root is missing', async () => {
    const { tool } = await loadExtension({ root: '/nonexistent-dir-for-pi-code-tool-test' })
    expect(tool.description).toContain('def read_file(')
    expect(tool.description).not.toContain('/workspace')
  })

  it('teaches equivalent direct and Python file changes only when the bridge is on', async () => {
    const grab = async (options: Parameters<typeof createPythonExtension>[0]) => {
      const tools: { promptGuidelines?: string[] }[] = []
      await createPythonExtension({ toolStore: false, ...options })({
        registerTool: (t: unknown) => tools.push(t as (typeof tools)[number]),
        on: () => {},
      } as never)
      return tools[0].promptGuidelines!.join('\n')
    }
    expect(await grab({ root: '/tmp' })).toContain('Use direct edit/write tools or their available Python helpers')
    expect(await grab({ root: '/tmp', bridgePiTools: false })).not.toContain('Use direct edit/write tools or their available Python helpers')
  })

  it('keeps helper availability in the current tool description', async () => {
    const tools: { promptGuidelines?: string[] }[] = []
    const api = {
      registerTool: (t: unknown) => tools.push(t as (typeof tools)[number]),
      on: () => {},
    }
    await createPythonExtension({ tools: [greet], noBuiltins: true, toolStore: false })(
      api as never,
    )
    const guidelines = tools[0].promptGuidelines!.join('\n')
    expect(guidelines).toContain('current code tool description')
    expect(guidelines).not.toContain('list_files')
  })

  it('preserves valid restored state after an ordinary code error without suggesting a reset', async () => {
    const { tool, handlers } = await loadExtension({ noBuiltins: true })
    const first = await tool.execute('t1', { code: 'kept = 1' })

    const sessionStart = handlers.get('session_start')![0]
    sessionStart(
      {},
      {
        sessionManager: {
          getBranch: () => [
            { type: 'message', message: { toolName: 'code', details: first.details } },
          ],
        },
      },
    )

    const failed = await tool.execute('t2', { code: 'missing_name' })
    expect(failed.content[0].text).toContain('missing_name')
    expect(failed.content[0].text).not.toContain('reset=true')
    expect(failed.details.state).toBe(first.details.state)
    const failedAgain = await tool.execute('t3', { code: 'missing_name' })
    expect(failedAgain.content[0].text).not.toContain('reset=true')
    expect((await tool.execute('t4', { code: 'kept' })).content[0].text).toBe('=> 1')
  })

  it('persists unchanged state for ordinary failed runs', async () => {
    const { tool } = await loadExtension({ noBuiltins: true })
    const ok = await tool.execute('t1', { code: 'x = 1' })
    const failed = await tool.execute('t2', { code: '1 / 0' })
    expect(failed.details.state).toBe(ok.details.state)
  })

  it('blocks writes through the mount', async () => {
    const { tool } = await loadExtension({ root: process.cwd() })
    const result = await tool.execute('t1', {
      code: 'open("/workspace/evil.txt", "w").write("x")',
    })
    expect(result.details.status).not.toBe('ok')
    expect(result.content[0].text).toContain('PermissionError')
  })

  it('runs code, returns the result, and persists state across calls', async () => {
    const { tool } = await loadExtension({ tools: [greet], noBuiltins: true })
    const first = await tool.execute('t1', { code: 'msg = greet("pi")\nmsg' })
    expect(first.content[0].text).toBe('=> "hello pi"')
    expect(first.details.status).toBe('ok')
    expect(first.details.calls).toEqual(['greet'])

    const second = await tool.execute('t2', { code: 'msg.upper()' })
    expect(second.content[0].text).toBe('=> "HELLO PI"')
  })

  it('streams print output via onUpdate and reports it in the final content', async () => {
    const { tool } = await loadExtension({ noBuiltins: true })
    const updates: string[] = []
    const result = await tool.execute(
      't1',
      { code: 'for i in range(3):\n    print(i)' },
      undefined,
      (partial) => {
        const p = partial as { content: { text: string }[] }
        updates.push(p.content[0].text)
      },
    )
    expect(updates.at(-1)).toBe('0\n1\n2\n')
    expect(result.content[0].text).toBe('0\n1\n2\n')
  })

  it('returns tracebacks as content, not a throw', async () => {
    const { tool } = await loadExtension({ noBuiltins: true })
    const result = await tool.execute('t1', { code: '1 / 0' })
    expect(result.details.status).not.toBe('ok')
    expect(result.content[0].text).toContain('ZeroDivisionError')
  })

  it('resets state when asked', async () => {
    const { tool } = await loadExtension({ noBuiltins: true })
    await tool.execute('t1', { code: 'x = 1' })
    const result = await tool.execute('t2', { code: 'x', reset: true })
    expect(result.details.status).not.toBe('ok')
    expect(result.content[0].text).toContain('not defined')
  })

  it('restores only the newest snapshot without reading older lazy states', async () => {
    const { tool, handlers } = await loadExtension({ noBuiltins: true, bridgePiTools: false })
    const first = await tool.execute('t1', { code: 'previous_value = 7' })
    expect(first.details.status).toBe('ok')
    let oldStateReads = 0
    const oldDetails = { status: 'ok' }
    Object.defineProperty(oldDetails, 'state', {
      enumerable: true,
      get() {
        oldStateReads += 1
        throw new Error('An older state snapshot was unnecessarily read')
      },
    })
    const sessionStart = handlers.get('session_start')![0]
    sessionStart({}, {
      sessionManager: { getBranch: () => [
        { type: 'message', message: { toolName: 'code', details: oldDetails } },
        { type: 'message', message: { toolName: 'code', details: first.details } },
      ] },
    })
    expect(oldStateReads).toBe(0)
    const restored = await tool.execute('t2', { code: 'previous_value + 1' })
    expect(restored.content[0].text).toContain('=> 8')
    expect(oldStateReads).toBe(0)
  })

  it('restores session state from branch details on session_start', async () => {
    const { tool, handlers } = await loadExtension({ tools: [greet], noBuiltins: true })
    const first = await tool.execute('t1', { code: 'kept = greet("again")' })

    // Simulate a fresh pi session whose branch contains the prior tool result.
    const sessionStart = handlers.get('session_start')![0]
    sessionStart(
      {},
      {
        sessionManager: {
          getBranch: () => [
            { type: 'message', message: { toolName: 'code', details: first.details } },
          ],
        },
      },
    )

    const result = await tool.execute('t2', { code: 'kept' })
    expect(result.content[0].text).toBe('=> "hello again"')
  })

  it('ignores state recorded under other tool names', async () => {
    const { tool, handlers } = await loadExtension({ noBuiltins: true })
    const first = await tool.execute('t1', { code: 'x = 7' })

    const sessionStart = handlers.get('session_start')![0]
    sessionStart(
      {},
      {
        sessionManager: {
          getBranch: () => [
            { type: 'message', message: { toolName: 'python', details: first.details } },
          ],
        },
      },
    )

    const result = await tool.execute('t2', { code: 'x' })
    expect(result.details.status).not.toBe('ok')
    expect(result.content[0].text).toContain('not defined')
  })
})

describe('legacy extension state retention', () => {
  it.each(['plain', 'gzip'])('preserves exact %s bytes after lazy reconstruction fails', async (format) => {
    let effects = 0
    const effect: HostTool = {
      name: 'effect', description: 'effect', params: [], returns: 'int',
      execute: () => ++effects,
    }
    const { tool, handlers } = await loadExtension({ tools: [effect], noBuiltins: true, bridgePiTools: false })
    const raw = JSON.stringify({
      version: 2, snippets: [{ code: 'raise AssertionError("missing old observation")' }],
      calls: [], stdout: '',
    }, null, 2)
    const encoded = format === 'plain' ? raw :
      'pi-code-tool:gzip-v1:' + gzipSync(raw, { level: 9 }).toString('base64')
    const start = handlers.get('session_start')![0]
    start({}, { sessionManager: { getBranch: () => [
      { type: 'message', message: { toolName: 'code', details: { state: encoded } } },
    ] } })
    const failed = await tool.execute('failed', { code: 'effect()' })
    expect(failed.details.status).toBe('error')
    expect(failed.content[0].text).toContain('AssertionError')
    expect(failed.details.state).toBe(encoded)
    expect(effects).toBe(0)
    const retry = await tool.execute('retry', { code: 'effect()' })
    expect(retry.details.state).toBe(encoded)
    expect(effects).toBe(0)
    const reset = await tool.execute('reset', { reset: true, code: 'effect()' })
    expect(reset.details.status).toBe('ok')
    expect(effects).toBe(1)
    expect(JSON.parse(decodeSessionState(String(reset.details.state))).version).toBe(3)
  })

  it('persists explicit legacy abandonment instead of returning the old paused encoding', async () => {
    const { tool, handlers } = await loadExtension({ noBuiltins: true, bridgePiTools: false })
    const raw = JSON.stringify({
      version: 1, snippets: [{ code: 'kept = 7' }], calls: [], stdout: '',
      suspended: { code: 'unavailable_pending_tool()', cacheLen: 0 },
    })
    const encoded = 'pi-code-tool:gzip-v1:' + gzipSync(raw, { level: 9 }).toString('base64')
    const start = handlers.get('session_start')![0]
    const restore = (value: unknown) => start({}, { sessionManager: { getBranch: () => [
      { type: 'message', message: { toolName: 'code', details: { state: value } } },
    ] } })
    restore(encoded)
    const abandoned = await tool.execute('abandon', { abandon: true })
    expect(abandoned.details.status).toBe('ok')
    expect(abandoned.details.state).not.toBe(encoded)
    expect(JSON.parse(decodeSessionState(String(abandoned.details.state))).suspended).toBeUndefined()
    restore(abandoned.details.state)
    const result = await tool.execute('kept', { code: 'kept' })
    expect(result.content[0].text).toBe('=> 7')
    expect(JSON.parse(decodeSessionState(String(result.details.state))).version).toBe(3)
  })
})
