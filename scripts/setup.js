#!/usr/bin/env node
/**
 * Standalone setup script for Agent Flow.
 *
 * Performs the same hook configuration that the VS Code extension does on
 * activation, so developers can run the webview in dev mode without needing
 * to launch the extension in the debugger first.
 *
 * What it does:
 *   1. Installs the hook forwarding script at ~/.claude/agent-flow/hook.js
 *   2. Configures Claude Code hooks in ~/.claude/settings.json
 */
'use strict'

const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFileSync } = require('child_process')

const DISCOVERY_DIR = path.join(os.homedir(), '.claude', 'agent-flow')
const HOOK_SCRIPT_PATH = path.join(DISCOVERY_DIR, 'hook.js')
const SETTINGS_PATH = path.join(os.homedir(), '.claude', 'settings.json')

// Bumped from 2s to 30s to give PreToolUse a chance to wait for a web-side
// permission decision. Non-decision events still exit as soon as their POST
// completes, so this doesn't slow down anything other than blocked PreToolUse.
const HOOK_TIMEOUT_S = 30
const HOOK_SAFETY_MARGIN_MS = 500
const HOOK_FORWARD_TIMEOUT_MS = 1000
// Upper bound for how long a PreToolUse hook will wait for a decision body.
// Must be < HOOK_TIMEOUT_S * 1000 - HOOK_SAFETY_MARGIN_MS, AND must be a few
// seconds shorter than HookServer's PERMISSION_DECISION_TIMEOUT_MS so the
// relay always closes the response before we time out.
const HOOK_DECISION_TIMEOUT_MS = 28000
const HOOK_COMMAND_MARKER = 'agent-flow/hook.js'

// ─── Resolve node path ──────────────────────────────────────────────────────

function resolveNodePath() {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'command'
    const args = process.platform === 'win32' ? ['node'] : ['-v', 'node']
    const result = execFileSync(cmd, args, { encoding: 'utf8', timeout: 3000 }).trim()
    const firstLine = result.split(/\r?\n/)[0].trim()
    if (firstLine) return firstLine
  } catch {}
  return 'node'
}

// ─── Hook script content (mirrors extension/src/discovery.ts) ───────────────

function getHookScriptContent() {
  return `#!/usr/bin/env node
// Agent Flow hook forwarder v3 — installed by the Agent Flow setup script.
// Claude Code invokes this as a command hook. It reads a discovery directory to
// find live extension instances, checks their PIDs, and forwards the event via
// HTTP POST. Dead instances are cleaned up automatically.
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');

setTimeout(() => process.exit(0), ${HOOK_TIMEOUT_S * 1000 - HOOK_SAFETY_MARGIN_MS});

const DIR = path.join(os.homedir(), '.claude', 'agent-flow');
const IS_WIN = process.platform === 'win32';

function normPath(p) {
  let r = path.resolve(p);
  try { r = fs.realpathSync(r); } catch {}
  return r;
}

function isAlive(pid) {
  if (IS_WIN) return true;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', c => { input += c; });
process.stdin.on('end', () => {
  let cwd;
  try { cwd = JSON.parse(input).cwd; } catch { process.exit(0); }
  if (!cwd) process.exit(0);

  const resolvedCwd = normPath(cwd);

  let allFiles;
  try {
    allFiles = fs.readdirSync(DIR).filter(f => f.endsWith('.json') && f !== 'workspaces.json');
  } catch { process.exit(0); }
  if (!allFiles.length) process.exit(0);

  const specifics = [];
  const wildcards = [];
  for (const file of allFiles) {
    let d;
    try { d = JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8')); } catch { continue; }
    if (!d.workspace || !d.pid || !d.port) continue;

    if (!isAlive(d.pid)) {
      try { fs.unlinkSync(path.join(DIR, file)); } catch {}
      continue;
    }

    if (d.workspace === '*') {
      wildcards.push({ d });
      continue;
    }

    const ws = normPath(d.workspace);
    if (resolvedCwd === ws || resolvedCwd.startsWith(ws + path.sep)) {
      specifics.push({ d, wsLen: ws.length });
    }
  }

  const targets = [];
  if (specifics.length) {
    specifics.sort((a, b) => b.wsLen - a.wsLen);
    const bestLen = specifics[0].wsLen;
    targets.push(...specifics.filter(m => m.wsLen === bestLen));
  }
  targets.push(...wildcards);

  if (!targets.length) process.exit(0);

  // PreToolUse: ask the most-specific target (or the first wildcard if no
  // specifics) for a decision, capture its response body, write it to stdout.
  // Only one target is queried — multiple relays answering would race and
  // produce ambiguous decisions for Claude Code.
  let eventName = '';
  try { eventName = (JSON.parse(input) || {}).hook_event_name || ''; } catch {}

  if (eventName === 'PreToolUse') {
    const { d } = targets[0];
    let settled = false;
    const finish = () => { if (settled) return; settled = true; process.exit(0); };

    // Forward terminal identity so the relay can wake up the exact iTerm
    // session running this Claude (when the user asks us to "open terminal").
    // The hook process inherits env from Claude Code's shell, which is iTerm's
    // shell, so ITERM_SESSION_ID is available here for free.
    const extraHeaders = {};
    if (process.env.ITERM_SESSION_ID) extraHeaders['x-iterm-session-id'] = process.env.ITERM_SESSION_ID;
    if (process.env.TERM_PROGRAM) extraHeaders['x-term-program'] = process.env.TERM_PROGRAM;

    const req = http.request({
      hostname: '127.0.0.1', port: d.port, method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        'x-hook-wait-decision': '1',
      }, extraHeaders),
      timeout: ${HOOK_DECISION_TIMEOUT_MS},
    }, res => {
      let chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (body) try { process.stdout.write(body); } catch {}
        finish();
      });
    });
    req.on('error', finish);
    req.on('timeout', () => { req.destroy(); finish(); });
    req.write(input);
    req.end();
    return;
  }

  // Everything else: fire-and-forget fan-out (observe-only).
  let pending = targets.length;
  for (const { d } of targets) {
    let settled = false;
    const finish = () => { if (settled) return; settled = true; done(); };
    const req = http.request({
      hostname: '127.0.0.1', port: d.port, method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      timeout: ${HOOK_FORWARD_TIMEOUT_MS},
    }, res => { res.resume(); res.on('end', finish); });
    req.on('error', finish);
    req.on('timeout', () => { req.destroy(); });
    req.write(input);
    req.end();
  }

  function done() { if (--pending <= 0) process.exit(0); }
});
`
}

// ─── Install hook script ────────────────────────────────────────────────────

function ensureHookScript() {
  if (!fs.existsSync(DISCOVERY_DIR)) {
    fs.mkdirSync(DISCOVERY_DIR, { recursive: true })
  }

  const script = getHookScriptContent()
  try {
    if (fs.existsSync(HOOK_SCRIPT_PATH) && fs.readFileSync(HOOK_SCRIPT_PATH, 'utf8') === script) {
      console.log('Hook script already up to date:', HOOK_SCRIPT_PATH)
      return
    }
  } catch {}

  const tmpPath = HOOK_SCRIPT_PATH + `.${process.pid}.tmp`
  fs.writeFileSync(tmpPath, script, { mode: 0o755 })
  fs.renameSync(tmpPath, HOOK_SCRIPT_PATH)
  console.log('Installed hook script:', HOOK_SCRIPT_PATH)
}

// ─── Configure Claude Code hooks ────────────────────────────────────────────

function isAgentFlowHook(entry) {
  return entry.hooks?.some(h =>
    h.command?.includes(HOOK_COMMAND_MARKER) ||
    h.url?.startsWith('http://127.0.0.1:'),
  )
}

function configureHooks() {
  const nodePath = resolveNodePath()
  const hookCommand = `"${nodePath}" "${HOOK_SCRIPT_PATH}"`
  const hookEntry = { hooks: [{ type: 'command', command: hookCommand, timeout: HOOK_TIMEOUT_S }] }

  const events = [
    'SessionStart', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure',
    'SubagentStart', 'SubagentStop', 'Notification', 'Stop', 'SessionEnd',
  ]

  let settings = {}
  try {
    if (fs.existsSync(SETTINGS_PATH)) {
      settings = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8'))
    }
  } catch {
    console.log('Could not read existing settings, starting fresh')
  }

  const existingHooks = settings.hooks || {}
  for (const event of events) {
    const existing = existingHooks[event] || []
    const filtered = existing.filter(entry => !isAgentFlowHook(entry))
    existingHooks[event] = [...filtered, hookEntry]
  }
  settings.hooks = existingHooks

  const dir = path.dirname(SETTINGS_PATH)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2) + '\n')
  console.log('Configured Claude Code hooks in:', SETTINGS_PATH)
}

// ─── Detection ──────────────────────────────────────────────────────────────

function isAlreadySetup() {
  // Check hook script exists
  if (!fs.existsSync(HOOK_SCRIPT_PATH)) return false

  // Check hooks are configured in settings.json
  try {
    if (!fs.existsSync(SETTINGS_PATH)) return false
    const settings = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf-8'))
    const hooks = settings.hooks
    if (!hooks || typeof hooks !== 'object') return false
    return Object.values(hooks).some(entries => {
      if (!Array.isArray(entries)) return false
      return entries.some(entry => isAgentFlowHook(entry))
    })
  } catch {
    return false
  }
}

// ─── Main ───────────────────────────────────────────────────────────────────

/** Ensure hooks are configured, skip silently if already set up. */
function ensureSetup() {
  if (isAlreadySetup()) return
  console.log('Setting up agent hooks...')
  ensureHookScript()
  configureHooks()
  console.log('')
}

module.exports = { ensureSetup }

// Run directly: node scripts/setup.js [--force]
if (require.main === module) {
  const force = process.argv.includes('--force')

  if (!force && isAlreadySetup()) {
    console.log('Agent Flow is already set up. Run with --force to reconfigure.')
    process.exit(0)
  }

  console.log('Setting up Agent Flow...\n')
  ensureHookScript()
  configureHooks()
  console.log('\nDone! New sessions will stream events to Agent Flow.')
}
