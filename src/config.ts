import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { formatZodIssues, GovError } from './domain/errors.ts';

/**
 * hostPath 必须是绝对路径。macOS 上 /tmp 是 /private/tmp 的符号链接：
 * 比较或展示 hostPath 前应先做 realpath 归一化，否则同一仓库会被
 * /tmp/... 与 /private/tmp/... 两种写法识别成两个不同路径。
 */
export const repoConfigSchema = z.strictObject({
  repoId: z.string().min(1),
  hostPath: z
    .string()
    .min(1)
    .refine((p) => p.startsWith('/'), { message: 'hostPath 必须是以 / 开头的绝对路径' }),
  targets: z
    .array(z.string().min(1))
    .min(1)
    .refine((targets) => new Set(targets).size === targets.length, {
      message: 'targets 内不得有重复项',
    }),
});

export const govConfigSchema = z.strictObject({
  schemaVersion: z.literal(1),
  // 空仓清单没有可治理对象，视为配置错误而非合法空态。
  repos: z.array(repoConfigSchema).min(1),
  // 归档根（T3.3）：任务收尾时 evidence 产物与回执快照落盘位置，必须是绝对路径。
  archiveRoot: z
    .string()
    .min(1)
    .refine((p) => p.startsWith('/'), { message: 'archiveRoot 必须是以 / 开头的绝对路径' }),
  // 模型通道登记（P1.1 TaskSpec v2 stageChannels 的引用面）：任务书只能引用这里
  // 已配置的 channelId；settingsPath 是 P1.3 绝对路径 settings 注入的载体。配置文件
  // 只登记路径，不携带任何凭据（凭据只存在于 settings 文件本体）。
  channels: z
    .array(
      z.strictObject({
        channelId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, {
          message: 'channelId 只允许 [A-Za-z0-9._-] 且不以 . _ - 开头',
        }),
        settingsPath: z
          .string()
          .min(1)
          .refine((p) => p.startsWith('/'), { message: 'settingsPath 必须是以 / 开头的绝对路径' }),
      }),
    )
    .min(1)
    .refine((channels) => new Set(channels.map((c) => c.channelId)).size === channels.length, {
      message: 'channels 内 channelId 不得重复',
    })
    .optional(),
  // P1.3 Run 钉扎：部署期已知的本 gov 实例所属 Orca Run。提供时派发类动词
  // （task-create/worker-start）显式携带 --run，不再解析机器级当前 Run 绑定——
  // 并行/收尾期其他会话的编排调用会翻转该绑定，造成 task_not_found 串扰
  // （P1.1 integration ③ 实证）。缺省保持旧解析行为（调用面清单见 phase-1.3 报告）。
  orcaRunId: z.string().min(1).optional(),
});

export type RepoConfig = z.infer<typeof repoConfigSchema>;
export type GovConfig = z.infer<typeof govConfigSchema>;

/** 读取并 strict 解析配置文件；读取失败、非法 JSON、结构不符均抛 E_CONFIG_INVALID。 */
export async function loadConfig(path: string): Promise<GovConfig> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    throw new GovError('E_CONFIG_INVALID', `无法读取配置文件 ${path}: ${errorMessage(err)}`);
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    throw new GovError('E_CONFIG_INVALID', `配置文件不是合法 JSON: ${errorMessage(err)}`);
  }

  const parsed = govConfigSchema.safeParse(json);
  if (!parsed.success) {
    throw new GovError('E_CONFIG_INVALID', `配置校验失败: ${formatZodIssues(parsed.error)}`);
  }
  return parsed.data;
}

/** Node 主版本低于 24（LTS 基线）即拒绝；版本串可注入，便于测试不依赖真实降级。 */
export function assertRuntime(version: string = process.version): void {
  const majorText = version.replace(/^v/, '').split('.')[0] ?? '';
  const major = Number.parseInt(majorText, 10);
  if (!Number.isInteger(major) || major < 24) {
    throw new GovError('E_RUNTIME_UNSUPPORTED', `需要 Node.js >= 24，实际版本: ${version}`);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
