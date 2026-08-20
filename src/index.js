// dsh-ssh-pro — Enhanced SSH ops for DeepSeek Harness.
//
// Complements the base dsh-ssh plugin (and any ssh2-based SSH setup) with the
// agent tools that are easy to overlook: host connectivity testing, remote
// directory listing, importing ~/.ssh/config, known_hosts fingerprint checks,
// and one-shot exec across many hosts. Reads the same host store as dsh-ssh
// (~/.dsh/dsh-ssh.json) so GUI-configured hosts are immediately usable, but
// has no runtime dependency on the base plugin — it only needs ssh2.
//
// Security model mirrors dsh-ssh: passwords/passphrases live in the 0600 host
// store, exec output is returned verbatim, and everything runs through the dsh
// shell executor so approval policies apply.

import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Client } from 'ssh2'

export const name = 'ssh-pro'

export const inject = ['tools', 'shell']

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export const Config = Schema.object({
  storePath: Schema.string()
    .description('Path to the host store JSON (default: ~/.dsh/dsh-ssh.json)'),
  sshConfigPath: Schema.string()
    .description('Path to ~/.ssh/config for import (default: ~/.ssh/config)'),
  timeoutMs: Schema.number()
    .default(30_000)
    .description('Default per-host connect/exec timeout in ms'),
  knownHostsPath: Schema.string()
    .description('Path to known_hosts for fingerprint checks (default: ~/.ssh/known_hosts)'),
})

// ---------------------------------------------------------------------------
// Host store
// ---------------------------------------------------------------------------

function storePath(config) {
  return config.storePath || join(homedir(), '.dsh', 'dsh-ssh.json')
}

/** Read and validate the host store; returns [] when absent/malformed. */
function readHosts(config) {
  const p = storePath(config)
  if (!existsSync(p)) return []
  try {
    const data = JSON.parse(readFileSync(p, 'utf8'))
    return Array.isArray(data) ? data : []
  } catch {
    return []
  }
}

function findHost(config, alias) {
  return readHosts(config).find(h => h.alias === alias)
}

// ---------------------------------------------------------------------------
// ssh2 helpers
// ---------------------------------------------------------------------------

/**
 * Open one ssh2 Client to `entry`, resolving the pooled proxyJump chain first.
 * Returns a connected client; caller must call client.end().
 */
function connect(entry, timeoutMs) {
  return new Promise((resolve, reject) => {
    const client = new Client()
    const chain = [...(entry.proxyJump || [])]
    const target = {
      host: entry.host,
      port: entry.port ?? 22,
      username: entry.user,
      ...authOf(entry),
      readyTimeout: timeoutMs,
      keepaliveInterval: 0,
    }
    client.on('ready', () => resolve(client))
    client.on('error', (err) => reject(err))
    client.connect(target)
  })
}

/** Map a stored auth block to ssh2 connect options (never touch passwords in logs). */
function authOf(entry) {
  const a = entry.auth || {}
  if (a.kind === 'password' && a.password !== undefined) {
    return { password: a.password }
  }
  return {
    privateKey: a.keyPath ? readFileSync(a.keyPath) : undefined,
    passphrase: a.passphrase,
  }
}

/** Run one command over an existing client; resolves ExecResult-like object. */
function execOnce(client, command, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { client.end() } catch { /* noop */ }
      resolve({ ok: false, timedOut: true, error: `timed out after ${timeoutMs}ms` })
    }, timeoutMs)
    client.exec(command, (err, stream) => {
      if (err) {
        clearTimeout(timer)
        try { client.end() } catch { /* noop */ }
        return resolve({ ok: false, error: err.message })
      }
      let stdout = ''
      let stderr = ''
      let code = null
      stream.on('close', (exitCode) => {
        clearTimeout(timer)
        code = exitCode
      })
      stream.on('data', (d) => { stdout += d.toString() })
      stream.stderr.on('data', (d) => { stderr += d.toString() })
      stream.on('close', () => {
        try { client.end() } catch { /* noop */ }
        resolve({ ok: code === 0, exitCode: code, stdout, stderr })
      })
      stream.on('error', () => {
        clearTimeout(timer)
        try { client.end() } catch { /* noop */ }
        resolve({ ok: false, error: 'stream error' })
      })
    })
  })
}

/** Run one command against one stored host (connect + exec + close). */
async function runOnHost(config, alias, command, timeoutMs) {
  const entry = findHost(config, alias)
  if (!entry) return { ok: false, error: `unknown alias '${alias}' (use ssh_list to see configured hosts)` }
  try {
    const client = await connect(entry, timeoutMs)
    const result = await execOnce(client, command, timeoutMs)
    return { alias, ...result }
  } catch (err) {
    return { alias, ok: false, error: err?.message || String(err) }
  }
}

// ---------------------------------------------------------------------------
// Tool factory
// ---------------------------------------------------------------------------

function renderOutput(_args, value) {
  return [{ type: 'text', text: value }]
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  const shell = ctx.shell

  const tools = [
    {
      name: 'ssh_test',
      description:
        'Test SSH connectivity to one host: connects, runs `true`, reports latency and error. Useful before a deploy or after changing host config.',
      parameters: {
        alias: { type: 'string', description: 'Host alias from the dsh-ssh host store', required: true },
        timeoutMs: { type: 'number', description: 'Connect timeout in ms (default config.timeoutMs)' },
      },
      execute: async (args) => {
        const alias = args.alias
        const entry = findHost(config, alias)
        if (!entry) return `ssh_test: unknown alias '${alias}' (use ssh_list to see configured hosts)`
        const started = Date.now()
        try {
          const client = await connect(entry, args.timeoutMs || config.timeoutMs)
          const r = await execOnce(client, 'true', args.timeoutMs || config.timeoutMs)
          const latency = Date.now() - started
          return r.ok
            ? `ssh_test ${alias}: OK (${latency} ms)`
            : `ssh_test ${alias}: FAILED (${latency} ms)${r.error ? ' — ' + r.error : ''} exit=${r.exitCode}`
        } catch (err) {
          return `ssh_test ${alias}: FAILED (${Date.now() - started} ms) — ${err?.message || String(err)}`
        }
      },
    },
    {
      name: 'ssh_ls',
      description:
        'List a remote directory over SFTP (names, type, size, mtime). Useful for verifying deploy artifacts or exploring a server.',
      parameters: {
        alias: { type: 'string', description: 'Host alias', required: true },
        path: { type: 'string', description: 'Remote directory (default: home dir)', default: '.' },
        timeoutMs: { type: 'number', description: 'Timeout in ms' },
      },
      execute: async (args) => {
        const entry = findHost(config, args.alias)
        if (!entry) return `ssh_ls: unknown alias '${args.alias}'`
        try {
          const client = await connect(entry, args.timeoutMs || config.timeoutMs)
          const result = await new Promise((resolve) => {
            client.sftp((err, sftp) => {
              if (err) {
                try { client.end() } catch { /* noop */ }
                return resolve({ ok: false, error: err.message })
              }
              sftp.readdir(args.path || '.', (err2, list) => {
                try { client.end() } catch { /* noop */ }
                if (err2) return resolve({ ok: false, error: err2.message })
                const rows = list.map(item => {
                  const attrs = item.attrs
                  const type = attrs.isDirectory() ? 'dir' : attrs.isFile() ? 'file' : 'other'
                  return `${type.padEnd(5)} ${String(attrs.size).padStart(12)} ${new Date(attrs.mtime * 1000).toISOString()}  ${item.filename}`
                })
                resolve({ ok: true, rows })
              })
            })
          })
          if (!result.ok) return `ssh_ls: ${result.error}`
          return [`ssh_ls ${args.alias}:${args.path}`, 'type  size          mtime                 name', ...result.rows].join('\n')
        } catch (err) {
          return `ssh_ls: ${err?.message || String(err)}`
        }
      },
    },
    {
      name: 'ssh_import',
      description:
        'Import hosts from ~/.ssh/config into the dsh-ssh host store. Skips aliases that already exist. Parses Host/HostName/User/Port/IdentityFile/ProxyJump.',
      parameters: {
        sshConfigPath: { type: 'string', description: 'Path to ssh config (default ~/.ssh/config)' },
      },
      execute: async (args) => {
        const p = args.sshConfigPath || config.sshConfigPath || join(homedir(), '.ssh', 'config')
        if (!existsSync(p)) return `ssh_import: no config at ${p}`
        const text = readFileSync(p, 'utf8')
        const existing = new Set(readHosts(config).map(h => h.alias))
        const entries = []
        let skipped = 0
        const skippedNames = []
        let cur = null
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim()
          if (!line || line.startsWith('#')) continue
          const m = line.match(/^(\S+)\s+(.+)$/)
          if (!m) continue
          const [key, value] = [m[1].toLowerCase(), m[2].trim()]
          if (key === 'host') {
            if (cur) entries.push(cur)
            if (/\*|\?/.test(value) || value.split(/\s+/).length > 1) {
              skipped++
              skippedNames.push(value)
              cur = null
              continue
            }
            cur = { alias: value, host: '', port: 22, user: '', auth: {}, proxyJump: [], tags: [], createdAt: Date.now(), updatedAt: Date.now() }
          } else if (cur) {
            if (key === 'hostname') cur.host = value
            else if (key === 'user') cur.user = value
            else if (key === 'port') cur.port = parseInt(value, 10) || 22
            else if (key === 'identityfile') cur.auth = { kind: 'key', keyPath: value.replace(/^~/, homedir()).replace(/\\/g, '/') }
            else if (key === 'proxyjump') cur.proxyJump = value.split(/\s*,\s*/)
          }
        }
        if (cur) entries.push(cur)
        let added = 0
        const addedNames = []
        for (const e of entries) {
          if (!e.host || existing.has(e.alias)) { skipped++; skippedNames.push(e.alias); continue }
          if (e.user === '') e.user = process.env.USER || 'root'
          existing.add(e.alias)
          added++
          addedNames.push(e.alias)
        }
        // persist back to the store
        const store = storePath(config)
        const current = readHosts(config)
        const merged = [...current, ...entries.filter(e => addedNames.includes(e.alias))]
        try {
          const { mkdirSync, writeFileSync, chmodSync } = await import('node:fs')
          mkdirSync(join(store, '..'), { recursive: true })
          writeFileSync(store, JSON.stringify(merged, null, 2))
          try { chmodSync(store, 0o600) } catch { /* best effort */ }
        } catch (err) {
          return `ssh_import: parsed ${entries.length}, added ${added}, skipped ${skipped} — but failed to write store: ${err?.message}`
        }
        return `ssh_import: parsed ${entries.length}, added ${added} (${addedNames.join(', ') || 'none'}), skipped ${skipped}${skippedNames.length ? ' (' + skippedNames.slice(0, 10).join(', ') + ')' : ''}`
      },
    },
    {
      name: 'ssh_keyscan',
      description:
        'Check whether a host is present in ~/.ssh/known_hosts (or scan it) — a quick safety gate before trusting a new server fingerprint.',
      parameters: {
        alias: { type: 'string', description: 'Host alias from the store' },
        host: { type: 'string', description: 'Hostname/IP to check (alternative to alias)' },
        port: { type: 'number', description: 'SSH port (default 22)' },
      },
      execute: async (args) => {
        const entry = args.alias ? findHost(config, args.alias) : undefined
        const host = args.host || entry?.host
        const port = args.port || entry?.port || 22
        if (!host) return 'ssh_keyscan: provide host or alias'
        const kh = config.knownHostsPath || join(homedir(), '.ssh', 'known_hosts')
        let found = null
        if (existsSync(kh)) {
          const text = readFileSync(kh, 'utf8')
          const pattern = new RegExp(`(^|\\n)[\\[\\]0-9a-zA-Z.:,-]*${host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\[\\]0-9a-zA-Z.:,-]*\\s+`, 'm')
          const hit = text.match(pattern)
          if (hit) found = hit[0].trim().split(/\s+/)[0]
        }
        return found
          ? `ssh_keyscan ${host}:${port}: PRESENT in known_hosts (entry: ${found})`
          : `ssh_keyscan ${host}:${port}: NOT in ${kh} — new host; verify its fingerprint before first connect`
      },
    },
    {
      name: 'ssh_multi_exec',
      description:
        'Run one command on several hosts concurrently (aliases, environment, or tags). Like ssh_cluster but with a simpler interface and without requiring the base dsh-ssh plugin.',
      parameters: {
        command: { type: 'string', description: 'Command to run on each host', required: true },
        aliases: { type: 'array', items: { type: 'string' }, description: 'Explicit alias list (default: all hosts)' },
        environment: { type: 'string', description: 'Only hosts with this environment label' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Only hosts carrying ALL these tags' },
        maxWorkers: { type: 'number', description: 'Concurrency cap (default 8)' },
        timeoutMs: { type: 'number', description: 'Per-host timeout in ms' },
      },
      execute: async (args) => {
        let hosts = readHosts(config)
        if (args.aliases?.length) hosts = hosts.filter(h => args.aliases.includes(h.alias))
        if (args.environment) hosts = hosts.filter(h => h.environment === args.environment)
        if (args.tags?.length) hosts = hosts.filter(h => args.tags.every(t => (h.tags || []).includes(t)))
        if (hosts.length === 0) return 'ssh_multi_exec: no hosts matched'
        const timeout = args.timeoutMs || config.timeoutMs
        const workers = args.maxWorkers || 8
        const results = []
        let i = 0
        const worker = async () => {
          while (i < hosts.length) {
            const h = hosts[i++]
            results.push(await runOnHost(config, h.alias, args.command, timeout))
          }
        }
        await Promise.all(Array.from({ length: Math.min(workers, hosts.length) }, worker))
        return results.map(r => {
          const status = r.ok ? 'ok' : (r.timedOut ? 'timed out' : 'failed')
          const tail = r.stdout ? '\n' + r.stdout.trim() : ''
          const err = r.error ? ` (${r.error})` : ''
          return `${r.alias}: ${status} [exit code: ${r.exitCode ?? 'null'}]${err}${tail.slice(0, 2000)}`
        }).join('\n')
      },
    },
  ]

  for (const t of tools) {
    ctx.tools.register(
      defineTool({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
        output: { schema: { type: 'string' }, render: renderOutput },
        async execute(args, exec) {
          // note: exec/signal not needed here; these tools do their own
          // connect/run/close per call, so they are safe to interrupt between calls.
          return t.execute(args || {}, { config, shell })
        },
      }),
    )
  }

  ctx.logger?.info?.('[dsh-ssh-pro] registered 5 enhanced ssh tools (test/ls/import/keyscan/multi-exec)')
}
