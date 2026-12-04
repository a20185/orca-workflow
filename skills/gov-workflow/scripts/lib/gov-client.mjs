import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { UserError } from './errors.mjs';

/**
 * 每个项目的 gov 运行文件放在这里：数据库、配置、归档目录、令牌。
 * 不放进项目目录，令牌就不会有被提交进仓库的机会。
 */
export function stateRoot() {
  return process.env.GOV_STATE_ROOT || path.join(os.homedir(), '.gov');
}

/** gov 仓库的位置：先看环境变量 GOV_REPO，再看 ~/.gov/config.json 里的 govRepo。 */
export function resolveGovRepo() {
  if (process.env.GOV_REPO) {
    return process.env.GOV_REPO;
  }
  const configFile = path.join(stateRoot(), 'config.json');
  if (fs.existsSync(configFile)) {
    let config;
    try {
      config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    } catch (err) {
      throw new UserError(`${configFile} 不是合法的 JSON：${err instanceof Error ? err.message : String(err)}`);
    }
    if (typeof config.govRepo === 'string' && config.govRepo.length > 0) {
      return config.govRepo;
    }
  }
  throw new UserError(`找不到 gov 仓库。请设置环境变量 GOV_REPO，或在 ${configFile} 里写 {"govRepo": "gov 仓库的路径"}`);
}

function git(root, args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    throw new UserError(`git ${args.join(' ')} 失败：${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
  }
}

/** 当前所在的 git 仓库根目录，取真实路径。 */
export function projectRoot(cwd = process.cwd()) {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return fs.realpathSync(top);
  } catch {
    throw new UserError('当前目录不在 git 仓库里。请到要建任务的项目目录下运行。');
  }
}

export function currentBranch(root) {
  const branch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== 'HEAD') {
    return branch;
  }
  for (const fallback of ['main', 'master']) {
    try {
      git(root, ['rev-parse', '--verify', fallback]);
      return fallback;
    } catch {
      // 这个分支不存在就试下一个。
    }
  }
  throw new UserError('仓库处在游离的提交上，也找不到 main 或 master 分支。请先切到一个分支。');
}

export function gitHead(root) {
  return git(root, ['rev-parse', 'HEAD']);
}

export function projectStateDir(root) {
  return path.join(stateRoot(), 'projects', root.replace(/[/.]/g, '-'));
}

function configFile(stateDir) {
  return path.join(stateDir, 'gov.config.json');
}

export function readGovConfig(root) {
  const file = configFile(projectStateDir(root));
  if (!fs.existsSync(file)) {
    throw new UserError('这个项目还没为 gov 初始化。先运行 init。');
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** 这个项目在 gov 里的配置：只登记当前仓库，目标分支默认是 init 时所在的分支。 */
export function buildGovConfig(root, { repoId, targets, orcaRunId }) {
  return {
    schemaVersion: 1,
    repos: [{ repoId, hostPath: root, targets }],
    archiveRoot: path.join(projectStateDir(root), 'archive'),
    ...(orcaRunId ? { orcaRunId } : {}),
  };
}

/** 把一个分支加进允许的目标分支列表；已经在里面就不动。 */
export function ensureTarget(root, branch) {
  const config = readGovConfig(root);
  const repo = config.repos[0];
  if (!repo.targets.includes(branch)) {
    repo.targets.push(branch);
    writeJson(configFile(projectStateDir(root)), config);
  }
}

function tokenFile(stateDir, role) {
  return path.join(stateDir, `${role}.token`);
}

function saveToken(stateDir, role, token) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(tokenFile(stateDir, role), `${token}\n`, { mode: 0o600 });
}

function readToken(stateDir, role) {
  try {
    return fs.readFileSync(tokenFile(stateDir, role), 'utf8').trim();
  } catch {
    return '';
  }
}

/** 走 gov 对外接口的客户端：一次一个动作，带 Bearer 令牌。 */
export class GovClient {
  #port;
  #stateDir;

  constructor(port, stateDir) {
    this.#port = port;
    this.#stateDir = stateDir;
  }

  async call(action, payload, token) {
    let response;
    try {
      response = await fetch(`http://127.0.0.1:${this.#port}/api/call`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ requestId: randomUUID(), action, payload }),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (err) {
      throw new UserError(`连不上 gov 服务：${err instanceof Error ? err.message : String(err)}`);
    }
    const body = await response.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      throw new UserError(`gov 返回了看不懂的内容，HTTP 状态 ${response.status}`);
    }
    return body;
  }

  async coordinatorToken() {
    const existing = readToken(this.#stateDir, 'coordinator');
    if (existing) {
      return existing;
    }
    const operator = readToken(this.#stateDir, 'operator');
    if (!operator) {
      throw new UserError(
        `缺少 gov 令牌。gov 只在数据库第一次创建时签发一次。删掉 ${this.#stateDir} 后重新运行 init 可以重建，` +
          '该项目在 gov 里的任务记录会一起清掉，项目里的 .gov/issues 不受影响。',
      );
    }
    const issued = await this.call('token-issue', { role: 'coordinator' }, operator);
    if (!issued.ok) {
      throw new UserError(`签发协调者令牌失败：[${issued.error.code}] ${issued.error.message}`);
    }
    saveToken(this.#stateDir, 'coordinator', issued.result.token);
    return issued.result.token;
  }

  /**
   * 调用一个动作，失败时抛出带 gov 错误码的 UserError。
   * 协调者令牌失效时用 operator 令牌重新签发一次再重试。
   */
  async run(action, payload, { role = 'coordinator' } = {}) {
    let token;
    if (role === 'operator') {
      token = readToken(this.#stateDir, 'operator');
      if (!token) {
        throw new UserError('缺少 gov 的 operator 令牌，无法调用需要它的动作。');
      }
    } else {
      token = await this.coordinatorToken();
    }
    let result = await this.call(action, payload, token);
    const rejected =
      !result.ok && role === 'coordinator' && ['E_UNAUTHENTICATED', 'E_TOKEN_EXPIRED'].includes(result.error?.code);
    if (rejected) {
      fs.rmSync(tokenFile(this.#stateDir, 'coordinator'), { force: true });
      result = await this.call(action, payload, await this.coordinatorToken());
    }
    if (!result.ok) {
      throw new UserError(`gov 拒绝了 ${action}：[${result.error.code}] ${result.error.message}`, { code: result.error.code });
    }
    return result.result;
  }
}

/**
 * 为一次命令临时拉起 gov 服务，用完即关。
 * gov 没有独立的启动命令，只能这样在进程内拉起；端口交给系统分配，多个项目互不冲突。
 * 服务在数据库第一次创建时会把 operator 令牌打印一次，这里截下来存好。
 */
export async function withGov(root, fn) {
  const govRepo = resolveGovRepo();
  const serverFile = path.join(govRepo, 'src', 'server.ts');
  if (!fs.existsSync(serverFile)) {
    throw new UserError(`${govRepo} 不是 gov 仓库，里面没有 src/server.ts。`);
  }
  const stateDir = projectStateDir(root);
  const configPath = configFile(stateDir);
  if (!fs.existsSync(configPath)) {
    throw new UserError('这个项目还没为 gov 初始化。先运行 init。');
  }
  const originalLog = console.log;
  const startupLogs = [];
  const dbPath = path.join(stateDir, 'gov.db');
  console.log = (...args) => {
    const line = args.map(String).join(' ');
    const match = /^OPERATOR_TOKEN_ONCE: (\S+)\s*$/.exec(line);
    if (match) {
      saveToken(stateDir, 'operator', match[1]);
      return;
    }
    if (startupLogs.length < 100) {
      startupLogs.push(line);
    }
  };
  let server;
  try {
    const mod = await import(pathToFileURL(serverFile).href);
    server = await mod.startServer({ dbPath, configPath, port: 0 });
  } catch (err) {
    if (startupLogs.length > 0) {
      console.error(startupLogs.join('\n'));
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new UserError(`gov 服务启动失败：${message}`, { code: err instanceof UserError ? err.code : undefined });
  } finally {
    console.log = originalLog;
  }
  try {
    // 数据库里存着令牌的哈希，gov 建出来时所有用户可读，这里收紧。收紧失败不影响使用。
    fs.chmodSync(dbPath, 0o600);
  } catch {
    // 尽力而为。
  }
  try {
    return await fn(new GovClient(server.port, stateDir));
  } finally {
    await server.close();
  }
}
