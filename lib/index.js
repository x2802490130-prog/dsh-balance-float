/**
 * dsh-balance-float — host half.
 *
 * Registers HTTP routes on the DSH web server:
 *   GET  /api/dsh-balance  → DeepSeek account balance (60s cache; never leaks the API key)
 *   POST /api/dsh-exit     → REAL shutdown of the dsh process: finds the process listening on
 *                            :3080 and kills its whole tree (taskkill /T /F), same as the
 *                            manual restart bat — closing only the web page was the old bug.
 */
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

export const name = 'dsh-balance-float'
export const inject = ['webServer']

const BALANCE_URL = 'https://api.deepseek.com/user/balance'
const TTL_MS = 60_000
const WEB_PORT = 3080
let cache = null

function homeCandidates() {
  const list = []
  if (process.env.DSH_HOME) list.push(process.env.DSH_HOME)
  if (process.env.USERPROFILE) list.push(join(process.env.USERPROFILE, '.dsh'))
  if (process.env.HOME) list.push(join(process.env.HOME, '.dsh'))
  return list
}

function readApiKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY
  for (const home of homeCandidates()) {
    try {
      const text = readFileSync(join(home, '.credentials.yaml'), 'utf8')
      const m = text.match(/^DEEPSEEK_API_KEY:\s*(.+)$/m)
      if (m) return m[1].trim()
    } catch {
      /* try next candidate */
    }
  }
  return ''
}

// 找到监听指定端口的进程 PID（Windows）
function pidOnPort(port) {
  try {
    const out = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', timeout: 8000 })
    const re = new RegExp('TCP\\s+.*?:' + port + '\\s+.*?LISTENING\\s+(\\d+)$', 'i')
    for (const line of String(out.stdout || '').split('\n')) {
      const m = line.trim().match(re)
      if (m) return m[1]
    }
  } catch (e) {}
  return null
}

// 真关闭：杀端口进程树（等同手动 bat 的 taskkill /T /F），比 SIGINT 可靠
function hardKill(port) {
  if (process.env.DSH_BALANCE_SKIP_KILL === '1') return // 测试逃逸阀：防止测试/脚本误杀本机 dsh
  const pid = pidOnPort(port)
  if (pid) {
    try { spawnSync('taskkill', ['/PID', pid, '/T', '/F'], { timeout: 8000 }) } catch (e) {}
  } else {
    process.exit(0)
  }
}

function registerExitRoute(hostCtx) {
  hostCtx.effect(() => hostCtx.webServer.register({
    kind: 'exact',
    path: '/api/dsh-exit',
    handler: (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: true }))
      // 让响应先发出，再真正杀掉 3080 的进程树
      setTimeout(() => hardKill(WEB_PORT), 300)
      setTimeout(() => process.exit(0), 5000) // 兜底
    },
  }), 'dsh-balance-float: exit route')
}

function registerBalanceRoute(hostCtx) {
  hostCtx.effect(() => hostCtx.webServer.register({
    kind: 'exact',
    path: '/api/dsh-balance',
    handler: async (_req, res) => {
      const reply = (payload) => {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify(payload))
      }
      try {
        const now = Date.now()
        if (!cache || now - cache.at > TTL_MS) {
          const key = readApiKey()
          if (!key) throw new Error('DEEPSEEK_API_KEY not found in env or credentials')
          const r = await fetch(BALANCE_URL, { headers: { Authorization: 'Bearer ' + key } })
          if (!r.ok) throw new Error('balance http ' + r.status)
          const j = await r.json()
          cache = { at: now, data: j }
        }
        reply({ ok: true, at: cache.at, ...cache.data })
      } catch (e) {
        reply({ ok: false, error: String((e && e.message) || e), at: Date.now() })
      }
    },
  }), 'dsh-balance-float: balance route')
}

export function apply(ctx) {
  ctx.inject(['webServer'], (hostCtx) => {
    registerExitRoute(hostCtx)
    registerBalanceRoute(hostCtx)
  })
}
