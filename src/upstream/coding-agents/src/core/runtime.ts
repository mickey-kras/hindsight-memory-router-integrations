import { toolBrand } from "@memory-router/shared/tool-prefix";
import { stripVTControlCharacters } from "node:util";
/**
 * Host adapter runtime for PERSISTENT-PLUGIN harnesses (opencode, opencode2, Kilo, Cline, dsh, pi,
 * Prime Agent — every host that loads us once and keeps us). It delegates SessionStart and
 * prompt behavior to the same core lifecycle as fresh-process hook harnesses; this class keeps only
 * the host-specific injection, toast, and incremental-transcript responsibilities.
 *
 * A harness adapter feeds it three normalized events and reads two values back:
 *   - seedIfCold(repoPath)          : plugin load -> cold-check auto-seed (the page preamble is
 *                                     NOT computed here; onPrompt builds it per session)
 *   - onPrompt(sessionId, prompt)   : each user turn -> recall + build this turn's injection
 *   - getInjection(sessionId)       : the system-prompt text to inject this turn (or undefined)
 *   - toolSpecs()                   : the hindsight_* knowledge/recall tools to register natively
 *   - onTranscript(sessionId, turns, lastTurnComplete): full transcript -> write back (on by default)
 *   - onSessionIdle(sessionId)      : assistant finished -> refetch + write back the completed
 *                                     exchange (the Stop-equivalent these hosts lack)
 *   - flush()                       : host is exiting -> wait (bounded) for in-flight write-backs
 * No opencode/claude specifics live here — only the memory logic.
 */
import type { Config } from "./config";
import { maybeAutoUpdate } from "./auto-update";
import { DAEMON_WAIT_RETAIN_MS, DAEMON_WAIT_SESSION_START_MS, ensureDaemon } from "./daemon";
import { diag } from "./diag";
import { log, setLogLevel } from "./log";
import type { HindsightClient } from "./hindsight";
import { buildKnowledgePreamble } from "./knowledge-injection";
import { buildKnowledgeTools, type ToolSpec } from "./knowledge-tools";
import { buildPageTrigger } from "./missions";
import { retainLiveSession, type TransportTurn } from "./chat";
import { memoryCursorStore } from "./retain-cursor";
import { retainFailureMessage, RETAIN_NOTICE_THRESHOLD } from "./retain-notice";
import { memoryUsageCursorStore, recordUsage } from "./usage";
import { buildRetainStamp } from "./retain-stamp";
import { buildSessionStartContext } from "./session-start";
import { syncCompanionSkill } from "./skill-sync";
import { buildHookOutput } from "./hook";
import { sessionCacheFile, writeSessionCache } from "./session-cache";

const HARNESS = "opencode";
/** How long `flush` holds a host's exit for in-flight write-backs: room for one retain request. */
const FLUSH_TIMEOUT_MS = 10_000;
/** Hard admission limit: never discard active work or buffered writes to admit another session. */
export const MAX_RUNTIME_SESSIONS = 256;
interface RuntimeSession {
  startTs: string;
  retainedTurns: number;
  retainFailures?: number;
  active: boolean;
  busy: number;
  generation: number;
  ended: boolean;
}

export class RuntimeCore {
  private readonly injection = new Map<string, string>(); // sessionId -> this turn's injection block
  private readonly turnCount = new Map<string, number>(); // sessionId -> user-turn counter (cadence)
  private readonly sessionState = new Map<string, RuntimeSession>();
  /** Live write-back cursors. In memory, unlike the hook harnesses': this host outlives the session. */
  private readonly cursors = memoryCursorStore();
  /** Turns already written to the usage log (core/usage.ts), per session. */
  private readonly usageCursors = memoryUsageCursorStore();
  /** Pulls a session's CURRENT transcript from the host (set by the adapter); see onSessionIdle. */
  private fetchTranscript?: (sessionId: string) => Promise<TransportTurn[]>;
  /** Write-backs started and not yet settled — what `flush` waits for. */
  private readonly inFlight = new Set<Promise<void>>();
  private lastInjectionSession: string | undefined;
  private lastInjection = ""; // most recent turn's injection block, keyed by nothing (see getInjection)
  private deferInitialReflect = false;
  /** Host-notice channel (opencode/Kilo: client.tui.showToast via the adapter). Optional, fail-open. */
  private notify?: (title: string, message: string) => void | PromiseLike<void>;

  constructor(
    private readonly client: HindsightClient,
    private readonly bankId: string,
    private readonly cfg: Config,
    /**
     * Which persistent-plugin host loaded us. Scopes diagnostics, the session cache file and the
     * retained transcript's harness field, so Kilo sessions don't masquerade as opencode ones.
     * Defaults to opencode, the original (and only other) plugin harness.
     */
    readonly harness: string = HARNESS,
    /** Workspace root this host opened — the SAME directory bank resolution used, so a
     *  `{gitProject}` in retainTags names the repo the bank was derived from. */
    private readonly projectDir: string = process.cwd()
  ) {
    setLogLevel(cfg.logLevel);
  }

  setNotifier(notify: (title: string, message: string) => void | PromiseLike<void>): void {
    this.notify = notify;
  }

  private dispatchNotice(kind: "session" | "reflection" | "write-back", title: string, message: string): void {
    if (!this.notify) {
      log.info(this.harness, `${kind} notice not dispatched: host notifier unavailable`);
      return;
    }
    try {
      const pending = this.notify(title, message);
      log.info(this.harness, `${kind} notice dispatched`);
      void Promise.resolve(pending).catch((error: unknown) => {
        log.warn(this.harness, `${kind} notice delivery failed`, { error });
      });
    } catch (error) {
      log.warn(this.harness, `${kind} notice delivery failed`, { error });
    }
  }

  /**
   * Supply a way to READ the session's transcript back from the host. Without it `onSessionIdle`
   * no-ops, so hosts that can't refetch keep the old (lagging) turn-driven write-back rather than
   * retaining a stale transcript.
   */
  setTranscriptSource(fetch: (sessionId: string) => Promise<TransportTurn[]>): void {
    this.fetchTranscript = fetch;
  }

  /** The hindsight_* knowledge + recall tools, bound to this bank, for the harness to register natively. */
  toolSpecs(): ToolSpec[] {
    return buildKnowledgeTools(this.client, this.bankId, {
      repoDir: this.projectDir,
      toolPrefix: this.cfg.toolPrefix,
      harness: this.harness,
      pageTrigger: buildPageTrigger(this.cfg),
      reflectTimeoutMs: this.cfg.reflectToolTimeoutMs,
      reflectBudget: this.cfg.reflectBudget,
      toolGuideExtra: this.cfg.toolGuideExtra,
      stampFor: () =>
        buildRetainStamp(this.cfg, {
          directory: this.projectDir,
          harness: this.harness,
          bankId: this.bankId,
        }),
    });
  }

  get writeBackEnabled(): boolean {
    return this.cfg.retainSessions;
  }

  /**
   * Plugin load (SessionStart-equivalent): on a cold repo, deterministically start the background
   * git-log seed + codebase survey. Reuses the exact hook-harness logic
   * (`buildSessionStartContext`) so opencode seeds identically. Never throws.
   *
   * It deliberately does NOT keep that call's knowledge preamble. This runs once per PROCESS and
   * these hosts outlive every session, so a roster captured here is stale for every session but
   * the first — `onPrompt` builds its own from the session's live page list (#4607).
   */
  async seedIfCold(repoPath: string | undefined): Promise<void> {
    // Anti-recursion: a headless survey session runs the agent (which loads this plugin) with
    // HINDSIGHT_DISABLE_HOOKS=1 — the tools stay registered (toolSpecs, so the survey can ingest),
    // but seeding/recall/write-back must no-op or the survey would re-seed itself (see core/survey.ts).
    if (process.env.HINDSIGHT_DISABLE_HOOKS) return;
    // Companion skill, the same housekeeping `runSessionStartHook` does for hook harnesses — but
    // with `install`, because a persistent-plugin host can be wired by its OWN plugin manager
    // (`dsh plugin add …`, `cline plugin install`), a route our installer never sees, leaving the
    // plugin loaded with its tools registered and no skill on disk at all (#4406). No-op for a host
    // with no skills directory (opencode; opencode2 registers it in memory instead).
    syncCompanionSkill(this.harness, { install: true });
    // Daemon mode: this is the SessionStart of a persistent-plugin host, so it owns the same
    // warm-up the hook harnesses do in `runSessionStartHook` — start it before the user has typed
    // anything, wait only briefly, and let a cold one keep coming up in the background. Without it
    // these hosts never started a daemon at all and every request failed with ECONNREFUSED (#3524);
    // `runSessionStartHook` is a hook-only wrapper, so calling `buildSessionStartContext` directly
    // (as every plugin harness does) skipped the ensure entirely.
    await ensureDaemon(this.cfg, this.harness, { waitMs: DAEMON_WAIT_SESSION_START_MS });
    // Same session-start housekeeping the hook harnesses do in `runSessionStartHook`: a persistent
    // plugin host is a session start too, and leaving it out would mean opencode/Kilo/Cline users
    // never got an update — the parity gap `ensureDaemon` above already had to be fixed for.
    void maybeAutoUpdate(this.cfg);
    try {
      const out = await buildSessionStartContext({
        cwd: repoPath || process.cwd(),
        bankId: this.bankId,
        cfg: this.cfg,
        client: this.client,
        harness: this.harness,
      });
      // Surface the seed note through the host's toast API when available; its text stays out of logs.
      if (out.systemMessage) {
        const plain = stripVTControlCharacters(out.systemMessage);
        const title = toolBrand(this.cfg.toolPrefix).displayName;
        this.dispatchNotice("session", title, plain.startsWith(`${title} is `) ? `Is ${plain.slice(`${title} is `.length)}` : plain);
      }
      this.deferInitialReflect = out.deferInitialReflect === true;
    } catch {
      /* seeding is best-effort — a cold-check failure never breaks the agent */
    }
  }

  /**
   * Each user turn delegates to the same `buildHookOutput` used by hook harnesses. The cache file
   * intentionally replaces the old in-memory reflect/page state, keeping lifecycle behavior
   * identical across hosts while this adapter retains only delivery-specific state.
   */
  async onPrompt(sessionId: string | undefined, prompt: string): Promise<void> {
    if (process.env.HINDSIGHT_DISABLE_HOOKS) return; // anti-recursion (see seedIfCold)
    if (!sessionId) return;
    this.lastInjection = "";
    this.lastInjectionSession = undefined;
    const state = this.stateFor(sessionId);
    if (!state) return;
    state.active = true;
    state.ended = false;
    state.generation++;
    this.injection.delete(sessionId);
    // The scoped prompt event establishes ownership even for image-only/empty text prompts.
    if (!prompt.trim()) return;
    state.busy++;
    try {
      const turns = (this.turnCount.get(sessionId) ?? 0) + 1;
      this.turnCount.set(sessionId, turns);

      const cacheFile = sessionCacheFile(this.harness, sessionId);
      if (this.deferInitialReflect) {
        // `seedIfCold` has no session id. Transfer its SessionStart decision to the first concrete
        // session here; `buildHookOutput` consumes it exactly once, like hook harnesses do.
        this.deferInitialReflect = false;
        writeSessionCache(cacheFile, { deferInitialReflect: true });
      }
      const output = await buildHookOutput({
        harness: this.harness,
        prompt,
        cfg: this.cfg,
        client: this.client,
        cacheFile,
      });

      const blocks: string[] = [];
      // The SessionStart-equivalent preamble, injected once on the first turn (later turns get the
      // periodic refresh below). Built HERE, from this session's own roster, rather than reused from
      // plugin load: that one is a process-lifetime snapshot, so a host started before the pages
      // existed told every later session "No knowledge pages yet" while the same turn's memory block
      // listed pages by id (#4607).
      if (turns === 1) {
        blocks.push(
          buildKnowledgePreamble(output.pages, {
            reflectOnNewGoals: this.cfg.autoInject !== "reflect",
            toolPrefix: this.cfg.toolPrefix,
            extra: this.cfg.toolGuideExtra,
          })
        );
      }
      if (output.context) blocks.push(output.context);
      // OpenCode has no user-message hook channel; use its native toast instead of stderr, which
      // renders inside the TUI input line. The shared output owns when a notice exists.
      if (output.notice) {
        const preview = output.notice.replaceAll(/\s+/g, " ").trim().slice(0, 140);
        this.dispatchNotice("reflection", `${toolBrand(this.cfg.toolPrefix).displayName} · recalled past decisions`, preview);
      }
      const block = blocks.filter(Boolean).join("\n\n");
      this.injection.set(sessionId, block);
      this.lastInjection = block; // for consumers that can't supply a sessionId (see getInjection)
      this.lastInjectionSession = sessionId;
    } finally {
      state.busy--;
      this.cleanupEnded(sessionId, state);
    }
  }

  /**
   * The system-prompt text to inject this turn (built by the preceding onPrompt), or undefined.
   * opencode's `experimental.chat.system.transform` hook fires with NO sessionId (input is just
   * `{model}`), so a session-keyed lookup returns nothing there — fall back to the most recent
   * turn's block (`lastInjection`). The completion's system.transform fires right after that
   * session's `chat.message`/onPrompt, so `lastInjection` is this turn's block.
   */
  getInjection(sessionId: string | undefined): string | undefined {
    this.client.assertAuthorized();
    const id = sessionId ?? this.lastInjectionSession;
    if (!id || !this.hasSession(id)) return undefined;
    return sessionId ? this.injection.get(sessionId) : this.lastInjection || undefined;
  }

  /**
   * Full normalized transcript (rich: user/assistant text + tool calls/outputs): upsert every turn
   * when enabled. On by default for persistent-plugin hosts (parity with hook-harness Stop
   * write-back), so opencode sessions compound into memory; opt out with `retainSessions: false`.
   *
   * There is deliberately no client-side cadence. Batching write-backs meant holding turns in a
   * process the host can close at any moment, with no reliable signal on the way out — the flush a
   * cadence needs would have to ride a session-end hook, and those are cancelled at shutdown. The
   * server coalesces instead: queued retains for one document fold into a single execution
   * (`engine.retain.fold`), so submitting every turn costs one extraction, not one per turn, and
   * nothing is ever held somewhere it can be lost.
   */
  async onTranscript(
    sessionId: string,
    turns: TransportTurn[],
    /** Whether the agent has finished answering the last prompt. Required, not defaulted: opencode
     *  hands this over while BUILDING a request (false), pi and Cline after the run ends (true), and
     *  a wrong default records every turn one late and never the session's last. */
    lastTurnComplete: boolean
  ): Promise<void> {
    if (process.env.HINDSIGHT_DISABLE_HOOKS) return; // anti-recursion (see seedIfCold)
    if (!sessionId) return;
    if (!turns.length) {
      // A completed run can have no visible transcript (for example, an abort).
      // Release only existing prompt activity; pending content and I/O stay pinned.
      const st = this.sessionState.get(sessionId);
      if (st && lastTurnComplete) {
        st.active = false;
        this.cleanupEnded(sessionId, st);
      }
      return;
    }
    const st = this.stateFor(sessionId);
    if (!st) return;
    st.active = !lastTurnComplete;
    // Usage is a local file, so it is recorded whether or not write-back is on (#5391).
    this.recordUsage(sessionId, turns, lastTurnComplete);
    if (!this.writeBackEnabled) return;
    this.retain(sessionId, turns, st);
  }

  /**
   * Session went idle — the assistant has finished replying.
   *
   * This is the Stop-equivalent these hosts lack. `onTranscript` alone is driven by
   * `messages.transform`, which the host runs while BUILDING a request, so the transcript it hands
   * us never contains the reply that request produced: write-back always lagged one user turn, and
   * a session's final exchange was never retained at all. Refetching here (rather than replaying a
   * cached list) is the whole point — the cached one predates the reply.
   *
   * Cadence is deliberately bypassed: idle means "there may be nothing after this", so a pending
   * turn must not wait for a threshold it will never reach.
   */
  async onSessionIdle(sessionId: string): Promise<void> {
    if (process.env.HINDSIGHT_DISABLE_HOOKS) return; // anti-recursion (see seedIfCold)
    if (!sessionId) return;
    const st = this.fetchTranscript ? this.stateFor(sessionId) : this.sessionState.get(sessionId);
    if (!st) return;
    const generation = st.generation;
    st.busy++;
    try {
      if (!this.fetchTranscript) return;
      let turns: TransportTurn[];
      try {
        turns = await this.fetchTranscript(sessionId);
      } catch (e) {
        diag(this.harness, "idle_fetch_failed", {
          error: e,
          session: sessionId,
        });
        return;
      }
      if (!turns.length) return;
      this.recordUsage(sessionId, turns, true); // idle: the reply is in
      if (!this.writeBackEnabled) return; // usage above is local and recorded regardless (#5391)
      // idle can fire more than once for one exchange (and again on a session with no new activity);
      // only retain when this transcript actually grew past what we last wrote.
      if (turns.length <= st.retainedTurns) return;
      st.retainedTurns = turns.length;
      this.retain(sessionId, turns, st, "idle");
    } finally {
      // Idle ends this generation even when the host cannot return its transcript.
      // A newer prompt or an outstanding write must retain its own pin.
      if (st.generation === generation) st.active = false;
      st.busy--;
      this.cleanupEnded(sessionId, st);
    }
  }

  private recordUsage(sessionId: string, turns: TransportTurn[], lastTurnComplete: boolean): void {
    recordUsage({
      harness: this.harness,
      sessionId,
      bankId: this.bankId,
      toolPrefix: this.cfg.toolPrefix,
      turns,
      cursors: this.usageCursors,
      lastTurnComplete,
      // No `reviseLastTurn` here, unlike the hook path: this runtime never records a turn before its
      // reply exists. `onTranscript` is handed `false` while the host is still building the request,
      // which holds the turn back, and `onSessionIdle` refetches a transcript that includes the
      // reply before recording it.
    });
  }

  /** Admission is also the ownership guard for hosts whose event stream spans projects. */
  hasSession(sessionId: string): boolean {
    const state = this.sessionState.get(sessionId);
    return state !== undefined && !state.ended;
  }

  /** A definitive host disposal, not merely the end of an assistant turn. */
  disposeSession(sessionId: string): void {
    const state = this.sessionState.get(sessionId);
    if (!state) return;
    state.ended = true;
    state.active = false;
    this.cleanupEnded(sessionId, state);
  }

  dispose(): void {
    for (const sessionId of this.sessionState.keys()) this.disposeSession(sessionId);
  }

  private removable(sessionId: string, state: RuntimeSession): boolean {
    const cursor = this.cursors.read(sessionId);
    return !state.active && state.busy === 0 && !cursor?.dirty && !cursor?.pending?.length;
  }

  private cleanupEnded(sessionId: string, state: RuntimeSession): void {
    if (state.ended && this.removable(sessionId, state)) this.removeSession(sessionId);
  }

  private removeSession(sessionId: string): void {
    this.sessionState.delete(sessionId);
    this.injection.delete(sessionId);
    this.turnCount.delete(sessionId);
    this.cursors.delete(sessionId);
    this.usageCursors.delete(sessionId);
    if (this.lastInjectionSession === sessionId) {
      this.lastInjection = "";
      this.lastInjectionSession = undefined;
    }
  }

  private stateFor(sessionId: string): RuntimeSession | undefined {
    let st = this.sessionState.get(sessionId);
    if (!st) {
      if (this.sessionState.size >= MAX_RUNTIME_SESSIONS) {
        for (const [id, state] of this.sessionState) {
          if (this.removable(id, state)) {
            this.removeSession(id);
            break;
          }
        }
        if (this.sessionState.size >= MAX_RUNTIME_SESSIONS) {
          diag(this.harness, "session_capacity_reached", { limit: MAX_RUNTIME_SESSIONS });
          return undefined;
        }
      }
      st = { startTs: new Date().toISOString(), retainedTurns: 0, active: false, busy: 0, generation: 0, ended: false };
    }
    // Insertion order is the least-recently-used order; pinned entries are skipped on eviction.
    this.sessionState.delete(sessionId);
    this.sessionState.set(sessionId, st);
    return st;
  }

  /**
   * Wait for every write-back still in flight, at most `timeoutMs`. Write-backs stay fire-and-forget
   * so a turn never blocks on the network; a host that announces its exit (pi's `session_shutdown`)
   * calls this so the session's final retain is not dropped with the process (#5081). Bounded so a
   * stalled server cannot hold the host's exit open. Never throws.
   */
  async flush(timeoutMs = FLUSH_TIMEOUT_MS): Promise<void> {
    if (!this.inFlight.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.all(this.inFlight),
      new Promise<void>((r) => {
        timer = setTimeout(r, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
  }

  /** Fire-and-forget upsert of the session transcript; never throws into the host. */
  private retain(
    sessionId: string,
    turns: TransportTurn[],
    state: RuntimeSession,
    trigger = "turn"
  ): void {
    const t0 = Date.now();
    state.busy++;
    // Daemon mode: the write path is the last chance to get a daemon up — the Stop-hook role, for
    // hosts that have no Stop hook. A daemon that died mid-session would otherwise take the whole
    // exchange with it. The wait sits INSIDE the fire-and-forget chain, so
    // unlike the Stop hook it costs the host nothing: this call already returns before the retain
    // does. Deliberately not gated on the result — retain proceeds either way, so an unreachable
    // daemon produces the same `retain_failed` diagnostic as an unreachable Cloud server.
    const write = ensureDaemon(this.cfg, this.harness, { waitMs: DAEMON_WAIT_RETAIN_MS })
      .then(() =>
        retainLiveSession(this.client, sessionId, turns, state.startTs, this.harness, {
          cursors: this.cursors,
          stamp: buildRetainStamp(this.cfg, {
            directory: this.projectDir,
            harness: this.harness,
            bankId: this.bankId,
            sessionId,
          }),
        })
      )
      .then(() => {
        state.retainFailures = 0;
        diag(this.harness, "retain_ok", {
          ms: Date.now() - t0,
          turns: turns.length,
          session: sessionId,
          trigger,
        });
      })
      .catch((e) => {
        // A failed idle write must be retryable even when the host's transcript has not grown.
        state.retainedTurns = 0;
        log.warn(this.harness, "session write-back failed", { error: e });
        diag(this.harness, "retain_failed", {
          ms: Date.now() - t0,
          error: e,
          session: sessionId,
          trigger,
        });
        if ((state.retainFailures ?? 0) < RETAIN_NOTICE_THRESHOLD) {
          state.retainFailures = (state.retainFailures ?? 0) + 1;
          if (state.retainFailures === RETAIN_NOTICE_THRESHOLD) {
            this.dispatchNotice("write-back", toolBrand(this.cfg.toolPrefix).displayName, retainFailureMessage(e));
          }
        }
      });
    this.inFlight.add(write);
    void write.finally(() => {
      this.inFlight.delete(write);
      state.busy--;
      this.cleanupEnded(sessionId, state);
    });
  }
}
