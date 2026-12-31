import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, timingSafeEqual, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const name = 'ui-agent-room';
export const inject = ['llm', 'agents', 'sessionController'];

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'unknown']);
const cryptoHash = (text) => createHash('sha256').update(text).digest('hex');

export const BRIDGE_HOST = '127.0.0.1';
export const BRIDGE_PORT = 18867;
export const BROKER_KEY_PATH = process.env.KEITH_BROKER_KEY || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'secrets', 'broker.key');
const MAX_BODY_BYTES = 1024 * 1024;

class TaskFailure extends Error {
  constructor(status, message, code = 'DSH_DESKTOP_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function service(ctx, key) {
  try {
    return ctx[key] ?? ctx.get?.(key);
  } catch {
    return undefined;
  }
}

/**
 * Canonical form for comparing a session cwd with a workspace's main directory.
 * Windows paths ignore case, separator style and trailing separators (drive roots stay rooted).
 */
export function normalizeWorkspaceCwd(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || /^[\\/]{2}/.test(trimmed)) {
    let normalized = path.win32.normalize(trimmed.replace(/\//g, '\\')).replace(/\\+$/, '');
    if (/^[a-zA-Z]:$/.test(normalized)) normalized += '\\';
    return normalized.toLowerCase();
  }
  return path.posix.normalize(trimmed).replace(/\/+$/, '') || '/';
}

function findWorkspaceByCwd(registry, cwd) {
  const target = normalizeWorkspaceCwd(cwd);
  const environments = registry?.environments;
  if (!target || typeof registry?.list !== 'function' || typeof environments?.mainDirectory !== 'function') return undefined;
  let workspaces;
  try { workspaces = registry.list(); } catch { return undefined; }
  if (!Array.isArray(workspaces)) return undefined;
  for (const workspace of workspaces) {
    if (!workspace || typeof workspace.attachSession !== 'function') continue;
    try {
      if (normalizeWorkspaceCwd(environments.mainDirectory(workspace.defaultEnvironmentId)) === target) return workspace;
    } catch { /* An unusable environment cannot match this cwd. */ }
  }
  return undefined;
}

/**
 * Best-effort official Workspace membership. Only an unowned session may be attached;
 * an existing owner (the target workspace or any other) is left untouched. Never throws.
 */
export async function attachSessionToWorkspace(ctx, sessionId, cwd, injectedRegistry) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return false;
  let registry = injectedRegistry;
  if (!registry) {
    try { registry = service(ctx, 'workspaceRegistry'); } catch { return false; }
  }
  if (!registry || typeof registry.list !== 'function' || typeof registry.resolveBySession !== 'function') return false;
  try {
    if (registry.resolveBySession(sessionId)) return false;
  } catch { return false; }
  const workspace = findWorkspaceByCwd(registry, cwd);
  if (!workspace) return false;
  try {
    await workspace.attachSession(sessionId);
    return true;
  } catch (err) {
    const detail = String(err?.message || '').replace(/\s+/g, ' ').slice(0, 160);
    console.warn('[dsh-agent-room] workspace attach failed: ' + (err?.name || 'Error') + (detail ? ': ' + detail : ''));
    return false;
  }
}

/** Localhost-only bridge into the running desktop Cordis runtime. */
export function createDesktopBridge(ctx, { host = BRIDGE_HOST, port = BRIDGE_PORT, keyPath = process.env.KEITH_BROKER_KEY_DSH ?? BROKER_KEY_PATH, journalDir, pollMs = 15, terminalRetentionMs } = {}) {
  const active = new Map();
  const records = new Map();
  const driving = new Map();
  const agentCache = new Map();
  const waiters = new Map();
  const journalPath = path.join(journalDir || path.join(path.dirname(keyPath), 'bridge-tasks'), 'tasks.json');
  const retryTimers = new Map();
  let closing = false;
  let recovered = false;
  // workspaceRegistry is optional and isolated from this plugin's main ctx by Cordis fibers.
  let injectedWorkspaceRegistry;
  if (typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['workspaceRegistry'], (sub) => {
        const registry = sub.workspaceRegistry ?? sub.get?.('workspaceRegistry');
        if (!registry) return;
        injectedWorkspaceRegistry = registry;
        sub.effect?.(() => () => {
          if (injectedWorkspaceRegistry === registry) injectedWorkspaceRegistry = undefined;
        });
      });
    } catch { /* Workspace membership stays best-effort when the optional service cannot be injected. */ }
  }

  fs.mkdirSync(path.dirname(journalPath), { recursive: true });
  try {
    const saved = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    if (!saved || saved.version !== 1 || !saved.tasks || typeof saved.tasks !== 'object') throw new Error('unsupported journal');
    for (const [id, record] of Object.entries(saved.tasks)) {
      if (!record || record.taskId !== id || typeof record.fingerprint !== 'string') continue;
      records.set(id, record);
      if (!TERMINAL.has(record.state)) active.set(id, record);
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw new TaskFailure(500, 'DSH desktop task journal is unreadable', 'JOURNAL_UNREADABLE');
  }

  function persist() {
    const tmp = journalPath + '.' + process.pid + '.' + randomUUID() + '.tmp';
    const payload = JSON.stringify({ version: 1, tasks: Object.fromEntries(records) });
    fs.writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, journalPath);
  }

  function update(record, patch) {
    Object.assign(record, patch, { updatedAt: Date.now() });
    records.set(record.taskId, record);
    if (!TERMINAL.has(record.state)) active.set(record.taskId, record); else active.delete(record.taskId);
    persist();
    if (TERMINAL.has(record.state)) {
      const listeners = waiters.get(record.taskId);
      waiters.delete(record.taskId);
      for (const resolve of listeners || []) resolve(record);
    }
    return record;
  }

  function publicStatus(record) {
    const payload = { ok: true, taskId: record.taskId, sessionId: record.sessionId, state: record.state, acceptedAt: record.acceptedAt };
    if (record.startedAt != null) payload.startedAt = record.startedAt;
    if (record.finishedAt != null) payload.finishedAt = record.finishedAt;
    if (record.cancelRequested) payload.cancelRequested = true;
    if (record.state === 'running' || record.state === 'accepted') { payload.model = record.model; }
    if (record.state === 'completed') {
      payload.model = record.model;
      payload.resultText = record.resultText;
      payload.evidence = record.evidence;
    }
    if (record.error) payload.error = record.error;
    if (record.errorCode) payload.code = record.errorCode;
    if (record.reasoningEffort) payload.reasoningEffort = record.reasoningEffort;
    return payload;
  }

  const readKey = () => {
    try { return fs.readFileSync(keyPath, 'utf8').trim(); } catch { return ''; }
  };
  const authorized = (req) => {
    const expected = readKey();
    if (!expected) return false;
    const supplied = req.headers.authorization;
    if (typeof supplied !== 'string' || !supplied.startsWith('Bearer ')) return false;
    const a = Buffer.from(supplied, 'utf8');
    const b = Buffer.from('Bearer ' + expected, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const redact = (value) => {
    let text = typeof value === 'string' ? value : String(value?.message || 'DSH desktop task failed');
    const key = readKey();
    if (key) text = text.split(key).join('[redacted]');
    return text.slice(0, 2000);
  };
  const sendJson = (res, status, payload) => {
    try {
      if (res.writableEnded || res.destroyed) return;
      const body = JSON.stringify(payload);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
    } catch { /* The caller may have aborted its socket. Never log request credentials or bodies. */ }
  };
  const readJson = (req) => new Promise((resolve, reject) => {
    let raw = '';
    let tooLarge = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (tooLarge) return;
      raw += chunk;
      if (raw.length > MAX_BODY_BYTES) { tooLarge = true; raw = ''; }
    });
    req.on('end', () => {
      if (tooLarge) return reject(new TaskFailure(413, 'request body too large', 'BAD_REQUEST'));
      try {
        const parsed = raw ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        resolve(parsed);
      } catch { reject(new TaskFailure(400, 'invalid JSON body', 'BAD_REQUEST')); }
    });
    req.on('error', () => reject(new TaskFailure(400, 'request body could not be read', 'BAD_REQUEST')));
  });

  const listDesktopModels = async () => {
    const llm = service(ctx, 'llm');
    if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
      throw new Error('Cordis llm service is unavailable');
    }
    const providers = await llm.listProviders();
    const perProvider = await Promise.all((Array.isArray(providers) ? providers : []).map(async (providerInfo) => {
      const provider = typeof providerInfo === 'string' ? providerInfo : providerInfo?.id;
      if (typeof provider !== 'string' || !provider) return [];
      try {
        const models = await llm.listModels(provider);
        const list = Array.isArray(models) ? models : [];
        return (await Promise.all(list.map(async (entry) => {
          const model = typeof entry === 'string' ? entry : entry?.id;
          if (typeof model !== 'string' || !model) return null;
          const label = (typeof entry === 'object' && (entry?.name || entry?.label)) || model;
          let rObj = typeof entry === 'object' && entry?.reasoning && typeof entry.reasoning === 'object' ? entry.reasoning : null;
          if (!rObj && typeof llm.resolveModelInfo === 'function') {
            try {
              const info = await llm.resolveModelInfo(provider, model);
              rObj = info?.reasoning && typeof info.reasoning === 'object' ? info.reasoning : null;
            } catch {}
          }
          let rawEfforts = rObj?.efforts || rObj?.supportedEfforts || (typeof entry === 'object' ? (entry?.reasoningEfforts || entry?.supportedEfforts) : null);
          if (rawEfforts && !Array.isArray(rawEfforts) && typeof rawEfforts === 'object') rawEfforts = Object.keys(rawEfforts);
          const efforts = Array.isArray(rawEfforts) && rawEfforts.length
            ? rawEfforts.map((ef) => {
              const eid = typeof ef === 'string' ? ef : (ef?.id || ef?.effort);
              const elabel = typeof ef === 'string' ? ef : (ef?.name || ef?.label || eid);
              return eid ? { id: String(eid), label: String(elabel) } : null;
            }).filter(Boolean) : [];
          const defaultEffort = typeof rObj?.defaultEffort === 'string' ? rObj.defaultEffort : '';
          return { id: provider + '/' + model, provider, model, label: String(label), efforts, ...(defaultEffort ? { defaultEffort } : {}) };
        }))).filter(Boolean);
      } catch { return []; }
    }));
    const seen = new Set();
    return perProvider.flat().filter((entry) => {
      if (seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    });
  };

  const sleep = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });
  const getAgent = async (sessionId) => {
    const controllers = service(ctx, 'sessionController');
    if (!controllers || typeof controllers.resolveAgent !== 'function') throw new TaskFailure(500, 'DSH desktop session controller is unavailable');
    const resolved = await controllers.resolveAgent(sessionId);
    if (resolved?.error) {
      const message = String(resolved.error?.message || resolved.error);
      if (/not found/i.test(message) || resolved.error?.code === 'session/not-found') throw new TaskFailure(404, 'DSH desktop session was not found', 'SESSION_NOT_FOUND');
      throw resolved.error;
    }
    const agent = resolved?.agent ?? resolved;
    if (!agent) throw new TaskFailure(404, 'DSH desktop session was not found', 'SESSION_NOT_FOUND');
    return agent;
  };
  const getSession = (agent, sessionId) => agent.session ?? service(ctx, 'sessions')?.get?.(sessionId);
  const snapshot = (agent, record) => {
    const session = getSession(agent, record.sessionId);
    if (!session || typeof session.snapshotEvents !== 'function') throw new TaskFailure(500, 'DSH desktop session log is unavailable', 'SESSION_LOG_UNAVAILABLE');
    return { session, events: session.snapshotEvents(record.startSeq ?? 0, session.seq) };
  };
  const finalize = (record, state, detail = {}) => {
    if (TERMINAL.has(record.state)) return record;
    delete record.lastObservationError;
    return update(record, {
      state, phase: 'terminal', finishedAt: Date.now(), ...detail,
    });
  };
  const fail = (record, code, err, state = 'failed') => {
    if (TERMINAL.has(record.state)) return record;
    return finalize(record, state, { errorCode: code, error: redact(err) });
  };
  const replyFor = (record, events) => {
    if (!record.turnId) return null;
    const replies = events.filter((event) => event?.type === 'assistant/message' && event?.data?.turn === record.turnId);
    return replies.at(-1) || null;
  };
  const acceptReply = (record, finalEvent) => {
    if (finalEvent.data?.interrupted) {
      return fail(record, record.cancelRequested ? 'CANCELLED' : 'INTERRUPTED', record.cancelRequested ? 'DSH desktop task was cancelled' : 'DSH desktop turn was interrupted', record.cancelRequested ? 'cancelled' : 'failed');
    }
    const content = finalEvent.data?.message?.content;
    const resultText = (Array.isArray(content) ? content : [])
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text).join('\n');
    if (!resultText) return fail(record, 'EMPTY_RESULT', 'DSH desktop returned no assistant text');
    return finalize(record, 'completed', {
      resultText,
      error: null, errorCode: null,
      evidence: {
        pid: process.pid, exit_code: 0,
        raw_event_id: 'dsh-desktop:' + record.sessionId + ':' + finalEvent.seq,
        timestamp: typeof finalEvent.time === 'number' ? finalEvent.time : Date.now(),
      },
    });
  };
  const observe = (record, events, now = Date.now()) => {
    const start = events.find((event) => event?.type === 'turn/start' && (record.startSeq == null || event.seq >= record.startSeq));
    if (start && record.turnId == null) {
      record.turnId = start.data?.turn ?? null;
      record.startedAt = record.startedAt ?? (typeof start.time === 'number' ? start.time : now);
      record.state = 'running';
      record.updatedAt = now;
      records.set(record.taskId, record);
      persist();
    }
    return replyFor(record, events);
  };
  const isTerminalForRecord = (record, events) => {
    const reply = replyFor(record, events);
    return reply || null;
  };

  // When preserveSessionModel is set, the task must keep the live session's current selection
  // instead of forcing a stale binding model. Prefer the agent's live control surface, then the
  // most recent model/selection event in the session log.
  const readLiveSessionModel = (agent, session) => {
    const normalize = (value) => (typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null);
    const pick = (src) => {
      if (src && typeof src.provider === 'string' && typeof src.model === 'string' && src.provider && src.model) {
        return { provider: src.provider, model: src.model, reasoningEffort: normalize(src.reasoningEffort) };
      }
      return null;
    };
    const direct = pick(agent?.model?.current) || pick(agent?.model?.selection);
    if (direct) return direct;
    if (session && typeof session.snapshotEvents === 'function') {
      const events = session.snapshotEvents(0, typeof session.seq === 'number' ? session.seq : 0);
      for (let i = events.length - 1; i >= 0; i--) {
        const event = events[i];
        if (event?.type === 'model/selection' && event?.data?.provider && event?.data?.model) {
          return { provider: event.data.provider, model: event.data.model, reasoningEffort: normalize(event.data.reasoningEffort) };
        }
      }
    }
    return null;
  };

  function driveTask(record) {
    if (!record || TERMINAL.has(record.state)) return record;
    if (driving.has(record.taskId)) return driving.get(record.taskId);
    // Defer the body until this job is installed. A first step that settles synchronously must not clean the map before it is owned.
    const job = Promise.resolve().then(async () => {
      let agent = null;
      let runtimeError = null;
      try {
        agent = agentCache.get(record.taskId) ?? service(ctx, 'agents')?.get?.(record.sessionId) ?? await getAgent(record.sessionId);
        agentCache.set(record.taskId, agent);
        if (record.phase === 'queued') {
          if (record.cancelRequested) return finalize(record, 'cancelled', { errorCode: 'CANCELLED', error: 'DSH desktop task was cancelled before dispatch' });
          if (agent.status !== 'idle') return fail(record, 'SESSION_BUSY', 'DSH desktop session is busy');
          if (record.preserveSessionModel && !record.createdNewSession) {
            // Reuse the live desktop session without touching its selection: never call model.select(),
            // and mirror the session's current model (including reasoning effort) back to the journal.
            const session = getSession(agent, record.sessionId);
            if (!session || typeof session.snapshotEvents !== 'function') return fail(record, 'SESSION_LOG_UNAVAILABLE', 'DSH desktop session log is unavailable');
            const live = readLiveSessionModel(agent, session);
            if (live) {
              update(record, { provider: live.provider, modelName: live.model, model: live.provider + '/' + live.model, reasoningEffort: live.reasoningEffort });
            }
          } else {
            if (!agent.model || typeof agent.model.select !== 'function') return fail(record, 'MODEL_UNAVAILABLE', 'DSH desktop agent model control is unavailable');
            try {
              await agent.model.select({ provider: record.provider, model: record.modelName, ...(record.reasoningEffort ? { reasoningEffort: record.reasoningEffort } : {}) });
            } catch (err) {
              if (record.reasoningEffort && /does not support reasoning effort/i.test(String(err?.message || err))) await agent.model.select({ provider: record.provider, model: record.modelName });
              else throw err;
            }
          }
          if (record.cancelRequested) return finalize(record, 'cancelled', { errorCode: 'CANCELLED', error: 'DSH desktop task was cancelled before dispatch' });
          if (agent.status !== 'idle') return fail(record, 'SESSION_BUSY', 'DSH desktop session is busy');
          const session = getSession(agent, record.sessionId);
          if (!session || typeof session.snapshotEvents !== 'function') return fail(record, 'SESSION_LOG_UNAVAILABLE', 'DSH desktop session log is unavailable');
          delete record.lastObservationError;
          update(record, { phase: 'prepared', startSeq: session.seq });
        }
        if (record.phase === 'prepared') {
          if (record.cancelRequested) return finalize(record, 'cancelled', { errorCode: 'CANCELLED', error: 'DSH desktop task was cancelled before dispatch' });
          if (agent.status !== 'idle') return fail(record, 'SESSION_BUSY', 'DSH desktop session is busy');
          update(record, { phase: 'dispatching', dispatchedAt: Date.now() });
          const message = { role: 'user', id: record.messageId, content: [{ type: 'text', text: record.prompt }], source: { kind: 'user' } };
          try {
            agent.followup(message);
          } catch (err) {
            return fail(record, 'DISPATCH_ERROR', err);
          }
          update(record, { phase: 'awaiting' });
        }
        // From here on the native task may have started. Never resend blindly, and never cancel on a timer.
        if (!['dispatching', 'awaiting'].includes(record.phase)) return record;
        let session;
        let initialEvents;
        let reply;
        ({ session, events: initialEvents } = snapshot(agent, record));
        reply = observe(record, initialEvents);
        if (agent.status === 'idle') {
          if (reply) return acceptReply(record, reply);
          if (record.cancelRequested) return finalize(record, 'cancelled', { errorCode: 'CANCELLED', error: 'DSH desktop task was cancelled before native start' });
          if (record.phase === 'dispatching' && record.turnId == null && !record.redispatchAttempted && !JSON.stringify(initialEvents).includes(record.messageId)) {
            // Recovery only: the journal proves a dispatch was attempted, but the native log has no turn or echo for this task.
            // Move the baseline past the old attempt and resend the same message once, then keep observing it in this drive.
            update(record, { startSeq: session.seq, dispatchedAt: Date.now(), redispatchAttempted: true });
            const message = { role: 'user', id: record.messageId, content: [{ type: 'text', text: record.prompt }], source: { kind: 'user' } };
            try {
              agent.followup(message);
            } catch (err) {
              return fail(record, 'DISPATCH_ERROR', err);
            }
            update(record, { phase: 'awaiting' });
            ({ session, events: initialEvents } = snapshot(agent, record));
            reply = observe(record, initialEvents);
            if (agent.status === 'idle') {
              if (reply) return acceptReply(record, reply);
              return fail(record, 'NO_TERMINAL_EVIDENCE', 'DSH desktop is idle without terminal evidence for this task', 'unknown');
            }
          } else {
            return fail(record, 'NO_TERMINAL_EVIDENCE', 'DSH desktop is idle without terminal evidence for this task', 'unknown');
          }
        }
        const offError = typeof ctx.on === 'function' ? ctx.on('agent/error', (payload) => {
          if (payload?.agent === agent || payload?.agent?.id === record.sessionId) runtimeError = payload?.error || new Error('DSH agent reported an error');
        }) : undefined;
        try {
          let idleSettled = false;
          let idleError = null;
          let idlePromise;
          if (typeof agent.whenIdle === 'function') {
            idlePromise = Promise.resolve().then(() => agent.whenIdle()).then(() => { idleSettled = true; }, (err) => { idleSettled = true; idleError = err; }).finally(() => {});
          } else { idleSettled = true; idleError = new Error('native idle observation unavailable'); }
          let lastCancelPush = 0;
          while (!idleSettled) {
            let observationFailed = false;
            try {
              if (record.cancelRequested && Date.now() - lastCancelPush >= pollMs) {
                lastCancelPush = Date.now();
                if (typeof agent.cancel === 'function' && agent.status === 'running') await agent.cancel({ kind: 'user' }).catch(() => {});
              }
              const { events } = snapshot(agent, record);
              reply = observe(record, events);
              if (reply) { /* wait for native idle; a mid-turn assistant message is not final by itself */ }
            } catch (err) {
              // Transient observation errors are retried with backoff; they never imply failure or cancellation.
              observationFailed = true;
              noteObservationError(record, err);
            }
            await Promise.race([idlePromise, sleep(observationFailed ? retryDelayMs() : pollMs)]);
          }
          if (idleError) throw idleError;
        } finally {
          if (typeof offError === 'function') offError();
          else offError?.dispose?.();
        }
        const { events } = snapshot(agent, record);
        reply = observe(record, events);
        if (runtimeError) return fail(record, 'AGENT_ERROR', runtimeError);
        if (reply) return acceptReply(record, reply);
        if (record.cancelRequested) return finalize(record, 'cancelled', { errorCode: 'CANCELLED', error: 'DSH desktop task was cancelled' });
        return fail(record, 'NO_RESULT', 'DSH desktop produced no final assistant message', 'unknown');
      } catch (err) {
        if (err instanceof TaskFailure && err.code === 'SESSION_NOT_FOUND' && ['queued', 'prepared'].includes(record.phase)) return fail(record, err.code, err);
        if (err instanceof TaskFailure && ['SESSION_LOG_UNAVAILABLE', 'MODEL_UNAVAILABLE'].includes(err.code) && ['queued', 'prepared'].includes(record.phase)) return fail(record, err.code, err);
        // Communication or host failures after dispatch are retryable observations, not terminal failure.
        noteObservationError(record, err);
        return record;
      } finally {
        // Only the job currently installed for this task may release it; a stale job can never remove a newer retry.
        if (driving.get(record.taskId) === job) {
          driving.delete(record.taskId);
          if (TERMINAL.has(record.state)) agentCache.delete(record.taskId);
        }
      }
    });
    driving.set(record.taskId, job);
    return job;
  }

  const retryDelayMs = () => Math.max(Number.isFinite(pollMs) ? pollMs : 0, 250);

  function noteObservationError(record, err) {
    if (TERMINAL.has(record.state)) return;
    const observationError = redact(err);
    if (record.lastObservationError === observationError) return;
    record.lastObservationError = observationError;
    record.updatedAt = Date.now();
    persist();
  }

  function scheduleRetry(record) {
    if (closing || TERMINAL.has(record.state) || retryTimers.has(record.taskId)) return;
    const timer = setTimeout(() => {
      retryTimers.delete(record.taskId);
      if (closing || TERMINAL.has(record.state)) return;
      scheduleDrive(record);
    }, retryDelayMs());
    retryTimers.set(record.taskId, timer);
  }

  function scheduleDrive(record) {
    if (!record || TERMINAL.has(record.state) || closing || retryTimers.has(record.taskId)) return;
    setImmediate(() => {
      if (closing || TERMINAL.has(record.state) || retryTimers.has(record.taskId)) return;
      driveTask(record).then((result) => {
        if (!result || TERMINAL.has(result.state) || closing) return;
        if (result.lastObservationError) { scheduleRetry(result); return; }
        if (['queued', 'prepared'].includes(result.phase)) scheduleDrive(result);
      }).catch(() => {});
    });
  }

  function recover() {
    if (recovered) return;
    recovered = true;
    for (const record of active.values()) scheduleDrive(record);
  }

  const normalizeModel = (value) => {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    const slash = trimmed.indexOf('/');
    if (slash <= 0 || slash === trimmed.length - 1) return trimmed;
    const providerPart = trimmed.slice(0, slash).trim();
    const modelPart = trimmed.slice(slash + 1).trim();
    return providerPart && modelPart ? providerPart + '/' + modelPart : trimmed;
  };
  const normalizeReasoningEffort = (value) => (typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null);
  const normalizeCwd = (value) => (typeof value === 'string' && value.trim() ? value.trim() : process.cwd());
  const normalizeSessionId = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  // Replays compare persisted core fields, never only the hash: older journals hashed sessionId and timeoutMs into it too.
  const coreOfRecord = (record) => ({
    model: normalizeModel(typeof record.model === 'string' && record.model.trim() ? record.model : (record.provider ?? '') + '/' + (record.modelName ?? '')),
    reasoningEffort: normalizeReasoningEffort(record.reasoningEffort),
    prompt: record.prompt,
    cwd: normalizeCwd(record.cwd),
    ...(record.preserveSessionModel === true ? { preserveSessionModel: true } : {}),
  });
  const sameCore = (record, core) => {
    const saved = coreOfRecord(record);
    return saved.model === core.model && saved.reasoningEffort === core.reasoningEffort && saved.prompt === core.prompt && saved.cwd === core.cwd && saved.preserveSessionModel === core.preserveSessionModel;
  };
  const fingerprintFor = (body, provider, modelName) => {
    const core = {
      model: provider + '/' + modelName,
      reasoningEffort: normalizeReasoningEffort(body.reasoningEffort),
      prompt: body.prompt,
      cwd: normalizeCwd(body.cwd),
      ...(body.preserveSessionModel === true ? { preserveSessionModel: true } : {}),
    };
    const timeoutMs = Math.min(Math.floor(body.timeoutMs ?? 300000), 2147483647);
    return { core, timeoutMs, hash: cryptoHash(JSON.stringify(core)) };
  };

  async function submitTask(body) {
    if (closing) throw new TaskFailure(503, 'DSH desktop bridge is stopping', 'BRIDGE_STOPPING');
    const { taskId, sessionId, model } = body;
    if (typeof taskId !== 'string' || !taskId.trim()) throw new TaskFailure(400, 'taskId is required', 'BAD_REQUEST');
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw new TaskFailure(400, 'prompt is required', 'BAD_REQUEST');
    if (typeof model !== 'string' || !model.trim()) throw new TaskFailure(400, 'model is required', 'BAD_REQUEST');
    if (body.reasoningEffort !== undefined && body.reasoningEffort !== null && typeof body.reasoningEffort !== 'string') throw new TaskFailure(400, 'reasoningEffort must be a string', 'BAD_REQUEST');
    if (sessionId !== undefined && sessionId !== null && typeof sessionId !== 'string') throw new TaskFailure(400, 'sessionId must be a string', 'BAD_REQUEST');
    if (body.cwd !== undefined && body.cwd !== null && typeof body.cwd !== 'string') throw new TaskFailure(400, 'cwd must be a string', 'BAD_REQUEST');
    if (body.timeoutMs !== undefined && (typeof body.timeoutMs !== 'number' || !Number.isFinite(body.timeoutMs) || body.timeoutMs <= 0)) throw new TaskFailure(400, 'timeoutMs must be a positive number', 'BAD_REQUEST');
    if (body.preserveSessionModel !== undefined && typeof body.preserveSessionModel !== 'boolean') throw new TaskFailure(400, 'preserveSessionModel must be a boolean', 'BAD_REQUEST');
    const requestedModel = model.trim();
    const slash = requestedModel.indexOf('/');
    if (slash <= 0 || slash === requestedModel.length - 1) throw new TaskFailure(400, 'model must be provider/model', 'BAD_REQUEST');
    const provider = requestedModel.slice(0, slash).trim();
    const modelName = requestedModel.slice(slash + 1).trim();
    if (!provider || !modelName) throw new TaskFailure(400, 'model must be provider/model', 'BAD_REQUEST');
    const requestedSessionId = normalizeSessionId(sessionId);
    const { core, timeoutMs, hash } = fingerprintFor(body, provider, modelName);
    const existing = records.get(taskId);
    if (existing) {
      if (!sameCore(existing, core) || (requestedSessionId && requestedSessionId !== existing.sessionId)) {
        throw new TaskFailure(409, 'taskId was already accepted with a different request', 'TASK_CONFLICT');
      }
      return existing;
    }
    const controllers = service(ctx, 'sessionController');
    const agents = service(ctx, 'agents');
    if (!controllers || typeof controllers.create !== 'function' || typeof controllers.resolveAgent !== 'function') throw new TaskFailure(500, 'DSH desktop session controller is unavailable');
    for (const other of active.values()) {
      if (requestedSessionId && other.sessionId === requestedSessionId) throw new TaskFailure(409, 'session already has an active desktop task', 'SESSION_BUSY');
    }
    let resolvedSessionId = requestedSessionId;
    let initialAgent = null;
    if (resolvedSessionId) initialAgent = await getAgent(resolvedSessionId);
    else {
      const created = await controllers.create({ cwd: core.cwd });
      resolvedSessionId = created?.sessionId;
      if (!resolvedSessionId) throw new TaskFailure(500, 'DSH desktop did not return a session id');
      initialAgent = agents?.get?.(resolvedSessionId) ?? await getAgent(resolvedSessionId);
    }
    // A matching cwd does not by itself put a session in a desktop workspace; membership is the host's attachSession list.
    // New sessions are attached after creation; reused sessions only when still unowned. Failures never block /submit.
    await attachSessionToWorkspace(ctx, resolvedSessionId, core.cwd, injectedWorkspaceRegistry);
    const now = Date.now();
    const record = {
      version: 1, taskId, fingerprint: hash, sessionId: resolvedSessionId, state: 'accepted', phase: 'queued',
      acceptedAt: now, startedAt: null, finishedAt: null, updatedAt: now,
      provider, modelName, model: provider + '/' + modelName, reasoningEffort: core.reasoningEffort,
      prompt: core.prompt, cwd: core.cwd, timeoutMs,
      messageId: randomUUID(), startSeq: null, turnId: null, cancelRequested: false, cancelRequestedAt: null,
      preserveSessionModel: body.preserveSessionModel === true, createdNewSession: !requestedSessionId,
      resultText: null, evidence: null, error: null, errorCode: null,
    };
    records.set(taskId, record);
    active.set(taskId, record);
    agentCache.set(taskId, initialAgent);
    persist();
    scheduleDrive(record);
    return record;
  }

  async function cancelTask(body) {
    if (typeof body.taskId !== 'string' || !body.taskId.trim()) throw new TaskFailure(400, 'taskId is required', 'BAD_REQUEST');
    const record = records.get(body.taskId);
    if (!record) throw new TaskFailure(404, 'DSH desktop task was not found', 'TASK_NOT_FOUND');
    if (TERMINAL.has(record.state)) return { ok: true, taskId: record.taskId, state: record.state, cancelled: false };
    if (!record.cancelRequested) update(record, { cancelRequested: true, cancelRequestedAt: Date.now() });
    // Intent is durable before any native cancellation is attempted. The driver keeps urging until native evidence settles.
    scheduleDrive(record);
    const live = driving.get(record.taskId);
    if (live) {
      // If a queued/prepared task has no active drive loop, scheduleDrive handles it. For a running task, the loop observes the durable intent.
      if (record.phase === 'queued' || record.phase === 'prepared') await Promise.race([live, sleep(25)]);
    }
    return { ok: true, taskId: record.taskId, state: 'cancel_requested', cancelled: true };
  }

  function statusTask(taskId) {
    const record = records.get(taskId);
    if (!record) throw new TaskFailure(404, 'DSH desktop task was not found', 'TASK_NOT_FOUND');
    return publicStatus(record);
  }

  function waitTerminal(taskId) {
    const record = records.get(taskId);
    if (!record) return Promise.reject(new TaskFailure(404, 'DSH desktop task was not found', 'TASK_NOT_FOUND'));
    if (TERMINAL.has(record.state)) return Promise.resolve(record);
    return new Promise((resolve) => { const list = waiters.get(taskId) || []; list.push(resolve); waiters.set(taskId, list); });
  }

  async function runTask(body) {
    const record = await submitTask(body);
    if (!recovered) recover();
    const settled = await waitTerminal(record.taskId);
    if (settled.state === 'completed') return { ok: true, sessionId: settled.sessionId, model: settled.model, resultText: settled.resultText, evidence: settled.evidence };
    if (settled.state === 'cancelled') throw new TaskFailure(499, settled.error || ('DSH task ' + settled.taskId + ' cancelled'), 'CANCELLED');
    if (settled.state === 'failed') throw new TaskFailure(502, settled.error || 'DSH desktop task failed', settled.errorCode || 'AGENT_ERROR');
    throw new TaskFailure(504, settled.error || 'DSH desktop outcome unknown', settled.errorCode || 'DSH_DESKTOP_UNKNOWN');
  }

  const server = http.createServer(async (req, res) => {
    if (!authorized(req)) {
      res.setHeader?.('WWW-Authenticate', 'Bearer');
      return sendJson(res, 401, { ok: false, error: 'unauthorized' });
    }
    try {
      const pathname = new URL(req.url || '/', 'http://' + host + ':' + port).pathname;
      if (req.method === 'GET' && pathname === '/health') return sendJson(res, 200, { ok: true, mode: 'dsh-desktop', pid: process.pid });
      if (req.method === 'GET' && pathname === '/models') {
        try { return sendJson(res, 200, { ok: true, models: await listDesktopModels() }); }
        catch { return sendJson(res, 500, { ok: false, error: 'DSH desktop model catalog is unavailable' }); }
      }
      if (req.method === 'POST' && pathname === '/submit') {
        const record = await submitTask(await readJson(req));
        return sendJson(res, 202, publicStatus(record));
      }
      if (req.method === 'POST' && pathname === '/run') {
        return sendJson(res, 200, await runTask(await readJson(req)));
      }
      if (req.method === 'GET' && pathname.startsWith('/status/')) {
        let taskId;
        try { taskId = decodeURIComponent(pathname.slice('/status/'.length)); } catch { throw new TaskFailure(400, 'invalid taskId encoding', 'BAD_REQUEST'); }
        if (!taskId) throw new TaskFailure(400, 'taskId is required', 'BAD_REQUEST');
        return sendJson(res, 200, statusTask(taskId));
      }
      if (req.method === 'POST' && pathname === '/cancel') return sendJson(res, 200, await cancelTask(await readJson(req)));
      return sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (err) {
      if (err instanceof TaskFailure) return sendJson(res, err.status, { ok: false, error: redact(err), code: err.code });
      return sendJson(res, 500, { ok: false, error: redact(err), code: 'DSH_DESKTOP_ERROR' });
    }
  });

  const start = () => new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      recover();
      resolve(server.address());
    });
  });

  const close = async () => {
    closing = true;
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();
    // A bridge/plugin restart is not user cancellation. Native tasks keep running and the durable journal is reconciled on next start.
    if (!server.listening) return;
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });
  };

  return { server, active, records, journalPath, start, close, listDesktopModels, submitTask, statusTask, cancelTask };
}

export function apply(ctx) {
  const bridge = createDesktopBridge(ctx);
  ctx.effect(() => {
    bridge.start().catch((err) => {
      console.warn('[dsh-agent-room] desktop bridge unavailable: ' + (err?.code || 'listen error'));
    });
    return () => { void bridge.close(); };
  }, 'dsh-agent-room: localhost broker bridge');
}
