/**
 * 命令路线（任务书角色写了 command）：gov 在角色的工作区里开一个终端，把命令敲进去，
 * 等 agent 就绪，再把派工挂到这个终端上。开终端和等就绪写在这里，认领、建评审会话、
 * 恢复重派几处启动点共用；把派工挂上去和各自的失败处置仍在启动点里。
 *
 * 这条路不经过 Orca 启动 agent，所以不核对安装名单，命令起不起来靠等就绪来判。
 * 就绪只读终端画面：Claude Code 起来后空闲等待的 30 秒里，orca agent list 里一直没有
 * 它（2026-11-28 实测，Orca 1.4.280），列表不能用来判断就绪。
 *
 * Orca 把 gov 开的终端看成外部的。挂在它上面、还在运行的派工，worker-stop 停不掉，Orca 回
 * 结果不确定，执行者照常运行；关掉终端，派工才结束，状态变成失败、进程已退出；之后
 * worker-stop 回 alreadySettled，worker-release 回 retained、原因是 external_terminal
 * （2026-11-29 实测，Orca 1.4.280）。所以结束这种派工的顺序是：关终端，再停派工，再释放派工。
 *
 * 本模块与 services/ 全目录一样禁止 import node:child_process：终端动作全部经注入端口。
 */
import type { DatabaseSync } from 'node:sqlite';
import { GovError, type GovErrorCode } from '../domain/errors.ts';
import { ROLE_LABEL, type AgentRoleKind } from '../domain/task-spec.ts';
import {
  asTerminalPort,
  isUncertainOutcome,
  type OrcaPort,
  type OrcaTerminalPort,
  type TrustProvision,
} from './ports.ts';
import type { StepLedger } from './workspaces.ts';
import { errorMessage, withStepTimeout } from './submissions.ts';

/** 等就绪的时限上限，方案定的数。实测开终端后 1.4 到 2.9 秒就能判定就绪。 */
export const COMMAND_READY_TIMEOUT_MS = 60_000;

/**
 * 宿主对单个请求的处理上限，和 src/server.ts 的 REQUEST_TIMEOUT_MS 是同一个数，改一处要
 * 同时改另一处。超过它，宿主已经回了 E_TIMEOUT，服务这边之后做完的结果会被丢掉：认领
 * 若在这之后才变成 DISPATCHED，执行者令牌就没人拿得到，执行者却在运行。所以命令路线里
 * 「做完了才算数」的两步，等就绪和把派工挂上去，必须在上限之前结束，来不及就在进程内
 * 按失败处理。
 */
export const REQUEST_BUDGET_MS = 30_000;

/**
 * 等就绪最迟什么时候要判定出来，之后要留给挂派工的时间。依据是 2026-11-29 在 Orca 1.4.280
 * 上的六次实测：挂派工命令 8.3 到 8.8 秒返回（evidence/command-route-lifecycle.md 第二节
 * 四次，再派和评审两个探针各一次），最慢一次 8791 毫秒。13 秒是它的 1.5 倍向下取整
 * （8791 × 1.5 = 13.2 秒），由协调者定。
 */
export const ATTACH_RESERVE_MS = 13_000;

/**
 * 开终端要留的时间。实测命令 0.2 到 0.4 秒返回（同一份记录，加换发和再派两个探针），
 * 取 1 秒是留余量。
 */
export const TERMINAL_CREATE_BUDGET_MS = 1_000;

/**
 * 等就绪至少要留的时间。依据是 2026-11-29 在 Orca 1.4.280 上的实测：正常启动最慢的一次
 * 2.9 秒判定就绪（多数是 1.3 到 1.7 秒），另有一次超过 6.4 秒还没有就绪，原因没有查清。
 * 取 5 秒：比最慢的一次正常启动多 2 秒，读画面 1 秒一次，也留得出几次读。留给等待的时间
 * 比 5 秒还短时不开终端，按请求时间不够处理，免得报出来的超时把账算在命令头上。
 */
export const MIN_READY_WAIT_MS = 5_000;

/**
 * 开终端加等就绪至少要占的请求时间，要放得进「等就绪的最晚时刻」之前，见
 * commandReadyDeadlineMs。开终端之前剩下的比它还短就不开。
 */
export const MIN_TIME_TO_READY_MS = TERMINAL_CREATE_BUDGET_MS + MIN_READY_WAIT_MS;

/** 从开终端到挂上派工，请求至少还要剩这么多时间：上面两项加挂派工的预留。 */
export const MIN_LAUNCH_TIME_MS = MIN_TIME_TO_READY_MS + ATTACH_RESERVE_MS;

/** 两次读画面之间的间隔。时限很短时按比例缩短，时限本身不受影响。 */
const READY_POLL_MS = 1_000;

/** 每次读多少行。取 2026-11-28 探针用的数：就绪画面 10 到 11 行，状态栏在末尾。 */
export const TERMINAL_READ_LINES = 80;

/**
 * 关终端之前读一次终端状态时读多少行。实测在 Orca 1.4.280 上，运行中的终端回 status
 * running、source screen，关掉之后回 status exited、source stream。
 */
export const TERMINAL_STATUS_READ_LINES = 5;

/** 失败时记下的画面行数上限，每行另截到 TERMINAL_LINE_CHARS 个字符。 */
const SCREEN_TAIL_LINES = 8;
const TERMINAL_LINE_CHARS = 160;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function secondsOf(ms: number): string {
  return ms % 1000 === 0 ? String(ms / 1000) : (ms / 1000).toFixed(1);
}

// ---------------------------------------------------------------------------
// 请求剩余时间
// ---------------------------------------------------------------------------

/** 等就绪的时限取配置的值；没有配置、或者配置的不是正数时用 COMMAND_READY_TIMEOUT_MS。 */
export function resolveReadyTimeoutMs(configured: number | undefined): number {
  return configured !== undefined && Number.isFinite(configured) && configured > 0 ? configured : COMMAND_READY_TIMEOUT_MS;
}

/**
 * 请求剩余时间按哪个上限算，取配置的值；没有配置、或者配置的不是正数时用 REQUEST_BUDGET_MS。
 * 不经宿主、直接调用服务的调用方（例如集成测试）不受宿主 30 秒上限约束，可以给一个大的数。
 */
export function resolveRequestBudgetMs(configured: number | undefined): number {
  return configured !== undefined && Number.isFinite(configured) && configured > 0 ? configured : REQUEST_BUDGET_MS;
}

/**
 * 就绪最迟要在哪个时刻判定出来：请求开始的时刻加请求上限，再减去挂派工的预留。之后
 * 的时间留给把派工挂上去。它是绝对时刻，中途做了别的事（等 Orca、嵌套的认领）占用的
 * 时间自然算在里面。
 */
export function commandReadyDeadlineMs(requestStartedAt: number, requestBudgetMs: number): number {
  return requestStartedAt + requestBudgetMs - ATTACH_RESERVE_MS;
}

/**
 * 把派工挂到终端上这一步能不能做、时限多长。请求剩余时间少于挂派工的预留时不挂：这时
 * 去挂，做完多半在宿主回超时之后，执行者起来了而令牌没人拿得到。时限取步骤时限和请求
 * 剩余时间里小的那个。
 */
export function attachBudget(
  readyDeadlineMs: number,
  stepTimeoutMs: number,
): { readonly ok: true; readonly stepTimeoutMs: number } | { readonly ok: false; readonly message: string } {
  const remainingMs = readyDeadlineMs + ATTACH_RESERVE_MS - Date.now();
  if (remainingMs < ATTACH_RESERVE_MS) {
    return {
      ok: false,
      message: `请求剩余时间不够，没有挂派工：就绪之后本次请求只剩 ${secondsOf(Math.max(remainingMs, 0))} 秒，少于挂派工的预留 ${ATTACH_RESERVE_MS / 1000} 秒。这不是启动命令的问题，不计入启动尝试次数`,
    };
  }
  return { ok: true, stepTimeoutMs: Math.min(stepTimeoutMs, remainingMs) };
}

// ---------------------------------------------------------------------------
// 判断就绪
// ---------------------------------------------------------------------------

/** 读到的终端画面经 classifyTerminalScreen 判出的结果。 */
export type TerminalScreenVerdict =
  | { readonly kind: 'ready' }
  | { readonly kind: 'command_not_executed'; readonly word: string }
  | { readonly kind: 'safety_check' }
  | { readonly kind: 'undetermined' };

const CSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const OSC_PATTERN = /\x1b\][^\x07]*\x07/g;

function plainLineOf(line: string): string {
  return line.replace(CSI_PATTERN, '').replace(OSC_PATTERN, '').trim();
}

/**
 * 一行「command not found」里没找到的那个词。zsh 写「command not found: 词」，bash 写
 * 「词: command not found」。这一行不是说命令找不到时返回 null。
 */
export function notFoundWordOf(line: string): string | null {
  const plain = plainLineOf(line);
  if (!/command not found/i.test(plain)) {
    return null;
  }
  return /command not found:\s*(\S+)/i.exec(plain)?.[1] ?? /(\S+): command not found/i.exec(plain)?.[1] ?? null;
}

/**
 * 只读画面判断终端里的 agent 起来了没有。依据是 2026-11-28 在 Orca 1.4.280 上录到的三种
 * 画面（.gov/issues/gt-20261127-role-command/evidence/phase0-probes.md 第三节）：
 * - 画面里有「command not found」，而且没找到的词是启动命令里的一个词，或者比其中某个词少了
 *   第一个字符：启动命令没有被执行，带上那个词。启动命令按空白切开的每一个词都算，不只第一个：
 *   第一个词是 exec、command、time 这类 shell 内置命令时，真正缺的是后面的命令。逐行判断：
 *   登录 shell 启动时自己也会报别的命令找不到，这种行不算，也不挡后面的行。
 * - 停在安全确认上：「Accessing workspace:」或「Quick safety check」。
 * - 就绪：状态栏里有模型名「[glm-5.4] │ …」和用量「Context ░░░░░░░░░░ 0%」。就绪画面的
 *   行数会在 10 和 11 之间变，所以认这两行，不数行数。
 * 三种都不是时返回 undetermined，调用方接着等。
 */
export function classifyTerminalScreen(lines: readonly string[], command: string): TerminalScreenVerdict {
  const plain = lines.map(plainLineOf);
  const launchWord = plain
    .flatMap((line) => {
      const word = notFoundWordOf(line);
      return word !== null && isLaunchCommandWord(word, command) ? [word] : [];
    })
    .at(0);
  if (launchWord !== undefined) {
    return { kind: 'command_not_executed', word: launchWord };
  }
  if (plain.some((line) => line.includes('Accessing workspace:') || line.includes('Quick safety check'))) {
    return { kind: 'safety_check' };
  }
  const hasModelBadge = plain.some((line) => /^\[[^\]]+\]\s*│/.test(line));
  const hasContextGauge = plain.some((line) => /Context\s+[░▒█]+\s*\d+%/.test(line));
  return hasModelBadge && hasContextGauge ? { kind: 'ready' } : { kind: 'undetermined' };
}

/** 启动命令按空白切开的各个词，第一个是别名或者程序名。 */
export function commandWords(command: string): readonly string[] {
  return command.trim().split(/\s+/).filter((word) => word.length > 0);
}

/** 启动命令的第一个词，也就是别名或者程序名。 */
export function firstWordOf(command: string): string {
  return commandWords(command)[0] ?? '';
}

/** 没找到的词对应启动命令里的哪个词。position 从 1 数。 */
export interface LaunchWordMatch {
  readonly word: string;
  readonly position: number;
  /** 为真表示没找到的词比启动命令里的这个词少了第一个字符。 */
  readonly firstCharEaten: boolean;
}

/**
 * 没找到的词对应启动命令里的哪个词：原样等于其中一个词，或者等于其中一个词去掉第一个字符
 * 的形态。哪一个都不是时返回 null。少第一个字符是新开的 shell 停在启动提示上、等人按键时出
 * 的事：Orca 敲进去的第一个字符被那个提示吃掉，ckim 变成 kim。只有一个字符的词不认去掉
 * 第一个字符的形态。
 */
export function launchWordOf(word: string, command: string): LaunchWordMatch | null {
  const words = commandWords(command);
  const exact = words.indexOf(word);
  if (exact >= 0) {
    return { word, position: exact + 1, firstCharEaten: false };
  }
  const eaten = words.findIndex((candidate) => candidate.length > 1 && candidate.slice(1) === word);
  return eaten >= 0 ? { word: words[eaten] ?? word, position: eaten + 1, firstCharEaten: true } : null;
}

/** 没找到的词是不是启动命令里的词，或者是其中某个词少了第一个字符。 */
export function isLaunchCommandWord(word: string, command: string): boolean {
  return launchWordOf(word, command) !== null;
}

// ---------------------------------------------------------------------------
// 步骤账本里查终端
// ---------------------------------------------------------------------------

/**
 * 命令路线在步骤账本里的步骤名。关终端有两个步骤名：启动失败时用的是 terminal-close，
 * 恢复面结算派工之前关终端用的是 terminal-cleanup。前一张单可能以结果不确定收场，恢复面
 * 再来关时必须能重新开单，所以名字不同。恢复面按这四个名字把操作归到 claim-terminal 一类。
 */
export const COMMAND_LAUNCH_STAGES = {
  terminalCreate: 'terminal-create',
  agentReady: 'agent-ready',
  terminalClose: 'terminal-close',
  terminalCleanup: 'terminal-cleanup',
} as const;

/**
 * 认领用命令路线开过的终端：句柄取自 terminal-create 一步确认时的回执。没有这一步，或者
 * 这一步没有确认，返回 null。closed 表示账本里记着它已经关掉。首跑和续跑的键都认。
 */
export interface ClaimCommandTerminal {
  readonly handle: string;
  readonly closed: boolean;
}

/**
 * 步骤账本里键以 requestIdPrefix 开头、已经确认的那些单，确认时记下的 refs，新的在前。
 * 回执损坏的行跳过。
 */
export function confirmedLedgerRefs(db: DatabaseSync, requestIdPrefix: string): Record<string, unknown>[] {
  return db
    .prepare('SELECT receipt_json FROM operations WHERE substr(request_id, 1, ?) = ? AND status = ? ORDER BY rowid DESC')
    .all(requestIdPrefix.length, requestIdPrefix, 'CONFIRMED')
    .flatMap((row) => {
      try {
        const refs = (JSON.parse(String(row.receipt_json)) as { body?: { refs?: unknown } }).body?.refs;
        return refs !== null && typeof refs === 'object' && !Array.isArray(refs) ? [refs as Record<string, unknown>] : [];
      } catch {
        return [];
      }
    });
}

export function claimCommandTerminal(db: DatabaseSync, claimId: string): ClaimCommandTerminal | null {
  const opened = confirmedLedgerRefs(db, `claim:${claimId}:${COMMAND_LAUNCH_STAGES.terminalCreate}`).find(
    (refs) => typeof refs['terminal'] === 'string',
  );
  const handle = opened?.['terminal'];
  if (typeof handle !== 'string') {
    return null;
  }
  const closed = confirmedLedgerRefs(db, `claim:${claimId}:terminal-`).some(
    (refs) => refs['terminal'] === handle && refs['closed'] === true,
  );
  return { handle, closed };
}

/**
 * 评审会话用命令路线建起来时，review_created 事件里记下的终端句柄（launchTerminal）；不是
 * 时返回 null。按任务号和 reviewId 在 review_created 事件里找：每次读的是这个任务的事件，
 * 不是全部。事件类型在这里写字面量：reviews.ts 要用本模块，反过来 import 会成环。
 */
export function reviewCommandTerminal(db: DatabaseSync, taskId: string, reviewId: string): string | null {
  const handles = db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'review_created' ORDER BY seq ASC")
    .all(taskId)
    .flatMap((row) => {
      const payload = reviewCreatedPayload(String(row.payload_json));
      return payload !== null && payload.reviewId === reviewId && typeof payload.launchTerminal === 'string'
        ? [payload.launchTerminal]
        : [];
    });
  return handles.at(-1) ?? null;
}

/** gov 开的终端属于谁：一个认领，或者一次评审。 */
export type CommandTerminalOwner =
  | { readonly kind: 'claim'; readonly claimId: string }
  | { readonly kind: 'review'; readonly reviewId: string };

/**
 * 一个派工挂的终端是不是 gov 用命令路线开的，是就给出句柄和它属于哪个认领或评审。认领的
 * 派工看步骤账本，评审的派工看这个任务的 review_created 事件；不是时返回 null。终端已经
 * 关掉的也照样给出：结束这种派工的顺序是先关终端，调用方要知道去关哪一个。
 */
export function commandTerminalOfDispatch(
  db: DatabaseSync,
  taskId: string,
  dispatchId: string,
): { readonly handle: string; readonly owner: CommandTerminalOwner } | null {
  const claim = db.prepare('SELECT claim_id FROM claims WHERE dispatch_id = ?').get(dispatchId);
  if (claim !== undefined) {
    const terminal = claimCommandTerminal(db, String(claim.claim_id));
    return terminal === null ? null : { handle: terminal.handle, owner: { kind: 'claim', claimId: String(claim.claim_id) } };
  }
  const launched = db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'review_created' ORDER BY seq ASC")
    .all(taskId)
    .flatMap((row) => {
      const payload = reviewCreatedPayload(String(row.payload_json));
      return payload !== null &&
        payload.dispatchId === dispatchId &&
        typeof payload.launchTerminal === 'string' &&
        typeof payload.reviewId === 'string'
        ? [{ handle: payload.launchTerminal, owner: { kind: 'review', reviewId: payload.reviewId } as CommandTerminalOwner }]
        : [];
    });
  return launched.at(-1) ?? null;
}

interface ReviewCreatedPayload {
  readonly reviewId: unknown;
  readonly dispatchId: unknown;
  readonly launchTerminal: unknown;
}

/** review_created 事件的载荷；不是合法的 JSON 时返回 null。 */
function reviewCreatedPayload(payloadJson: string): ReviewCreatedPayload | null {
  try {
    return JSON.parse(payloadJson) as ReviewCreatedPayload;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 释放回执
// ---------------------------------------------------------------------------

/**
 * 释放派工的回执可不可以当作完成。可以的四种：released、already_released；retained 加
 * external_terminal，挂在 gov 开的终端上的派工都是这一种，执行者正常做完回报的也是；
 * retained 加 ownership_transferred，终端的归属已经转给了后续派工，这是 Orca 的最终答复
 * （都是 2026-11-29 实测）。别的回执不算完成，返回原因，由调用方记失败。
 */
export function unusableReleaseReason(receipt: {
  readonly state: string;
  readonly reason?: string | undefined;
}): string | null {
  if (receipt.state === 'released' || receipt.state === 'already_released') {
    return null;
  }
  if (receipt.state === 'retained' && (receipt.reason === 'external_terminal' || receipt.reason === 'ownership_transferred')) {
    return null;
  }
  return `释放回执是 ${receipt.state}${receipt.reason === undefined ? '' : `、${receipt.reason}`}，不是 released、already_released，也不是 retained 加 external_terminal 或 ownership_transferred`;
}

// ---------------------------------------------------------------------------
// 开终端并等就绪
// ---------------------------------------------------------------------------

/** 终端标题：出了问题，人在 Orca 里按它找终端。只用 ASCII，不依赖 Orca 怎样处理别的字符。 */
export function commandTerminalTitle(kind: AgentRoleKind, taskId: string): string {
  return `gov ${kind} ${taskId}`;
}

/**
 * 命令路线要用的终端端口。装配进来的 Orca 端口没有终端那三个方法时抛错。启动点在创建
 * 任何资源之前调用它，所以这时什么都还没建。
 */
export function requireTerminalPort(orca: OrcaPort, kind: AgentRoleKind): OrcaTerminalPort {
  const port = asTerminalPort(orca);
  if (port === null) {
    throw new GovError(
      'E_RUNTIME_UNSUPPORTED',
      `${ROLE_LABEL[kind]}角色写了启动命令，但装配进来的 Orca 端口没有开终端、读画面、关终端的方法，不能走命令路线`,
    );
  }
  return port;
}

/**
 * 「停在了安全确认上」时附在错误信息里的一句话，告诉人信任预置写到了哪个文件。默认的信任
 * 预置和命令起的 Claude Code 读的如果不是同一个配置文件，预置了也等于没有预置，例如别名
 * 设置了别的 CLAUDE_CONFIG_DIR。注入的信任预置不说自己写哪个文件时，照实说不知道。
 */
export function trustProvisionNote(provision: Pick<TrustProvision, 'configFile'>): string {
  const configFile = provision.configFile === undefined ? null : provision.configFile();
  const where =
    configFile === null
      ? '信任预置用的是调用方注入的实现，gov 不知道它写到了哪个文件'
      : `gov 把这个工作区的信任预置写到了 ${configFile}`;
  return `${where}。请核对它和启动命令起的 Claude Code 读的配置文件是不是同一个，别名如果设置了别的 CLAUDE_CONFIG_DIR，读的就不是这一个`;
}

export interface CommandTerminal {
  readonly handle: string;
  /**
   * 关掉这个终端，结果记进步骤账本的 terminal-close 一步。没关掉时返回 ok:false，终端
   * 可能还开着：调用方这时不能回滚，工作区还在被这个终端使用。终端已经退出时也算关掉。
   */
  close(reason: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }>;
}

interface TerminalCloserDeps {
  readonly ledger: StepLedger;
  readonly orca: Pick<OrcaTerminalPort, 'terminalClose' | 'terminalRead'>;
  readonly stepTimeoutMs: number;
}

/** 终端此刻的状态；读不到时返回 undefined。 */
async function terminalStatusOf(
  orca: Pick<OrcaTerminalPort, 'terminalRead'>,
  handle: string,
  stepTimeoutMs: number,
): Promise<string | undefined> {
  const read = await withStepTimeout(
    orca.terminalRead({ terminal: handle, limit: TERMINAL_STATUS_READ_LINES }),
    stepTimeoutMs,
    'terminal_read_status',
  );
  return read.raw.terminal.status;
}

/**
 * 关掉一个 gov 开的终端，返回这次是不是真的关了。终端已经退出时不再关。实测对已经退出的
 * 终端再关一次 Orca 也回成功，先读一次状态是为了知道终端是被谁关掉的，记事件时用。状态
 * 读不出来就照常去关，关的结果才是这一步的结果。
 */
export async function closeGovTerminal(
  orca: Pick<OrcaTerminalPort, 'terminalClose' | 'terminalRead'>,
  handle: string,
  stepTimeoutMs: number,
): Promise<boolean> {
  try {
    if ((await terminalStatusOf(orca, handle, stepTimeoutMs)) === 'exited') {
      return false;
    }
  } catch {
    // 读不到状态不算关不掉，接着关。
  }
  await withStepTimeout(orca.terminalClose(handle), stepTimeoutMs, 'terminal_close');
  return true;
}

/**
 * 关掉一个 gov 开的终端并把结果记进步骤账本。没关掉时记成结果不确定，不记成失败：终端
 * 这时可能还开着，要留一张可以恢复处置的单，人关掉它之后能接着标记失败、回收认领的资源。
 * 返回 null 表示终端已经不在了，否则是没关掉的原因。
 */
async function closeAndRecord(
  deps: TerminalCloserDeps,
  stage: string,
  refs: Record<string, unknown>,
  handle: string,
): Promise<string | null> {
  const op = deps.ledger.begin(stage, { ...refs, terminal: handle });
  let closedNow = true;
  try {
    closedNow = await closeGovTerminal(deps.orca, handle, deps.stepTimeoutMs);
  } catch (err) {
    const message = errorMessage(err);
    deps.ledger.uncertain(op, stage, message);
    return message;
  }
  deps.ledger.confirm(op, stage, { ...refs, terminal: handle, closed: true, ...(closedNow ? {} : { alreadyExited: true }) });
  return null;
}

/**
 * 恢复面结算派工之前关掉认领的命令终端，结果记在 terminal-cleanup 一步。账本里记着已经
 * 关掉，或者这个认领没有走命令路线时什么也不做。返回 null 表示终端已经不在了，否则是没
 * 关掉的原因；没关掉的那一单是结果不确定。
 */
export async function closeClaimCommandTerminal(
  deps: TerminalCloserDeps & { readonly db: DatabaseSync },
  claimId: string,
): Promise<string | null> {
  const terminal = claimCommandTerminal(deps.db, claimId);
  if (terminal === null || terminal.closed) {
    return null;
  }
  return closeAndRecord(deps, COMMAND_LAUNCH_STAGES.terminalCleanup, { claimId }, terminal.handle);
}

export type CommandLaunchStage = 'request_budget' | 'terminal_create' | 'agent_ready';

/**
 * 开了终端、等到最后也没有就绪，而等待的时间比配置的时限短。等待的时间是到等就绪的最晚时刻
 * 剩下的那一段。生产里请求上限 30 秒、配置的时限 60 秒，后半个条件对每一次等就绪超时都成立，
 * 所以这里的事实只是「这次等了多久」，不说明超时是哪一种原因。
 */
export interface TruncatedReadyWait {
  /** 这次实际等了的毫秒数。 */
  readonly waitedMs: number;
  /** 配置的等就绪时限，毫秒。 */
  readonly configuredMs: number;
  /** 开终端之前，本次请求已经用掉的毫秒数。 */
  readonly beforeOpenMs: number;
}

export type OpenCommandTerminalFailure = {
  readonly ok: false;
  /** 为 true 表示不能回滚：外部结局不确定，或者终端没能关掉。 */
  readonly uncertain: boolean;
  /** 为 true 表示失败是因为请求剩余时间不够，不是启动命令的问题，不计入启动尝试次数。 */
  readonly budget: boolean;
  readonly stage: CommandLaunchStage;
  readonly code: GovErrorCode;
  readonly message: string;
  /**
   * 开了终端、等待的时间比配置的时限短、最后没有等到就绪时不是 null。这种失败仍然算一次启动
   * 尝试（防止无限重试）。错误信息只报数：请求上限、开终端之前用掉的时间、这次等了多久、配置
   * 的时限。尝试的事件里记下等待的时间和开终端之前用掉的时间，重试耗尽的通知和错误里只列出
   * 每一次各等了多久，不断言原因。别的失败是 null。
   */
  readonly truncatedWait: TruncatedReadyWait | null;
};

export type OpenCommandTerminalResult = { readonly ok: true; readonly terminal: CommandTerminal } | OpenCommandTerminalFailure;

/** claim_worker_start 事件里，等到最后没有就绪而等待时间比配置的时限短的尝试才带的四个键。 */
export interface TruncatedWaitEventFields {
  readonly readyWaitTruncated: true;
  readonly readyWaitMs: number;
  readonly readyTimeoutMs: number;
  readonly beforeOpenMs: number;
}

/**
 * 启动失败里要随 claim_worker_start 事件记下的、等待的时间和开终端之前用掉的时间。不是这种
 * 失败时是空对象，事件里不带这四个键。
 */
export function truncatedWaitEventFields(failure: OpenCommandTerminalFailure): Partial<TruncatedWaitEventFields> {
  return failure.truncatedWait === null
    ? {}
    : {
        readyWaitTruncated: true,
        readyWaitMs: failure.truncatedWait.waitedMs,
        readyTimeoutMs: failure.truncatedWait.configuredMs,
        beforeOpenMs: failure.truncatedWait.beforeOpenMs,
      };
}

/** 事件载荷里的一个数；不是有限的数时记 0，不让一条坏事件把汇总变成 NaN。 */
function finiteNumberOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * 这个任务的启动尝试里，等到最后没有就绪而等待时间比配置的时限短的几次，按先后排。读的是
 * claim_worker_start 事件里由 truncatedWaitEventFields 记下的键。
 */
export function truncatedReadyWaits(db: DatabaseSync, taskId: string): readonly TruncatedReadyWait[] {
  return db
    .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'claim_worker_start' ORDER BY seq ASC")
    .all(taskId)
    .flatMap((row) => {
      try {
        const payload = JSON.parse(String(row.payload_json)) as Record<string, unknown>;
        return payload['readyWaitTruncated'] === true
          ? [
              {
                waitedMs: finiteNumberOf(payload['readyWaitMs']),
                configuredMs: finiteNumberOf(payload['readyTimeoutMs']),
                beforeOpenMs: finiteNumberOf(payload['beforeOpenMs']),
              },
            ]
          : [];
      } catch {
        return [];
      }
    });
}

/**
 * 把那几次各等了多久列成一句，给重试耗尽的通知和错误信息用。只列时间，不断言原因：生产里每一次
 * 等就绪超时都属于这一种，其中也有命令真的起不来、或者界面认不出的那一种。一次都没有时返回 null。
 */
export function describeTruncatedReadyWaits(waits: readonly TruncatedReadyWait[]): string | null {
  if (waits.length === 0) {
    return null;
  }
  return `其中 ${waits.length} 次等就绪各等了 ${waits.map((wait) => `${secondsOf(wait.waitedMs)} 秒`).join('、')}`;
}

export interface CommandTerminalDeps {
  readonly orca: OrcaTerminalPort;
  readonly ledger: StepLedger;
  /** 单个外部步骤的时限：开终端、每次读画面、关终端各算一步。 */
  readonly stepTimeoutMs: number;
  /** 等就绪的时限上限，由调用方用 resolveReadyTimeoutMs 算好。 */
  readonly readyTimeoutMs: number;
  /** 就绪最迟要在哪个时刻判定出来，由调用方用 commandReadyDeadlineMs 算好。 */
  readonly readyDeadlineMs: number;
  /** 请求开始的时刻。超时的信息里要报开终端之前用掉了多少请求时间。 */
  readonly requestStartedAt: number;
}

export interface OpenCommandTerminalInput {
  /** 工作区选择器，和 --agent 路线交给 worker-start 的是同一个。 */
  readonly worktree: string;
  /** 任务书写的命令，原样交给终端。 */
  readonly command: string;
  readonly title: string;
  /** 「停在了安全确认上」时附在错误信息里的那句话，见 trustProvisionNote。 */
  readonly trustNote: string;
  /** 随账本一并记下的引用：任务号、尝试序号这类只有调用方知道的事实。 */
  readonly refs: Record<string, unknown>;
}

interface ScreenRead {
  readonly verdict: TerminalScreenVerdict;
  readonly tail: readonly string[];
  readonly lastError: string | null;
  /** 等待期间终端里出现过的、和启动命令无关的 command not found，原行去掉控制序列和首尾空白。 */
  readonly unrelatedNotFound: readonly string[];
}

function errorCode(err: unknown): GovErrorCode {
  return err instanceof GovError ? err.code : 'E_CLAIM_PREP_FAILED';
}

function screenTailOf(lines: readonly string[]): string[] {
  return lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-SCREEN_TAIL_LINES)
    .map((line) => (line.length > TERMINAL_LINE_CHARS ? `${line.slice(0, TERMINAL_LINE_CHARS)}…` : line));
}

/**
 * 等到画面能判定为止，最晚到 waitMs 毫秒之后。读画面只读，一次读失败说明不了 agent 起没起，
 * 所以记下原因接着等到时限；时限到了还判不出，按超时交给调用方。画面里没找到的不是启动
 * 命令的 command not found 记下那一行接着等：那是登录 shell 启动时自己报的，不挡后面的行，
 * 启动命令自己的那一行照常会认出来。
 */
async function waitForReady(deps: CommandTerminalDeps, handle: string, waitMs: number, command: string): Promise<ScreenRead> {
  const pollMs = Math.min(READY_POLL_MS, Math.max(1, Math.floor(waitMs / 10)));
  const deadline = Date.now() + waitMs;
  let tail: string[] = [];
  let lastError: string | null = null;
  const unrelatedNotFound: string[] = [];
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    try {
      const read = await withStepTimeout(
        deps.orca.terminalRead({ terminal: handle, limit: TERMINAL_READ_LINES }),
        Math.min(deps.stepTimeoutMs, remaining),
        'terminal_read',
      );
      tail = [...read.raw.terminal.tail];
      lastError = null;
      for (const line of tail) {
        const word = notFoundWordOf(line);
        if (word !== null && !isLaunchCommandWord(word, command) && !unrelatedNotFound.includes(plainLineOf(line))) {
          unrelatedNotFound.push(plainLineOf(line));
        }
      }
      const verdict = classifyTerminalScreen(tail, command);
      if (verdict.kind !== 'undetermined') {
        return { verdict, tail: screenTailOf(tail), lastError, unrelatedNotFound };
      }
    } catch (err) {
      lastError = errorMessage(err);
    }
    const untilDeadline = deadline - Date.now();
    if (untilDeadline > 0) {
      await sleep(Math.min(pollMs, untilDeadline));
    }
  }
  return { verdict: { kind: 'undetermined' }, tail: screenTailOf(tail), lastError, unrelatedNotFound };
}

/** 等待这一段时间里的几个数，超时的信息要原样报出来。 */
interface ReadyWaitNumbers {
  /** 这次等了的毫秒数。 */
  readonly waitedMs: number;
  /** 配置的等就绪时限，毫秒。 */
  readonly configuredMs: number;
  /** 本次请求的处理上限，毫秒。 */
  readonly requestBudgetMs: number;
  /** 开终端之前，本次请求已经用掉的毫秒数。 */
  readonly beforeOpenMs: number;
}

/**
 * 等不到就绪的原因。等待的时间比配置的时限短时只多报四个数：这次等了多久、配置的时限、请求
 * 上限、开终端之前用掉的时间。不说原因。生产里请求上限 30 秒、配置的时限 60 秒，每一次等就绪
 * 超时都是「等待的时间比配置的时限短」，开终端之前哪怕只用了 0.3 秒也一样；命令真的起不来、
 * 界面认不出、机器慢，光看这几个数分不出是哪一种。
 */
function describeNotReady(command: string, waited: ScreenRead, numbers: ReadyWaitNumbers, trustNote: string): string {
  if (waited.verdict.kind === 'command_not_executed') {
    const word = waited.verdict.word;
    const firstWord = firstWordOf(command);
    const match = launchWordOf(word, command);
    const matched = match === null ? word : match.word;
    const detail =
      match?.firstCharEaten === true
        ? matched === firstWord
          ? `终端里执行的是「${word}」，比命令的第一个词「${firstWord}」少了第一个字符。`
          : `终端里执行的是「${word}」，比启动命令里的第 ${match.position} 个词「${matched}」少了第一个字符。`
        : matched === firstWord
          ? `终端里执行的是「${word}」，和命令的第一个词一样，多半是别名不存在。`
          : `终端里执行的是「${word}」，它是启动命令里的第 ${match?.position ?? 0} 个词，多半是别名不存在或者程序没有安装。`;
    return (
      '命令没有被执行：终端里出现「command not found」。' +
      (matched === firstWord
        ? '原因多半是别名不存在（别名只在你的登录 shell 里有，换机器或换人就没有），或者新开的 shell 停在了启动提示上，命令的第一个字符被它吃掉。'
        : '') +
      detail
    );
  }
  if (waited.verdict.kind === 'safety_check') {
    return (
      '停在了安全确认上：画面里出现「Accessing workspace:」或「Quick safety check」。' +
      `原因是这个工作区没有预置信任，这是 gov 自己的问题。${trustNote}。`
    );
  }
  const parts = [`命令没有在 ${secondsOf(numbers.waitedMs)} 秒内启动一个 agent`];
  if (numbers.waitedMs < numbers.configuredMs) {
    parts.push(
      `这次等了 ${secondsOf(numbers.waitedMs)} 秒，配置的时限是 ${secondsOf(numbers.configuredMs)} 秒；` +
        `本次请求的上限是 ${secondsOf(numbers.requestBudgetMs)} 秒，开终端之前用掉了 ${secondsOf(numbers.beforeOpenMs)} 秒`
    );
  }
  if (waited.lastError !== null) {
    parts.push(`最后一次读终端失败: ${waited.lastError}`);
  }
  if (waited.unrelatedNotFound.length > 0) {
    parts.push(
      `等待期间终端里还出现过别的 command not found，没找到的词不在启动命令里，没有当作失败: ${waited.unrelatedNotFound.join(' | ')}`,
    );
  }
  if (waited.tail.length > 0) {
    parts.push(`终端最后几行: ${waited.tail.join(' | ')}`);
  }
  return `${parts.join('。')}。`;
}

/**
 * 开终端并等就绪，任何一步的结果都先记进步骤账本再往下走：
 * 1. 开终端之前先看请求剩余时间。到等就绪的最晚时刻要放得下开终端和最少的等待
 *    （MIN_TIME_TO_READY_MS），不够就不开终端，返回 budget 的失败。它不是启动命令的问题，
 *    调用方不把它记成启动尝试。
 * 2. terminal-create 先开单再调用，拿到句柄立即确认。之后任何一步失败，甚至进程崩溃，
 *    收尾都能按账本找到这个终端（claimCommandTerminal）。
 * 3. agent-ready 记等待的结果。等待最晚到 readyDeadlineMs，留给挂派工的时间不能被等掉。
 *    等待的时间因此比配置的时限短；等到最后也没有就绪时，终端已经开了，这次照记一次启动
 *    尝试，否则会无限重试。返回值里带上 truncatedWait，记着这次等了多久、开终端之前用掉了
 *    多少：错误信息报这几个数，尝试的事件记下它们，重试耗尽的通知只列出每次各等了多久。
 *
 * 就绪之前失败时，这里自己先把终端关掉再返回，调用方拿到的是「终端已经不在了」；关不掉
 * 时返回 uncertain:true，调用方不能回滚。开终端这一步结果不确定时没有句柄，没有东西
 * 可关，同样返回 uncertain:true。
 */
export async function openCommandTerminal(
  deps: CommandTerminalDeps,
  input: OpenCommandTerminalInput,
): Promise<OpenCommandTerminalResult> {
  const { ledger, orca } = deps;

  const beforeReadyDeadlineMs = deps.readyDeadlineMs - Date.now();
  if (beforeReadyDeadlineMs < MIN_TIME_TO_READY_MS) {
    const remainingMs = beforeReadyDeadlineMs + ATTACH_RESERVE_MS;
    return {
      ok: false,
      uncertain: false,
      budget: true,
      stage: 'request_budget',
      code: 'E_CLAIM_PREP_FAILED',
      message:
        `请求剩余时间不够，没有开终端：到这里本次请求只剩 ${secondsOf(Math.max(remainingMs, 0))} 秒，` +
        `命令路线至少需要 ${MIN_LAUNCH_TIME_MS / 1000} 秒（开终端 ${TERMINAL_CREATE_BUDGET_MS / 1000} 秒、等就绪至少 ` +
        `${MIN_READY_WAIT_MS / 1000} 秒、挂派工预留 ${ATTACH_RESERVE_MS / 1000} 秒）。这不是启动命令的问题，不计入启动尝试次数。` +
        '多半是建工作区、容器和信任预置用的时间长',
      truncatedWait: null,
    };
  }

  const beforeOpenMs = Date.now() - deps.requestStartedAt;
  const createRefs = { ...input.refs, worktree: input.worktree, command: input.command, title: input.title };
  const createOp = ledger.begin(COMMAND_LAUNCH_STAGES.terminalCreate, createRefs);
  let handle: string;
  try {
    const created = await withStepTimeout(
      orca.terminalCreate({ worktree: input.worktree, title: input.title, command: input.command }),
      deps.stepTimeoutMs,
      'terminal_create',
    );
    handle = created.raw.handle;
  } catch (err) {
    const message = errorMessage(err);
    if (isUncertainOutcome(err)) {
      ledger.uncertain(createOp, COMMAND_LAUNCH_STAGES.terminalCreate, message);
      return {
        ok: false,
        uncertain: true,
        budget: false,
        stage: 'terminal_create',
        code: errorCode(err),
        message: `开终端结果不确定，终端可能已经开出来，只是没有拿到句柄: ${message}`,
        truncatedWait: null,
      };
    }
    ledger.fail(createOp, COMMAND_LAUNCH_STAGES.terminalCreate, errorCode(err), message);
    return {
      ok: false,
      uncertain: false,
      budget: false,
      stage: 'terminal_create',
      code: errorCode(err),
      message: `开终端失败: ${message}`,
      truncatedWait: null,
    };
  }
  ledger.confirm(createOp, COMMAND_LAUNCH_STAGES.terminalCreate, { ...createRefs, terminal: handle });

  let closeAttempt: Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> | undefined;
  const terminal: CommandTerminal = {
    handle,
    close(reason) {
      // 同一次启动里关过一次就不再关：步骤账本的同一个键只能开一张单，之后的收尾按账本接手。
      closeAttempt ??= closeAndRecord(
        { ledger, orca, stepTimeoutMs: deps.stepTimeoutMs },
        COMMAND_LAUNCH_STAGES.terminalClose,
        { ...input.refs, reason },
        handle,
      ).then((error) => (error === null ? { ok: true as const } : { ok: false as const, message: error }));
      return closeAttempt;
    },
  };

  const readyOp = ledger.begin(COMMAND_LAUNCH_STAGES.agentReady, {
    ...input.refs,
    terminal: handle,
    command: input.command,
  });
  // 开终端比留的时间用得久时，到最晚时刻剩下的不够等就绪。不等了，免得报出来的超时把账算在
  // 命令头上。比的是到最晚时刻的时间，不是配置的时限：配置的时限本来就比 5 秒短是允许的。
  const untilDeadlineMs = deps.readyDeadlineMs - Date.now();
  if (untilDeadlineMs < MIN_READY_WAIT_MS) {
    const reason =
      `请求剩余时间不够，没有等就绪：开终端之后，到等就绪的最晚时刻只剩 ${secondsOf(Math.max(untilDeadlineMs, 0))} 秒` +
      `（本次请求还剩 ${secondsOf(Math.max(untilDeadlineMs, 0) + ATTACH_RESERVE_MS)} 秒，其中 ${ATTACH_RESERVE_MS / 1000} 秒要留给挂派工），` +
      `不够等就绪（至少 ${MIN_READY_WAIT_MS / 1000} 秒）。这不是启动命令的问题，不计入启动尝试次数`;
    ledger.fail(readyOp, COMMAND_LAUNCH_STAGES.agentReady, 'E_CLAIM_PREP_FAILED', reason);
    const closeResult = await terminal.close('request_budget');
    return closeResult.ok
      ? { ok: false, uncertain: false, budget: true, stage: 'request_budget', code: 'E_CLAIM_PREP_FAILED', message: `${reason}。终端已经关掉`, truncatedWait: null }
      : {
          ok: false,
          uncertain: true,
          budget: true,
          stage: 'request_budget',
          code: 'E_CLAIM_PREP_FAILED',
          message: `${reason}。关终端 ${handle} 失败，它可能还开着: ${closeResult.message}`,
          truncatedWait: null,
        };
  }
  // 等待的时间取配置的时限和到最晚时刻剩下的时间里小的那个。生产里请求上限 30 秒，前者总是
  // 用不满，等待的时间总是被截短过。
  const waitMs = Math.min(deps.readyTimeoutMs, untilDeadlineMs);
  const waitStartedAt = Date.now();
  const waited = await waitForReady(deps, handle, waitMs, input.command);
  if (waited.verdict.kind === 'ready') {
    ledger.confirm(readyOp, COMMAND_LAUNCH_STAGES.agentReady, {
      ...input.refs,
      terminal: handle,
      waitedMs: Date.now() - waitStartedAt,
    });
    return { ok: true, terminal };
  }
  const requestBudgetMs = deps.readyDeadlineMs + ATTACH_RESERVE_MS - deps.requestStartedAt;
  const reason = describeNotReady(
    input.command,
    waited,
    { waitedMs: waitMs, configuredMs: deps.readyTimeoutMs, requestBudgetMs, beforeOpenMs },
    input.trustNote,
  );
  ledger.fail(readyOp, COMMAND_LAUNCH_STAGES.agentReady, 'E_CLAIM_PREP_FAILED', reason);
  const closeResult = await terminal.close('agent_not_ready');
  const truncatedWait =
    waited.verdict.kind === 'undetermined' && waitMs < deps.readyTimeoutMs
      ? { waitedMs: waitMs, configuredMs: deps.readyTimeoutMs, beforeOpenMs }
      : null;
  if (!closeResult.ok) {
    return {
      ok: false,
      uncertain: true,
      budget: false,
      stage: 'agent_ready',
      code: 'E_CLAIM_PREP_FAILED',
      message: `${reason} 关终端 ${handle} 失败，它可能还开着: ${closeResult.message}`,
      truncatedWait,
    };
  }
  return { ok: false, uncertain: false, budget: false, stage: 'agent_ready', code: 'E_CLAIM_PREP_FAILED', message: reason, truncatedWait };
}
