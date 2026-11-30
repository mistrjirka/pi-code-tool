# pi-code-tool

A code-mode meta-tool for agent harnesses: the agent writes sandboxed Python (via
[@pydantic/monty](https://github.com/pydantic/monty)) that calls host tools as plain
functions — and can save working code as named, reusable ephemeral tools. First target
harness: [pi](https://pi.dev).

- **Plan**: [PLAN.md](PLAN.md) — M0–M5 (MVP) complete
- **Research notes**: [docs/research/](docs/research/)

## Install (as a pi package)

```bash
pi install npm:pi-code-tool
pi install /path/to/checkout   # or straight from a local clone (builds dist/ first: npm run build)
```

`@pydantic/monty` (including its platform-specific native binary) and `typebox` are
regular npm `dependencies`, so pi's installer pulls them in automatically;
`@earendil-works/pi-coding-agent` is a peer dependency satisfied by pi itself.

## Why

LLMs compose code better than they compose chained JSON tool calls: loops, filtering,
and aggregation happen inside the sandbox, and intermediate data never enters model
context — only what the code `print()`s. See `docs/research/01-code-mode-articles.md`
for the evidence (Cloudflare Code Mode, Anthropic programmatic tool calling, smolagents).

## What you get

Installing registers a `code` tool. **pi's own tools are bridged into the sandbox**
as plain Python functions: `read`, `grep`, `find`, `ls` dispatch directly, so the
model can loop/filter/compose them in one snippet instead of one model round-trip
per call. The workspace is also **mounted read-only at `/workspace`** for plain
`open()`/`pathlib` reads (monty enforces read-only mode, symlink-escape and
`..`-traversal protection), plus `http_get` (host-side fetch) and
`save_tool`/`delete_tool`/`list_saved_tools`/`read_tool` for building a toolbox in
`.pi/code-tools/*.py` (plain, user-editable Python files that auto-load into future
sessions). Variables persist across calls; state rides in tool-result `details`, so
it survives session restore and branching.

The managed PiTTy export runs `bash`, `edit`, and `write` through the session's tool
settings without an extra approval dialog. Factory callers use per-call approval
unless they set `autoApprove: true`. A denied call raises a catchable
`PermissionError`. "Decide later" saves the paused interpreter frame:
`{"resume": true}` continues at that call, including after a restart, and
`{"abandon": true}` discards the remaining steps. Completed calls never repeat.

Interactive cells use Python's dynamic types by default. Fresh or explicitly reset
sessions preload `re`, `json`, `pathlib` (including `Path`), `os` and `math`,
subject to the interpreter's actual capabilities. They also provide:

- `re_subn(pattern, repl, text, count=0, flags=0)` and `re_sub(...)` for string
  or callable regex replacements, using the sandbox's regex engine.
- `path_glob(root, pattern)` for sorted Path results in the read-only mount
  (supports `*`, `?`, `**`; no bracket classes).
- `bash_result(command, ...)` through the same Pi bash permission checks,
  returning structured output and exit status, even on nonzero exits.
  Inspect `exit_code`; `None` means it is unknown or the command is still running. Detached tasks return `task_id`. Aborts, timeouts and policy failures still raise.

Static checking remains opt-in via `typeCheck: true`, and saved tools must
include their own imports for portable validation. Existing native checkpoints
retain their original checker and helper set without replay; reset only when
discarding the Python state is acceptable. A failed cell rolls back Python
variables, not completed host actions. Syntax, sandbox enforcement and
registered Pi tool validation still apply.

## Output and user steering

Small results remain unchanged. Larger results show a bounded beginning and end,
including final diagnostics, plus an output id. Printed output beyond the preview
is saved in private files under the agent directory. Read only the needed page:

```json
{"output": "returned-output-id", "offset": 0, "limit": 4096}
```

Offsets are bytes. Each page returns the next valid UTF-8 offset. Pages are limited
to 7 KiB. Stored output is limited to 64 MiB per execution; the result states when
that limit or a storage error prevents saving everything. Tool-result details
contain the id and byte counts, not the full output. Branches in the same workspace
can read earlier output ids.

With the managed runtime's user-steering hooks, a new message releases the
foreground immediately and returns a running cell id. The current host call keeps
running. Before the next host call, the interpreter saves a paused frame.

- `{"wait": "returned-cell-id"}` collects the existing execution without rerunning it.
- If it paused for input, address the new request, then use `{"resume": true}` to
  continue or `{"abandon": true}` to discard the remaining steps.
- `{"cancel": "returned-cell-id"}` explicitly aborts a live cell and collects its
  result. Completed host effects remain. Stopping a later foreground wait returns
  the cell handle without cancelling the background call.
- New code cannot compete with an uncollected cell in the same Python session.
- Before a managed agent settles, it waits for the active host call to finish and
  publishes the saved result, edited-file evidence, and usage once. New user input
  interrupts this wait. The remaining Python steps stay paused until resumed.
  An explicit Stop during this settlement wait cancels the live cell.
- Reading an already collected cell shows saved output without continuation
  instructions and leaves the current Python state unchanged.
- Completed cells can be collected after restarting Pi. An unfinished record after
  restart has an unknown outcome. Check the host effects before abandoning or
  resetting it. The extension never replays that execution.

Pure Python runs can yield only when the interpreter reaches a host-call boundary
or returns. The existing execution-time limit still applies. Older Pi runtimes
without the steering hooks retain the normal wait-until-finished behavior.

## Example pi session

```text
$ pi
> Use the code tool to fetch https://api.github.com/repos/pydantic/monty,
  report the star count, and save a reusable tool gh_stars(repo) for next time.

  ● Code
    data = json.loads(http_get("https://api.github.com/repos/pydantic/monty"))
    print(f"stars: {data['stargazers_count']}")
    tool_code = (
        "def gh_stars(repo):\n"
        "    import json\n"
        "    url = f'https://api.github.com/repos/{repo}'\n"
        "    return json.loads(http_get(url))['stargazers_count']\n"
    )
    save_tool("gh_stars", tool_code, "Return the GitHub star count for owner/repo.")

pydantic/monty currently has 1,234 stars. I saved gh_stars(repo) for future use.
```

In a later session — no redefinition needed, `gh_stars` auto-loads:

```text
> how many stars does josephkern/pi-code-tool have?

  ● Code
    gh_stars("josephkern/pi-code-tool")
```

Because the work happens in one sandboxed snippet, intermediate data (the full API
response, loop iterations, file contents) never enters the model's context — only
what the code prints comes back.

## Configuration

The default export works out of the box. For custom host tools or a different tool
name, re-export from your own extension file (e.g. `.pi/extensions/code.ts`):

```ts
import { createPythonExtension } from 'pi-code-tool/pi'

export default createPythonExtension({
  toolName: 'code',              // rename if your model responds better to e.g. 'python'
  root: process.cwd(),           // workspace root for mounts, file tools, and the default store
  mountWorkspace: true,          // false: no /workspace mount, read_file tool instead
  bridgePiTools: true,           // false: don't expose pi's read/grep/find/ls/bash/edit/write
  noBuiltins: false,             // true: skip read_file/list_files/http_get starter tools
  toolStore: '.pi/code-tools',   // false: disable save_tool/delete_tool/list/read helpers
  typeCheck: false,              // true: opt into strict pre-execution checking
  autoApprove: false,            // true: run bash/edit/write without asking (headless automation)
  limits: { maxDurationSecs: 5, maxMemory: 64 * 1024 * 1024 },
  tools: [
    {
      name: 'query_db',
      description: 'Run a read-only SQL query.',
      params: [{ name: 'sql', type: 'str' }],
      returns: 'list[dict]',
      returnsDescription: 'rows as dicts',
      execute: async ([sql]) => db.query(String(sql)),
    },
  ],
})
```

## Develop against this repo

```bash
pi -e src/pi/extension.ts        # load straight from source, no build needed
```

## Use as a library

```ts
import { CodeRunner, createBuiltinTools } from 'pi-code-tool'

const runner = new CodeRunner({ tools: createBuiltinTools({ root: process.cwd() }) })
const result = await runner.run('len(list_files("."))')
if (result.status === 'ok') console.log(result.output)
```

`RunResult` is a discriminated union with `status: 'ok' | 'error' | 'suspended'`,
`stdout`, `stdoutTruncated`, and per-call traces. `Session` adds persistent state
across runs by saving the interpreter heap and paused call stack. Later calls run
only the new snippet. Earlier filesystem reads, tool calls, approvals and printed
output do not run again. New reads still see the current mounted files.

State serializes to JSON with native checkpoint bytes through
`dump()` / `Session.load()`. If an approval gate suspends a run, call
`session.resume()` to continue at that call, or `session.abandon()`
to discard its frame. Each operation closes its interpreter workers.

A failed snippet restores the previous Python heap. Host changes already made
are not undone. If an accepted resume fails after doing work, its pending frame
is discarded so another resume cannot repeat completed calls. A denial that
stops before further work can be retried at the same gate.

### Saved-state compatibility

This fork pins `@pydantic/monty@1.0.0` and requires Node 20 or newer.

- Version-3 state uses native checkpoints. Each checkpoint is limited to 64 MiB
  by default. Native source/type metadata can grow across feeds. The source
  of a pending snippet has the same bound. Exceeding a
  limit returns an error and preserves the last committed heap.
- Legacy version-1/version-2 state imports on first use, including plain JSON
  and compressed Pi snapshots. Recovery reconstructs saved variables and functions
  from recorded inputs, code, and cached helper results. Historical helpers never
  execute again, and historical output and approvals stay suppressed. New code
  starts only after the saved helper cache is fully consumed.
- Legacy state did not record direct filesystem observations. Import reads the
  current read-only mounts during recovery, matching the old continuation behavior. It cannot
  recover missing original file bytes. After import, native checkpoints retain
  those values and stop further historical reads. Even a writable SDK mount is
  restricted to read-only access during import. Non-filesystem OS calls use native
  default errors during recovery, so historical code cannot introduce a sleep.
- If historical assertions, helper types, or cached call order no longer match,
  import reports the specific cause and preserves the exact original snapshot.
  Fix the cause and retry, or explicitly reset. Cached calls never fall through
  to live execution on failure. Version-1 calls may lack argument keys, and the
  old version-2 serializer did not retain dictionary contents in its call keys.
- Import uses recorded inputs only. New-call inputs affect only new code.
  A legacy paused frame uses its saved pending inputs, while its separate rollback
  heap retains completed inputs for explicit abandonment.
- Changing the interpreter version, helper parameter/return types, type-check
  setting, script name, or configured execution limits requires an explicit
  reset. Tool descriptions and registration order do not force a reset.
- Execution time resets for each new snippet and excludes host-tool waits.
  Resuming a paused snippet retains its remaining execution budget.
- `maxAllocations` is no longer supported. Use `maxMemory` instead.
- A resumed frame keeps its original inputs. New inputs belong to a new snippet.
- `probeImportableModules()`, `probeTypeCheckerGaps()` and
  `ToolRegistry.renderTypeStubs()` are now asynchronous.

## Develop

```bash
npm install
npm test            # vitest
npm run typecheck
npm run smoke       # verifies monty primitives on your machine
npx tsx examples/demo.ts
```

## Architecture

```
src/core/    runner.ts    CodeRunner: owns native feed/resume dispatch; tool dispatch,
                          tracebacks, limits, abort, per-call traces
             registry.ts  ToolRegistry + Python/typecheck stub rendering + prompt rules
             builtins.ts  read_file / list_files / http_get starter tools
             session.ts   Persistent native heap and approval checkpoints
             runtime.ts   Worker lifetime, version pin, and bounded checkpoints
             toolstore.ts Agent-saved tools as plain .py files + manage-from-sandbox
src/pi/      extension.ts pi adapter: `code` tool (configurable name), streaming output, branch-safe state
             bridge.ts    pi built-in tools → Python stubs and session dispatch
             output.ts    Bounded previews and recoverable output pages
             execution.ts Foreground yielding and durable cell completion records
```

Historical Monty 0.0.18 findings are retained in
[docs/research/03-monty.md](docs/research/03-monty.md).
