/**
 * test/unit 里命令路线共用的假端口。认领、评审、恢复、收尾四组单测都用它们，所以不并进
 * test/unit/claims/testing.ts 的假件：那边的假 Orca 端口满足基础端口就够了，这里按生产
 * 装配的形状补上终端扩展端口的三个方法和结算、查明的几个动词。
 *
 * 画面和采样是从 2026-11-28、29 两天在 Orca 1.4.280 上的实测记录里逐字抄下来的，原件在
 * .gov/issues/gt-20261127-role-command/evidence/ 下（phase0-probes.md 第三节、
 * command-launch-probe.json、command-route-lifecycle.md）。那个目录不入库，所以测试只读
 * 这个文件，不读证据文件。
 *
 * 假端口的行为照实测写，和真实 Orca 不一致的地方单测就发现不了：
 * - 挂在 gov 开的终端上、还在运行的派工，worker-stop 停不掉，调用以错误返回；
 * - 关掉终端，派工才结束，状态变成失败；之后 worker-stop 回 alreadySettled，
 *   worker-release 回 retained、external_terminal；
 * - 读已经退出的终端，status 是 exited，没有画面。
 */
import {
  TERMINAL_READ_LINES,
  TERMINAL_STATUS_READ_LINES,
} from '../../../src/services/command-launch.ts';
import {
  OrcaAdapterError,
  type TerminalCloseReceipt,
  type TerminalCreateReceipt,
  type TerminalReadReceipt,
  type WorkerListReceipt,
  type WorkerSettleReceipt,
  type WorkerShowReceipt,
  type WorkerStartReceipt,
} from '../../../src/adapters/orca.ts';
import type { OrcaFactsPort, OrcaPort, OrcaSettlementPort, OrcaTerminalPort } from '../../../src/services/ports.ts';
import { FakeOrca } from '../claims/testing.ts';

/**
 * command-launch-probe.json 的 readySamples：2026-11-28 开终端之后逐次读画面，每次记下离
 * 开终端多少秒、终端状态、画面来源、行数和末尾几行。第 0.3 秒是空的输出流，2.9 秒起是
 * 就绪的画面。末尾几行十次都一样，就是 READY_SCREEN。
 */
export interface ReadySample {
  readonly sec: number;
  readonly status: string;
  readonly source: string;
  readonly lineCount: number;
  readonly lastLines: readonly string[];
}

/** 就绪画面末尾几行：command-launch-probe.json 的 readySamples 每次采样记下的 lastLines。 */
export const READY_SCREEN: readonly string[] = [
  "❯",
  "────────────────────────────────────────────────────────────────────────────────────────────────────────────────────",
  "  [glm-5.4] │ gt-probe git:(gt-probe)",
  "  Context ░░░░░░░░░░ 0%",
  "  1 CLAUDE.md | 3 MCPs | 7 hooks",
  "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents",
];

export const READY_SAMPLES: readonly ReadySample[] = [
  { sec: 0.3, status: 'running', source: 'stream', lineCount: 0, lastLines: [] },
  { sec: 2.9, status: 'running', source: 'screen', lineCount: 11, lastLines: READY_SCREEN },
  { sec: 5.3, status: 'running', source: 'screen', lineCount: 11, lastLines: READY_SCREEN },
  { sec: 7.7, status: 'running', source: 'screen', lineCount: 11, lastLines: READY_SCREEN },
  { sec: 10, status: 'running', source: 'screen', lineCount: 11, lastLines: READY_SCREEN },
  { sec: 12.3, status: 'running', source: 'screen', lineCount: 10, lastLines: READY_SCREEN },
  { sec: 14.7, status: 'running', source: 'screen', lineCount: 10, lastLines: READY_SCREEN },
  { sec: 17.1, status: 'running', source: 'screen', lineCount: 10, lastLines: READY_SCREEN },
  { sec: 19.5, status: 'running', source: 'screen', lineCount: 10, lastLines: READY_SCREEN },
  { sec: 21.8, status: 'running', source: 'screen', lineCount: 10, lastLines: READY_SCREEN },
  { sec: 24.9, status: 'running', source: 'screen', lineCount: 10, lastLines: READY_SCREEN },
];

/**
 * 同一个就绪画面的另一次记录（phase0-probes.md 第三节）：只有那条横线短一些。判断就绪
 * 不看横线多长。
 */
export const READY_SCREEN_SHORT_RULE: readonly string[] = [
  "❯",
  "────────────────────────────────────────────────",
  "  [glm-5.4] │ gt-probe git:(gt-probe)",
  "  Context ░░░░░░░░░░ 0%",
  "  1 CLAUDE.md | 3 MCPs | 7 hooks",
  "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents",
];

/** 命令没有被执行：别名不存在。phase0-probes.md 第三节的原文。 */
export const NOT_EXECUTED_SCREEN: readonly string[] = [
  "➜  gt-probe no_such_alias_xyz --model glm-5.4",
  "zsh: command not found: no_such_alias_xyz",
  "➜  gt-probe git:(gt-probe)",
];

/** 停在安全确认上：工作区没有预置信任。phase0-probes.md 第三节的原文。 */
export const SAFETY_CHECK_SCREEN: readonly string[] = [
  "➜  ws-untrusted cglm --model glm-5.4 --effort low",
  "────────────────────────────────────────────────",
  " Accessing workspace:",
  " /private/tmp/gov-probe-phase0b/repo/ws-untrusted",
  " Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what's in this folder first.",
  " Claude Code'll be able to read, edit, and execute files here.",
  " Security guide",
  " ❯ No, exit",
];

/**
 * 登录 shell 启动时自己报的 command not found，2026-11-29 评审时在本机见到的一行。没找到的
 * 不是启动命令，等就绪时不能拿它判失败。
 */
export const UNRELATED_NOT_FOUND_LINE = 'zsh: command not found: pyenv';

/** 启动命令自己没有被执行的画面：没找到的词就是命令的第一个词（别名不存在）。 */
export function commandNotExecutedScreen(command: string): string[] {
  const word = command.trim().split(/\s+/)[0] ?? '';
  return [`➜  gt-probe ${command}`, `zsh: command not found: ${word}`, '➜  gt-probe git:(gt-probe)'];
}

export interface TerminalReadCall {
  readonly terminal: string;
  readonly limit: number | undefined;
}

type TerminalCreateInput = { readonly worktree: string; readonly title: string; readonly command: string };
type TerminalReadInput = { readonly terminal: string; readonly limit?: number | undefined };

/**
 * 可以往前拨的时钟。服务层按 Date.now() 算请求剩余时间，单测用它造「请求时间快用完了」：
 * 用例里写 t.mock.method(Date, 'now', () => clock.now)，再调 advance。
 */
export class FakeClock {
  now = 1_700_000_000_000;

  advance(ms: number): void {
    this.now += ms;
  }
}

/**
 * 三个终端动词的假实现，行为由用例摆放：
 * - screens：每次读画面依次返回其中一屏，用完后一直返回最后一屏；
 * - afterRead：每次读画面之后调用，用例借它在等就绪期间改库里的状态；
 * - createError、createHang、closeError、closeErrorNext：开终端报错、挂起，关终端报错；
 * - clock：设了之后，每次开终端、读画面、关终端把时钟往前拨 createMs、readMs、closeMs 毫秒。
 */
export class FakeTerminals {
  readonly createCalls: TerminalCreateInput[] = [];
  readonly readCalls: TerminalReadCall[] = [];
  readonly closeCalls: string[] = [];
  screens: Array<readonly string[]> = [[]];
  afterRead: ((call: number) => void | Promise<void>) | null = null;
  /** 每次读画面都抛出它。 */
  readErrorEvery: Error | null = null;
  /** 只在下一次读画面时抛出，之后照常返回画面。 */
  readErrorNext: Error | null = null;
  createError: Error | null = null;
  createHang = false;
  closeError: Error | null = null;
  /** 只在下一次关终端时抛出，之后照常关。 */
  closeErrorNext: Error | null = null;
  /** 设了之后，开终端一次让时钟前进这么多毫秒。 */
  clock: FakeClock | null = null;
  createMs = 0;
  /** 设了时钟时，读画面一次让时钟前进这么多毫秒。关终端之前读状态不算，那一次另算。 */
  readMs = 0;
  /** 设了时钟时，关终端之前读一次状态让时钟前进这么多毫秒。实测开终端、读状态的命令 0.2 到 0.4 秒返回。 */
  statusReadMs = 0;
  /** 设了时钟时，关终端一次让时钟前进这么多毫秒。实测关终端 2.4 到 2.6 秒。 */
  closeMs = 0;
  private readonly exitedHandles = new Set<string>();
  private nextHandle = 1;

  /** 关掉的终端算退出：之后读它的状态是 exited。 */
  markExited(handle: string): void {
    this.exitedHandles.add(handle);
  }

  isExited(handle: string): boolean {
    return this.exitedHandles.has(handle);
  }

  /** 等就绪的读画面：每次读 80 行。关终端之前读状态的那一次不算。 */
  get screenReads(): TerminalReadCall[] {
    return this.readCalls.filter((call) => call.limit === TERMINAL_READ_LINES);
  }

  /** 关终端之前读状态的那几次：每次读 5 行。 */
  get statusReads(): TerminalReadCall[] {
    return this.readCalls.filter((call) => call.limit === TERMINAL_STATUS_READ_LINES);
  }

  async terminalCreate(input: TerminalCreateInput): Promise<{ ok: true; raw: TerminalCreateReceipt }> {
    this.createCalls.push({ worktree: input.worktree, title: input.title, command: input.command });
    if (this.createError !== null) {
      throw this.createError;
    }
    if (this.createHang) {
      return new Promise<{ ok: true; raw: TerminalCreateReceipt }>(() => {});
    }
    this.clock?.advance(this.createMs);
    // 形状照 2026-11-28 探针记录的回执：result 里只有 terminal 一个键，句柄在 terminal.handle。
    const handle = `term-${this.nextHandle}`;
    this.nextHandle += 1;
    return { ok: true, raw: { handle, terminal: { handle } } };
  }

  async terminalRead(input: TerminalReadInput): Promise<{ ok: true; raw: TerminalReadReceipt }> {
    this.readCalls.push({ terminal: input.terminal, limit: input.limit ?? undefined });
    if (this.readErrorEvery !== null) {
      throw this.readErrorEvery;
    }
    const errorNext = this.readErrorNext;
    if (errorNext !== null) {
      this.readErrorNext = null;
      throw errorNext;
    }
    this.clock?.advance(input.limit === TERMINAL_READ_LINES ? this.readMs : this.statusReadMs);
    // 先定下这一次读到的画面，再调用钩子：钩子里改的状态影响的是下一次读。
    // 实测：已经退出的终端读不到画面，来源是输出流，状态是 exited。
    const raw: TerminalReadReceipt = this.exitedHandles.has(input.terminal)
      ? { terminal: { handle: input.terminal, tail: [], status: 'exited', source: 'stream', nextCursor: undefined } }
      : {
          terminal: {
            handle: input.terminal,
            tail: [...(this.screens[Math.min(this.readCalls.length, this.screens.length) - 1] ?? [])],
            status: 'running',
            source: 'screen',
            nextCursor: undefined,
          },
        };
    const { afterRead } = this;
    if (afterRead !== null) {
      await afterRead(this.readCalls.length);
    }
    return { ok: true, raw };
  }

  async terminalClose(terminal: string): Promise<{ ok: true; raw: TerminalCloseReceipt }> {
    this.closeCalls.push(terminal);
    if (this.closeError !== null) {
      throw this.closeError;
    }
    const errorNext = this.closeErrorNext;
    if (errorNext !== null) {
      this.closeErrorNext = null;
      throw errorNext;
    }
    this.exitedHandles.add(terminal);
    this.clock?.advance(this.closeMs);
    // 形状照 2026-11-29 实测的回执。
    return { ok: true, raw: { close: { handle: terminal, ptyKilled: true } } as TerminalCloseReceipt };
  }
}

/** 挂派工时传入 terminal 的那次调用。 */
export interface TerminalStartCall {
  readonly task: string;
  readonly worktree: string;
  readonly terminal: string;
  readonly retryOf?: string;
  readonly run?: string;
}

type WorkerStartInput = Parameters<OrcaPort['workerStart']>[0];

/** 满足终端扩展端口的假 Orca：在认领假件上补三个终端方法，挂派工时回执带上终端句柄。 */
export class TerminalOrca extends FakeOrca implements OrcaTerminalPort {
  readonly terminals = new FakeTerminals();
  readonly terminalStarts: TerminalStartCall[] = [];
  /** 本类的挂派工有没有把派工挂到终端上：挂上了就记下派工号，结算假件据此照实测表现。 */
  protected readonly startedOnTerminal = new Map<string, string>();

  terminalCreate(input: TerminalCreateInput): ReturnType<OrcaTerminalPort['terminalCreate']> {
    return this.terminals.terminalCreate(input);
  }

  terminalRead(input: TerminalReadInput): ReturnType<OrcaTerminalPort['terminalRead']> {
    return this.terminals.terminalRead(input);
  }

  terminalClose(terminal: string): ReturnType<OrcaTerminalPort['terminalClose']> {
    return this.terminals.terminalClose(terminal);
  }

  override async workerStart(input: WorkerStartInput): Promise<{ ok: true; raw: WorkerStartReceipt }> {
    if (input.terminal !== undefined) {
      this.terminalStarts.push({
        task: input.task,
        worktree: input.worktree,
        terminal: input.terminal,
        ...(input.retryOf !== undefined ? { retryOf: input.retryOf } : {}),
        ...(input.run !== undefined ? { run: input.run } : {}),
      });
    }
    const started = await super.workerStart({
      task: input.task,
      worktree: input.worktree,
      ...(input.agent !== undefined ? { agent: input.agent } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
      ...(input.terminal !== undefined ? { terminal: input.terminal } : {}),
      ...(input.retryOf !== undefined ? { retryOf: input.retryOf } : {}),
      ...(input.run !== undefined ? { run: input.run } : {}),
    });
    // 真实回执里 terminal 就是传入的那个终端（2026-11-28 探针记录的回执键）。
    if (input.terminal !== undefined && started.raw.state === 'ready') {
      this.startedOnTerminal.set(started.raw.dispatchId, input.terminal);
      return { ok: true, raw: { ...started.raw, terminal: input.terminal, terminalHandle: input.terminal } };
    }
    return started;
  }
}

/**
 * 派工和它挂着的 gov 开的终端之间的关系，以及停、释放的回执。几个带终端方法的假 Orca 共用，
 * 回执照 2026-11-29 的实测：
 * - 终端还开着时，对挂在它上面的派工 worker-stop 以错误返回，派工照常运行；
 * - 关掉终端，派工变成 failed、进程已退出（已经结算的派工不变）；之后 worker-stop 回
 *   alreadySettled，worker-release 回 retained、external_terminal；
 * - 没挂在 gov 开的终端上的派工沿用原来的假行为：停止回 stopped，释放回 released。
 */
export class ExternalDispatchSettlement {
  /** 派工号和它挂着的 gov 开的终端。 */
  readonly terminalsOf = new Map<string, string>();
  /** 派工在 workerShow 里的状态；没写的派工是 stopped。 */
  readonly states = new Map<string, string>();
  readonly stopCalls: string[] = [];
  readonly releaseCalls: string[] = [];
  /** 调用 worker-stop 时顺带执行，用例借它造「停派工期间状态变了」。 */
  onWorkerStop: ((dispatch: string) => void) | null = null;
  failNextRelease: Error | null = null;
  private readonly terminals: FakeTerminals;
  private readonly liveStates = new Set(['ready', 'running', 'pending', 'starting']);

  constructor(terminals: FakeTerminals) {
    this.terminals = terminals;
  }

  /** 记下一个派工挂在 gov 开的终端上：挂派工成功时自动记，用例造旧派工时也可以直接调。 */
  attach(dispatchId: string, terminal: string, state = 'ready'): void {
    this.terminalsOf.set(dispatchId, terminal);
    this.states.set(dispatchId, state);
  }

  /** 终端关掉之后调用：挂在它上面、还在运行的派工结束。 */
  settledByClose(terminal: string): void {
    for (const [dispatch, handle] of this.terminalsOf) {
      if (handle === terminal && this.liveStates.has(this.states.get(dispatch) ?? 'ready')) {
        this.states.set(dispatch, 'failed');
      }
    }
  }

  showState(dispatch: string): string {
    return this.states.get(dispatch) ?? 'stopped';
  }

  async workerStop(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.stopCalls.push(dispatch);
    this.onWorkerStop?.(dispatch);
    const terminal = this.terminalsOf.get(dispatch);
    if (terminal === undefined) {
      return { ok: true, raw: { dispatchId: dispatch, state: 'stopped', alreadySettled: false, processAction: 'none' } };
    }
    if (!this.terminals.isExited(terminal)) {
      // 实测回执：ok:false，state 是 stop_unknown，processAction 是 none，lastError 说明终端是外部的。
      throw new OrcaAdapterError(
        'E_ORCA_CALL_FAILED',
        'orchestration worker-stop: ok:false {"dispatchId":"' + dispatch + '","state":"stop_unknown","alreadySettled":false,' +
          '"processAction":"none","lastError":"The worker terminal is external; no terminal was closed."}',
        { verb: 'orchestration worker-stop', exitCode: 1, orcaErrorCode: 'unknown' },
      );
    }
    return { ok: true, raw: { dispatchId: dispatch, state: this.showState(dispatch), alreadySettled: true, processAction: 'none' } };
  }

  async workerRelease(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.releaseCalls.push(dispatch);
    if (this.failNextRelease !== null) {
      const error = this.failNextRelease;
      this.failNextRelease = null;
      throw error;
    }
    return this.terminalsOf.has(dispatch)
      ? { ok: true, raw: { dispatchId: dispatch, state: 'retained', reason: 'external_terminal', processAction: 'none' } }
      : { ok: true, raw: { dispatchId: dispatch, state: 'released', alreadySettled: false, processAction: 'none' } };
  }
}

/**
 * 恢复和收尾用的假 Orca：在终端假件上再补结算、查明动词。挂在 gov 开的终端上的派工，停和
 * 释放的回执照实测，见 ExternalDispatchSettlement。workerList 的清单和 workerShow 的状态
 * 可以摆放。
 */
export class TerminalSettlementOrca extends TerminalOrca implements OrcaSettlementPort, OrcaFactsPort {
  readonly workerAbandonCalls: string[] = [];
  /** 派工和终端的关系，以及停、释放的回执。 */
  readonly settlement = new ExternalDispatchSettlement(this.terminals);
  /** workerList 返回的派工；state 是它在清单里的状态。 */
  listedWorkers: Array<{ readonly dispatchId: string; readonly taskId: string; readonly state: string }> = [];

  get workerStopCalls(): string[] {
    return this.settlement.stopCalls;
  }

  get workerReleaseCalls(): string[] {
    return this.settlement.releaseCalls;
  }

  /** 派工在 workerShow 里的状态；没写的派工是 stopped。 */
  get workerStates(): Map<string, string> {
    return this.settlement.states;
  }

  get onWorkerStop(): ((dispatch: string) => void) | null {
    return this.settlement.onWorkerStop;
  }

  set onWorkerStop(hook: ((dispatch: string) => void) | null) {
    this.settlement.onWorkerStop = hook;
  }

  get failNextRelease(): Error | null {
    return this.settlement.failNextRelease;
  }

  set failNextRelease(error: Error | null) {
    this.settlement.failNextRelease = error;
  }

  /** 记下一个派工挂在 gov 开的终端上：挂派工成功时自动记，用例造旧派工时也可以直接调。 */
  attachToTerminal(dispatchId: string, terminal: string, state = 'ready'): void {
    this.settlement.attach(dispatchId, terminal, state);
  }

  override async workerStart(input: WorkerStartInput): Promise<{ ok: true; raw: WorkerStartReceipt }> {
    const started = await super.workerStart(input);
    if (input.terminal !== undefined && started.raw.state === 'ready') {
      this.attachToTerminal(started.raw.dispatchId, input.terminal);
    }
    return started;
  }

  override async terminalClose(terminal: string): Promise<{ ok: true; raw: TerminalCloseReceipt }> {
    const closed = await super.terminalClose(terminal);
    // 实测：关掉终端，挂在它上面、还在运行的派工变成 failed、进程已退出。
    this.settlement.settledByClose(terminal);
    return closed;
  }

  workerStop(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    return this.settlement.workerStop(dispatch);
  }

  async workerShow(dispatch: string): Promise<{ ok: true; raw: WorkerShowReceipt }> {
    return {
      ok: true,
      raw: {
        dispatch: { id: dispatch, taskId: '', status: 'stopped' },
        worker: { dispatchId: dispatch, state: this.settlement.showState(dispatch) },
      },
    };
  }

  async workerAbandon(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    this.workerAbandonCalls.push(dispatch);
    return { ok: true, raw: { dispatchId: dispatch, state: 'abandoned', alreadySettled: true, processAction: 'none' } };
  }

  workerRelease(dispatch: string): Promise<{ ok: true; raw: WorkerSettleReceipt }> {
    return this.settlement.workerRelease(dispatch);
  }

  async workerList(): Promise<{ ok: true; raw: WorkerListReceipt }> {
    return {
      ok: true,
      raw: {
        workers: this.listedWorkers.map((worker) => ({
          dispatchId: worker.dispatchId,
          taskId: worker.taskId,
          workerState: worker.state,
          dispatchStatus: worker.state,
        })),
      },
    };
  }

  async sendToDispatch(): Promise<{ ok: true; raw: never }> {
    throw new OrcaAdapterError('E_ORCA_CALL_FAILED', '本测试不应调用 sendToDispatch', { verb: 'send' });
  }

  async runUse(): Promise<{ ok: true; raw: never }> {
    throw new OrcaAdapterError('E_ORCA_CALL_FAILED', '本测试不应调用 runUse', { verb: 'run-use' });
  }

  async runCurrent(): Promise<{ ok: true; raw: never }> {
    throw new OrcaAdapterError('E_ORCA_CALL_FAILED', '本测试不应调用 runCurrent', { verb: 'run-current' });
  }
}

/**
 * 把对象上指定名字的方法包一层，调用时先往 log 里记一行「名字: 第一个参数」。用来断言
 * 不同假端口之间的先后，例如关终端排在销毁容器之前。
 */
export function recordCalls<T extends object>(target: T, names: readonly string[], log: string[]): T {
  return new Proxy(target, {
    get(obj, property, receiver) {
      const value = Reflect.get(obj, property, receiver) as unknown;
      if (typeof value !== 'function' || typeof property !== 'string' || !names.includes(property)) {
        return value;
      }
      return function (this: unknown, ...args: unknown[]): unknown {
        log.push(`${property}:${String(args[0])}`);
        return (value as (this: unknown, ...callArgs: unknown[]) => unknown).apply(obj, args);
      };
    },
  });
}

/** 假端口调用时抛的确定失败，形状照适配层的 OrcaAdapterError。 */
export function orcaCallFailed(verb: string, message: string): OrcaAdapterError {
  return new OrcaAdapterError('E_ORCA_CALL_FAILED', message, { verb, exitCode: 1 });
}

/** 假端口调用时抛的「进程被超时杀死」，结果不确定。 */
export function orcaExecTimeout(verb: string, message: string): OrcaAdapterError {
  return new OrcaAdapterError('E_ORCA_CALL_FAILED', message, { verb, exitCode: 'TIMEOUT' });
}

/**
 * 评审者挂派工被 Orca 拒绝的回执形状：适配层抛 E_ORCA_CALL_FAILED，上游错误码是
 * task_not_startable（2026-11-29 集成用例②实测）。
 */
export function orcaTaskNotStartable(task: string): OrcaAdapterError {
  return new OrcaAdapterError(
    'E_ORCA_CALL_FAILED',
    `Orca 调用失败 (orchestration worker-start): ok:false {"error":{"code":"task_not_startable","message":"Task ${task} is dispatched; only a ready Task can start"}}`,
    { verb: 'orchestration worker-start', exitCode: 1, orcaErrorCode: 'task_not_startable' },
  );
}
