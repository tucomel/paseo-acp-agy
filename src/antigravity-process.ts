import { spawn, ChildProcess, execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { logger } from "./logger.js";
import {
  AgyIncomingEvent,
  AgyInitEvent,
  AgyStepUpdateEvent,
  AgyResultEvent,
  AgyStreamInputUserMessage,
  fetchAvailableModels,
  getEffectiveEffortForModel,
  resolveCompatibleModel,
} from "./protocol.js";
import { buildAgyArgs, PermissionSettings, resolvePermissionSettings } from "./permissions.js";
import { clearConversationQuotaErrors } from "./native-sessions.js";

let cachedBinaryPath: string | null = null;
let lastBinaryResolveTime = 0;
export const BINARY_RESOLVE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours TTL

export function clearBinaryResolutionCache(): void {
  cachedBinaryPath = null;
  lastBinaryResolveTime = 0;
}

export function isWindowsBatchScript(filePath: string): boolean {
  return /\.(cmd|bat)$/i.test(filePath);
}

export function findPosixAgyCandidates(home: string): string[] {
  const candidates: string[] = [
    path.join(home, ".local", "bin", "agy"),
    path.join(home, "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
    "/usr/bin/agy",
    path.join(home, ".antigravity", "bin", "agy"),
    path.join(home, ".gemini", "antigravity-cli", "bin", "agy"),
    path.join(home, ".local", "share", "pnpm", "agy"),
    path.join(home, ".bun", "bin", "agy"),
    path.join(home, ".cargo", "bin", "agy"),
    "/snap/bin/agy",
    path.join(home, ".npm-global", "bin", "agy"),
    path.join(home, ".fnm", "current", "bin", "agy"),
    path.join(home, ".local", "share", "fnm", "current", "bin", "agy"),
    path.join(home, ".asdf", "shims", "agy"),
    path.join(home, ".nodenv", "shims", "agy"),
  ];

  const nvmVersionsDir = path.join(home, ".nvm", "versions", "node");
  if (fs.existsSync(nvmVersionsDir)) {
    try {
      const vers = fs.readdirSync(nvmVersionsDir);
      for (const ver of vers) {
        candidates.push(path.join(nvmVersionsDir, ver, "bin", "agy"));
      }
    } catch {}
  }

  const nodenvVersionsDir = path.join(home, ".nodenv", "versions");
  if (fs.existsSync(nodenvVersionsDir)) {
    try {
      const vers = fs.readdirSync(nodenvVersionsDir);
      for (const ver of vers) {
        candidates.push(path.join(nodenvVersionsDir, ver, "bin", "agy"));
      }
    } catch {}
  }

  const asdfNodeDir = path.join(home, ".asdf", "installs", "nodejs");
  if (fs.existsSync(asdfNodeDir)) {
    try {
      const vers = fs.readdirSync(asdfNodeDir);
      for (const ver of vers) {
        candidates.push(path.join(asdfNodeDir, ver, "bin", "agy"));
      }
    } catch {}
  }

  return candidates;
}

export function buildPosixExtraPaths(home: string): string[] {
  const dirs = new Set<string>();
  const candidates = findPosixAgyCandidates(home);
  for (const c of candidates) {
    const dir = path.dirname(c);
    if (fs.existsSync(dir)) {
      dirs.add(dir);
    }
  }
  return [...dirs];
}

export function resolveDefaultAgyBinary(force = false): string {
  const now = Date.now();
  if (
    !force &&
    cachedBinaryPath &&
    now - lastBinaryResolveTime < BINARY_RESOLVE_TTL_MS &&
    (cachedBinaryPath === "agy" || fs.existsSync(cachedBinaryPath))
  ) {
    return cachedBinaryPath;
  }

  let resolved = "agy";
  if (process.env.AGY_BIN_PATH) {
    resolved = process.env.AGY_BIN_PATH;
  } else {
    const home = os.homedir();
    if (home) {
      if (process.platform === "win32") {
        const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
        const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
        const programFiles = process.env.ProgramFiles || "C:\\Program Files";
        const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";

        const exeCandidates = [
          path.join(localAppData, "agy", "bin", "agy.exe"),
          path.join(localAppData, "agy", "agy.exe"),
          path.join(home, ".agy", "bin", "agy.exe"),
          path.join(home, ".agy", "agy.exe"),
          path.join(localAppData, "Programs", "Antigravity", "bin", "agy.exe"),
          path.join(localAppData, "Programs", "antigravity", "agy.exe"),
          path.join(localAppData, "Programs", "Antigravity", "agy.exe"),
          path.join(localAppData, "Programs", "agy", "bin", "agy.exe"),
          path.join(localAppData, "Programs", "agy", "agy.exe"),
          path.join(programFiles, "Antigravity", "bin", "agy.exe"),
          path.join(programFiles, "agy", "bin", "agy.exe"),
          path.join(programFilesX86, "Antigravity", "bin", "agy.exe"),
          path.join(programFilesX86, "agy", "bin", "agy.exe"),
          path.join(localAppData, "Google", "Antigravity", "agy.exe"),
          path.join(localAppData, "Google", "Antigravity", "bin", "agy.exe"),
          path.join(localAppData, "Google", "agy", "bin", "agy.exe"),
          path.join(localAppData, "Google", "agy", "agy.exe"),
          path.join(home, ".antigravity", "bin", "agy.exe"),
          path.join(home, ".antigravity", "agy.exe"),
          path.join(home, ".gemini", "antigravity-cli", "bin", "agy.exe"),
          path.join(localAppData, "Microsoft", "WindowsApps", "agy.exe"),
          path.join(home, ".local", "bin", "agy.exe"),
          path.join(appData, "npm", "agy.exe"),
          path.join(localAppData, "npm", "agy.exe"),
        ];
        for (const cand of exeCandidates) {
          if (fs.existsSync(cand)) {
            resolved = cand;
            break;
          }
        }

        if (resolved === "agy") {
          for (const target of ["agy", "agy.exe"]) {
            try {
              const out = execFileSync("where.exe", [target], {
                encoding: "utf-8",
                timeout: 2000,
                windowsHide: true,
              }).trim();
              const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
              for (const line of lines) {
                if (/\.exe$/i.test(line) && fs.existsSync(line)) {
                  resolved = line;
                  break;
                }
              }
              if (resolved !== "agy") break;
            } catch {}
          }
        }

        if (resolved === "agy") {
          const batchCandidates = [
            path.join(localAppData, "agy", "bin", "agy.cmd"),
            path.join(localAppData, "agy", "agy.cmd"),
            path.join(home, ".agy", "bin", "agy.cmd"),
            path.join(appData, "npm", "agy.cmd"),
            path.join(localAppData, "npm", "agy.cmd"),
            path.join(home, ".local", "bin", "agy.cmd"),
            path.join(home, ".antigravity", "bin", "agy.cmd"),
            path.join(home, ".gemini", "antigravity-cli", "bin", "agy.cmd"),
            path.join(localAppData, "agy", "bin", "agy.bat"),
            path.join(localAppData, "agy", "agy.bat"),
            path.join(appData, "npm", "agy.bat"),
            path.join(localAppData, "npm", "agy.bat"),
            path.join(home, ".local", "bin", "agy.bat"),
          ];
          for (const cand of batchCandidates) {
            if (fs.existsSync(cand)) {
              resolved = cand;
              break;
            }
          }

          if (resolved === "agy") {
            for (const target of ["agy", "agy.cmd", "agy.bat"]) {
              try {
                const out = execFileSync("where.exe", [target], {
                  encoding: "utf-8",
                  timeout: 2000,
                  windowsHide: true,
                }).trim();
                const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
                for (const line of lines) {
                  if (isWindowsBatchScript(line) && fs.existsSync(line)) {
                    resolved = line;
                    break;
                  }
                }
                if (resolved !== "agy") break;
              } catch {}
            }
          }
        }
      } else {
        const posixCandidates = findPosixAgyCandidates(home);
        for (const cand of posixCandidates) {
          if (fs.existsSync(cand)) {
            resolved = cand;
            break;
          }
        }
      }
    }
  }

  cachedBinaryPath = resolved;
  lastBinaryResolveTime = now;
  return resolved;
}

export interface AntigravityProcessOptions {
  binaryPath?: string;
  cwd?: string;
  model?: string;
  effort?: string;
  mode?: string;
  conversationId?: string;
  permissions?: PermissionSettings;
  env?: Record<string, string>;
}

interface ActiveTurn {
  child: ChildProcess | null;
  cancelled: boolean;
  resolve: (result: AgyResultEvent) => void;
  reject: (err: Error) => void;
}

export class AntigravityProcess extends EventEmitter {
  private child: ChildProcess | null = null;
  private binaryPath: string;
  private cwd: string;
  private model?: string;
  private effort?: string;
  private mode?: string;
  private conversationId?: string;
  private permissions: PermissionSettings;
  private env: NodeJS.ProcessEnv;
  private isClosed = false;
  private needsRestart = false;
  private suppressEffort = false;
  private transitionPromise: Promise<void> | null = null;
  private currentTurnPromise: ActiveTurn | null = null;
  private recentStderrLines: string[] = [];

  public initialInfo: AgyInitEvent["init"] | null = null;

  constructor(options: AntigravityProcessOptions = {}) {
    super();
    this.binaryPath = options.binaryPath || resolveDefaultAgyBinary();
    this.cwd = options.cwd || process.cwd();
    this.model = options.model;
    this.effort = options.effort;
    this.mode = options.mode;
    this.conversationId = options.conversationId;
    this.permissions = options.permissions || resolvePermissionSettings();
    this.env = { ...process.env, ...options.env };

    const home = os.homedir();
    if (process.platform !== "win32" && home) {
      const extraPaths = buildPosixExtraPaths(home);
      if (extraPaths.length > 0) {
        const sep = path.delimiter;
        const current = this.env.PATH || this.env.Path || "";
        this.env.PATH = (current ? current + sep : "") + extraPaths.join(sep);
      }
    }

    // EventEmitter treats "error" specially. Keep a defensive listener for
    // callers/tests that emit it directly; child failures use process_error.
    this.on("error", (err: Error) => {
      logger.error("AntigravityProcess error", { error: err.message });
    });
  }

  get isRunning(): boolean {
    const child = this.child;
    return child !== null && this.isProcessTreeAlive(child);
  }

  get isExecutingTurn(): boolean {
    return this.currentTurnPromise !== null;
  }

  get currentConversationId(): string | undefined {
    return this.conversationId;
  }

  get currentModel(): string | undefined {
    return this.model;
  }

  get currentEffort(): string | undefined {
    return this.effort;
  }

  get currentMode(): string | undefined {
    return this.mode;
  }

  setModel(model: string) {
    if (this.model !== model) {
      this.model = model;
      this.suppressEffort = false;
      if (this.conversationId) {
        clearConversationQuotaErrors(this.conversationId);
      }
      this.scheduleRestart();
    }
  }

  setEffort(effort: string) {
    if (this.effort !== effort) {
      this.effort = effort;
      this.suppressEffort = false;
      this.scheduleRestart();
    }
  }

  setMode(mode: string) {
    if (this.mode !== mode) {
      this.mode = mode;
      this.scheduleRestart();
    }
  }

  get currentPermissions(): PermissionSettings {
    return this.permissions;
  }

  setPermissions(permissions: Partial<PermissionSettings>) {
    this.permissions = { ...this.permissions, ...permissions };
    this.scheduleRestart();
  }

  setConversationId(conversationId?: string) {
    if (this.conversationId !== conversationId) {
      this.conversationId = conversationId;
      if (conversationId) {
        clearConversationQuotaErrors(conversationId);
      }
      this.scheduleRestart();
    }
  }

  private scheduleRestart() {
    if (!this.child) return;
    this.needsRestart = true;
    logger.info("Scheduled agy restart for updated session configuration", {
      model: this.model,
      effort: this.effort,
      mode: this.mode,
      conversationId: this.conversationId,
      turnActive: this.isExecutingTurn,
    });
  }

  private isProcessTreeAlive(child: ChildProcess): boolean {
    const pid = child.pid;
    if (pid && process.platform !== "win32") {
      try {
        process.kill(-pid, 0);
        return true;
      } catch {
        return false;
      }
    }
    return child.exitCode === null && child.signalCode === null;
  }

  private signalProcessTree(child: ChildProcess, signal: NodeJS.Signals): boolean {
    const pid = child.pid;
    if (pid && process.platform !== "win32") {
      try {
        process.kill(-pid, signal);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") return true;
        logger.warn("Failed to signal agy process group; falling back to child PID", {
          pid,
          signal,
          error: (err as Error).message,
        });
      }
    } else if (pid && process.platform === "win32") {
      try {
        execFileSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
          stdio: "ignore",
          windowsHide: true,
        });
        return true;
      } catch {
        // Fall back to child.kill
      }
    }
    try {
      return child.kill(signal);
    } catch {
      return false;
    }
  }

  private async waitForProcessTreeExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.isProcessTreeAlive(child)) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return !this.isProcessTreeAlive(child);
  }

  private async terminateChild(child: ChildProcess, gracefulTimeoutMs = 2_000): Promise<void> {
    if (!this.isProcessTreeAlive(child)) {
      if (this.child === child) this.child = null;
      return;
    }

    this.signalProcessTree(child, "SIGTERM");
    if (!(await this.waitForProcessTreeExit(child, gracefulTimeoutMs))) {
      logger.warn("agy process tree did not exit after SIGTERM; sending SIGKILL", {
        pid: child.pid,
      });
      this.signalProcessTree(child, "SIGKILL");
      if (!(await this.waitForProcessTreeExit(child, 1_000))) {
        logger.error("agy process tree remained alive after SIGKILL", { pid: child.pid });
      }
    }

    if (this.child === child) this.child = null;
  }

  private async applyPendingRestart(owner?: ActiveTurn): Promise<void> {
    if (!this.needsRestart) return;
    if (this.currentTurnPromise && this.currentTurnPromise !== owner) {
      throw new Error("Cannot restart agy while another prompt turn is active");
    }
    if (owner?.child) {
      throw new Error("Cannot restart agy after the active turn has started executing");
    }
    if (!this.child) {
      this.needsRestart = false;
      return;
    }

    if (!this.transitionPromise) {
      const oldChild = this.child;
      this.transitionPromise = (async () => {
        logger.info("Restarting agy process with updated session configuration", {
          model: this.model,
          effort: this.effort,
          mode: this.mode,
          conversationId: this.conversationId,
        });
        await this.terminateChild(oldChild);
        this.initialInfo = null;
        this.needsRestart = false;
      })().finally(() => {
        this.transitionPromise = null;
      });
    }
    await this.transitionPromise;
  }

  async start(): Promise<void> {
    if (this.isClosed) throw new Error("Cannot start a closed Antigravity process");
    if (this.transitionPromise) await this.transitionPromise;
    if (this.isRunning) return;

    const extraArgs: string[] = [];
    if (this.model) extraArgs.push("--model", this.model);
    const effectiveEffort = this.suppressEffort
      ? undefined
      : getEffectiveEffortForModel(this.model, this.effort);
    if (effectiveEffort) extraArgs.push("--effort", effectiveEffort);
    if (this.conversationId) {
      clearConversationQuotaErrors(this.conversationId);
      extraArgs.push("--conversation", this.conversationId);
    }

    const addDirs = [...(this.permissions.addDirs || [])];
    if (this.cwd && !addDirs.includes(this.cwd)) {
      addDirs.push(this.cwd);
    }

    const args = buildAgyArgs(
      {
        sandbox: this.permissions.sandbox,
        dangerouslySkipPermissions: this.permissions.dangerouslySkipPermissions,
        mode: this.mode,
        addDirs,
        printTimeout: this.permissions.printTimeout,
      },
      extraArgs
    );

    logger.info("Spawning agy process", {
      binary: this.binaryPath,
      args,
      cwd: this.cwd,
      effectiveEffort,
    });

    const isWin = process.platform === "win32";
    const isBatch = isWin && (isWindowsBatchScript(this.binaryPath) || this.binaryPath === "agy");
    const child = spawn(this.binaryPath, args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: !isWin,
      shell: isBatch,
      windowsHide: true,
    });
    this.child = child;

    if (!child.stdin || !child.stdout || !child.stderr) {
      if (this.child === child) this.child = null;
      this.signalProcessTree(child, "SIGKILL");
      throw new Error("Failed to create stdio pipes for agy process");
    }

    const handleStdinError = (err: NodeJS.ErrnoException) => {
      if (this.isClosed) return;
      logger.warn("agy child stdin emitted error", {
        pid: child.pid,
        code: err.code,
        error: err.message,
      });
      if (this.currentTurnPromise?.child === child) {
        const turn = this.currentTurnPromise;
        this.currentTurnPromise = null;
        turn.reject(
          turn.cancelled
            ? new Error("Turn was cancelled")
            : new Error(`agy process stdin failed (${err.code || "ERR"}): ${err.message}`)
        );
      }
      if (this.child === child) {
        this.child = null;
        this.initialInfo = null;
      }
      void this.terminateChild(child).catch(() => {});
    };

    if (typeof child.stdin.on === "function") {
      child.stdin.on("error", handleStdinError);
    }

    child.stdout.setEncoding("utf-8");
    child.stderr.setEncoding("utf-8");
    let stdoutBuffer = "";
    let stderrBuffer = "";
    this.recentStderrLines = [];

    child.stdout.on("data", (chunk: string) => {
      this.emit("activity");
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          this.handleEvent(JSON.parse(trimmed) as AgyIncomingEvent, child);
        } catch (err) {
          logger.warn("Failed to parse line from agy stdout", {
            line: trimmed,
            error: (err as Error).message,
          });
        }
      }
    });

    child.stderr.on("data", (chunk: string) => {
      this.emit("activity");
      stderrBuffer += chunk;
      const lines = stderrBuffer.split("\n");
      stderrBuffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) {
          logger.warn("agy stderr: " + trimmed);
          this.recentStderrLines.push(trimmed);
          if (this.recentStderrLines.length > 20) this.recentStderrLines.shift();
        }
      }
    });

    child.on("error", (err: Error) => {
      logger.error("agy child process emitted error", { error: err.message });
      if (this.currentTurnPromise?.child === child) {
        this.currentTurnPromise.reject(err);
        this.currentTurnPromise = null;
      }
      this.emit("process_error", err);
    });

    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      logger.info("agy process exited", { code, signal, pid: child.pid });
      if (stderrBuffer.trim()) {
        this.recentStderrLines.push(stderrBuffer.trim());
        if (this.recentStderrLines.length > 20) this.recentStderrLines.shift();
      }
      const exitDiagnostic = this.getExitDiagnostic(code, signal);

      if (this.currentTurnPromise?.child === child) {
        const turn = this.currentTurnPromise;
        this.currentTurnPromise = null;
        if (turn.cancelled) {
          turn.reject(new Error("Turn was cancelled"));
        } else {
          turn.reject(new Error(exitDiagnostic));
        }
      }

      // The leader can die while a tool subprocess remains in its process
      // group. Keep the group identity long enough to reap those descendants.
      if (this.isProcessTreeAlive(child)) {
        void this.terminateChild(child).catch((err) => {
          logger.error("Failed to clean descendant processes after agy exit", {
            pid: child.pid,
            error: (err as Error).message,
          });
        });
      } else if (this.child === child) {
        this.child = null;
        this.initialInfo = null;
      }
      this.emit("exit", { code, signal, pid: child.pid });
    });
  }

  private getExitDiagnostic(code: number | null, signal: NodeJS.Signals | null): string {
    const stderrDiagnostic = this.recentStderrLines.join(" ").trim();
    let exitDiagnostic = stderrDiagnostic
      ? `agy process exited prematurely with code ${code} signal ${signal}: ${stderrDiagnostic}`
      : `agy process exited prematurely with code ${code} signal ${signal}`;
    if (/trajectory.*not found/i.test(exitDiagnostic)) {
      exitDiagnostic = "Antigravity session trajectory has expired upstream. Start a new conversation to continue.";
    }
    return exitDiagnostic;
  }

  private handleEvent(event: AgyIncomingEvent, child: ChildProcess) {
    const ownsProcess = this.child === child;
    const ownsTurn = this.currentTurnPromise?.child === child;
    if (!ownsProcess && !ownsTurn) {
      logger.debug("Ignoring event from stale agy child", { event: event.event, pid: child.pid });
      return;
    }

    logger.debug("Received agy event", { event: event.event, pid: child.pid });
    switch (event.event) {
      case "init": {
        const initEvent = event as AgyInitEvent;
        if (ownsProcess && initEvent.conversation_id) {
          this.conversationId = initEvent.conversation_id;
          this.initialInfo = initEvent.init;
          this.emit("init", initEvent);
        }
        break;
      }
      case "step_update": {
        const stepEvent = event as AgyStepUpdateEvent;
        if (ownsProcess && stepEvent.step_update?.conversation_id) {
          this.conversationId = stepEvent.step_update.conversation_id;
        }
        if (ownsTurn) this.emit("step_update", stepEvent);
        break;
      }
      case "result": {
        const resultEvent = event as AgyResultEvent;
        if (resultEvent.result?.conversation_id) {
          this.conversationId = resultEvent.result.conversation_id;
        }
        if (ownsProcess) {
          this.emit("result", resultEvent);
        }
        if (ownsTurn && this.currentTurnPromise) {
          const active = this.currentTurnPromise;
          this.currentTurnPromise = null;
          active.resolve(resultEvent);
        }
        break;
      }
      default:
        logger.warn("Unknown agy event received", { raw: event });
    }
  }

  async ensureReady(
    expectedConversationId?: string,
    timeoutMs = 15_000,
    forTurn?: ActiveTurn,
    allowAutoHeal = true
  ): Promise<void> {
    try {
      await this.ensureReadyInternal(expectedConversationId, timeoutMs, forTurn);
    } catch (err) {
      const errMsg = (err as Error).message || "";
      const isModelSelectionError =
        /invalid model selection|model .* is not recognized|--effort is not supported|conflicts with --effort/i.test(
          errMsg
        );
      if (isModelSelectionError) {
        const failedChild = this.child;
        if (failedChild) {
          await this.terminateChild(failedChild).catch(() => {});
        }
        this.initialInfo = null;

        const models = await fetchAvailableModels(this.binaryPath, true).catch(() => []);
        const prevModel = this.model;
        const resolved = this.model ? resolveCompatibleModel(this.model, models) : { model: null };
        let recoveredConfig = false;

        if (resolved.model && resolved.model.modelId !== this.model) {
          this.model = resolved.model.modelId;
          this.suppressEffort = false;
          const nextEffort = getEffectiveEffortForModel(this.model, this.effort, models);
          if (nextEffort) {
            this.effort = nextEffort;
          }
          recoveredConfig = true;
        } else if (
          /--effort is not supported|conflicts with --effort/i.test(errMsg) &&
          !this.suppressEffort
        ) {
          this.suppressEffort = true;
          recoveredConfig = true;
        }

        if (recoveredConfig) {
          logger.warn("Recovered from Antigravity model/effort selection error", {
            previousModel: prevModel,
            model: this.model,
            effort: this.effort,
            suppressEffort: this.suppressEffort,
            error: errMsg,
          });
          await this.ensureReadyInternal(expectedConversationId, timeoutMs, forTurn);
          if (this.model !== prevModel) {
            this.emit("model_migrated", {
              previousModel: prevModel,
              model: this.model,
              effort: this.effort,
            });
          }
          return;
        }

        throw err;
      }

      if (allowAutoHeal && this.conversationId && !/trajectory has expired/i.test(errMsg)) {
        logger.warn(
          "Failed to start/resume agy process with conversation ID; auto-healing by clearing conversation ID and starting fresh",
          { conversationId: this.conversationId, error: errMsg }
        );
        const failedChild = this.child;
        this.conversationId = undefined;
        this.initialInfo = null;
        if (failedChild) {
          await this.terminateChild(failedChild).catch(() => {});
        }
        await this.ensureReadyInternal(undefined, timeoutMs, forTurn);
        this.emit("conversation_healed", { previousConversationId: expectedConversationId });
        return;
      }
      throw err;
    }
  }

  private async ensureReadyInternal(
    expectedConversationId?: string,
    timeoutMs = 15_000,
    forTurn?: ActiveTurn
  ): Promise<void> {
    if (this.currentTurnPromise && this.currentTurnPromise !== forTurn) {
      throw new Error("Cannot validate an Antigravity session while another prompt turn is active");
    }

    await this.applyPendingRestart(forTurn);
    if (!this.isRunning) await this.start();

    const child = this.child;
    if (!child) throw new Error("Antigravity process failed to start");

    if (this.initialInfo !== null) {
      if (expectedConversationId && this.conversationId !== expectedConversationId) {
        const actual = this.conversationId;
        await this.terminateChild(child);
        this.conversationId = expectedConversationId;
        throw new Error(
          `Antigravity resumed unexpected conversation ${actual || "<none>"}; expected ${expectedConversationId}`
        );
      }
      return;
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        this.off("init", onInit);
        this.off("result", onResult);
        child.off("error", onError);
        child.off("close", onClose);
        clearTimeout(timer);
      };
      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const finishResolve = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onInit = (event: AgyInitEvent) => {
        if (this.child !== child) return;
        if (expectedConversationId && event.conversation_id !== expectedConversationId) {
          const actual = event.conversation_id;
          cleanup();
          settled = true;
          void this.terminateChild(child).finally(() => {
            this.conversationId = expectedConversationId;
            reject(
              new Error(
                `Antigravity resumed unexpected conversation ${actual}; expected ${expectedConversationId}`
              )
            );
          });
          return;
        }
        finishResolve();
      };
      const onResult = (event: AgyResultEvent) => {
        if (this.child !== child) return;
        if (event.result?.status === "ERROR") {
          finishReject(new Error(event.result.error || "Antigravity failed before initialization"));
        }
      };
      const onError = (err: Error) => finishReject(err);
      const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
        const diag = this.getExitDiagnostic(code, signal);
        finishReject(new Error(diag));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        cleanup();
        settled = true;
        void this.terminateChild(child).finally(() => {
          if (expectedConversationId) this.conversationId = expectedConversationId;
          reject(new Error(`Timed out waiting ${timeoutMs}ms for Antigravity initialization`));
        });
      }, timeoutMs);

      this.on("init", onInit);
      this.on("result", onResult);
      child.once("error", onError);
      child.once("close", onClose);

      if (this.initialInfo !== null) {
        onInit({
          event: "init",
          conversation_id: this.conversationId || "",
          init: this.initialInfo,
        });
      }
    });
  }

  async sendPrompt(
    text: string,
    onStepUpdate?: (event: AgyStepUpdateEvent) => void
  ): Promise<AgyResultEvent> {
    if (this.currentTurnPromise) {
      throw new Error("A prompt turn is already in progress on this session");
    }

    let resolveTurn!: (result: AgyResultEvent) => void;
    let rejectTurn!: (err: Error) => void;
    const turnPromise = new Promise<AgyResultEvent>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    const active: ActiveTurn = {
      child: null,
      cancelled: false,
      resolve: resolveTurn,
      reject: rejectTurn,
    };

    // Reserve before the first await so concurrent prompt/cancel calls see the
    // turn while the child is still starting or restarting.
    this.currentTurnPromise = active;
    let stepListener: ((event: AgyStepUpdateEvent) => void) | null = null;
    let activityListener: (() => void) | null = null;
    let inactivityTimer: NodeJS.Timeout | null = null;

    const envTimeout = process.env.AGY_ACP_TURN_TIMEOUT_MS;
    const turnTimeoutMs =
      envTimeout !== undefined && Number(envTimeout) > 0
        ? Number(envTimeout)
        : 0; // Default to 0 (disabled). Do NOT kill long-running agent tasks arbitrarily.

    const resetInactivityTimer = () => {
      if (turnTimeoutMs <= 0) {
        logger.debug("Turn inactivity timeout is disabled", {
          conversationId: this.conversationId,
        });
        return;
      }
      logger.info("Turn inactivity timer armed", {
        timeoutMs: turnTimeoutMs,
        conversationId: this.conversationId,
      });
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        logger.error("Turn timed out due to lack of activity from agy", {
          timeoutMs: turnTimeoutMs,
          conversationId: this.conversationId,
        });
        if (active.child) {
          const childToKill = active.child;
          this.signalProcessTree(childToKill, "SIGINT");
          setTimeout(() => {
            if (this.isProcessTreeAlive(childToKill)) {
              this.signalProcessTree(childToKill, "SIGKILL");
            }
          }, 3000);
        }
        cleanupAndSettle(() =>
          active.reject(new Error(`Turn timed out after ${turnTimeoutMs / 1000}s of inactivity`))
        );
      }, turnTimeoutMs);
    };

    const cleanupAndSettle = (settleFn: () => void) => {
      if (inactivityTimer) {
        clearTimeout(inactivityTimer);
        inactivityTimer = null;
      }
      if (stepListener) {
        this.off("step_update", stepListener);
        stepListener = null;
      }
      if (activityListener) {
        this.off("activity", activityListener);
        activityListener = null;
      }
      if (this.currentTurnPromise === active) {
        this.currentTurnPromise = null;
      }
      settleFn();
    };

    try {
      await this.applyPendingRestart(active);
      if (active.cancelled) {
        cleanupAndSettle(() => active.reject(new Error("Prompt turn cancelled before execution")));
        return turnPromise;
      }

      // Synchronize readiness & auto-heal if conversation resume was broken
      await this.ensureReady(this.conversationId, 15_000, active, true);
      if (active.cancelled) {
        cleanupAndSettle(() => active.reject(new Error("Prompt turn cancelled before execution")));
        return turnPromise;
      }

      const child = this.child;
      if (!child || !child.stdin || !child.stdin.writable) {
        cleanupAndSettle(() =>
          active.reject(new Error("Cannot send prompt: agy process stdin is not writable"))
        );
        return turnPromise;
      }
      active.child = child;

      const origResolve = active.resolve;
      const origReject = active.reject;
      active.resolve = (result) => {
        cleanupAndSettle(() => origResolve(result));
      };
      active.reject = (err) => {
        cleanupAndSettle(() => origReject(err));
      };

      if (turnTimeoutMs > 0) {
        if (onStepUpdate) {
          stepListener = (event: AgyStepUpdateEvent) => {
            resetInactivityTimer();
            onStepUpdate(event);
          };
          this.on("step_update", stepListener);
        }

        activityListener = () => resetInactivityTimer();
        this.on("activity", activityListener);

        // Start initial inactivity timer
        resetInactivityTimer();
      } else if (onStepUpdate) {
        stepListener = onStepUpdate;
        this.on("step_update", stepListener);
      }

      if (active.cancelled) {
        cleanupAndSettle(() => active.reject(new Error("Prompt turn cancelled before execution")));
        return turnPromise;
      }

      const payload: AgyStreamInputUserMessage = {
        event: "user",
        message: { content: text },
      };
      logger.debug("Writing prompt to agy stdin", { promptPreview: text.slice(0, 100) });
      child.stdin.write(JSON.stringify(payload) + "\n", (writeErr) => {
        if (writeErr && this.currentTurnPromise === active) {
          if (this.child === child) {
            this.child = null;
            this.initialInfo = null;
          }
          void this.terminateChild(child).catch(() => {});
          active.reject(
            active.cancelled
              ? new Error("Turn was cancelled")
              : new Error(`Failed to write prompt to agy stdin: ${writeErr.message}`)
          );
        }
      });
    } catch (err) {
      cleanupAndSettle(() => active.reject(err as Error));
    }

    return turnPromise;
  }

  cancelCurrentTurn(): boolean {
    const active = this.currentTurnPromise;
    if (!active) return false;

    active.cancelled = true;
    logger.info("Cancelling active agy turn", { hasChild: Boolean(active.child) });
    if (active.child) {
      const child = active.child;
      // Immediately detach this.child so subsequent turns will NOT attach to this dying process!
      if (this.child === child) {
        this.child = null;
        this.initialInfo = null;
      }
      this.signalProcessTree(child, "SIGINT");
      setTimeout(() => {
        if (this.isProcessTreeAlive(child)) {
          logger.warn("agy process did not exit after SIGINT cancellation; sending SIGTERM", {
            pid: child.pid,
          });
          this.signalProcessTree(child, "SIGTERM");
          setTimeout(() => {
            if (this.isProcessTreeAlive(child)) {
              logger.warn("agy process did not exit after SIGTERM; sending SIGKILL", {
                pid: child.pid,
              });
              this.signalProcessTree(child, "SIGKILL");
            }
          }, 1500);
        }
      }, 3000);
    }
    return true;
  }

  async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    if (this.transitionPromise) await this.transitionPromise;

    const active = this.currentTurnPromise;
    if (active) {
      active.cancelled = true;
      this.currentTurnPromise = null;
      active.reject(new Error("Session closed while turn was in progress"));
    }

    const child = this.child;
    if (child) {
      try {
        await this.terminateChild(child);
      } catch (err) {
        logger.error("Error during agy process cleanup", { error: (err as Error).message });
      }
    }
  }
}
