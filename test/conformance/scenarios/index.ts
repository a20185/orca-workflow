/**
 * 一致性场景注册表：七类（状态/身份/证据/版本/恢复/隔离/清理）全部默认执行，
 * 无跳过项；声明序即执行序（node --test --test-concurrency=1）。
 */
import type { ScenarioDef } from './types.ts';
import { stateScenarios } from './state.ts';
import { identityScenarios } from './identity.ts';
import { evidenceScenarios } from './evidence.ts';
import { versioningScenarios } from './versioning.ts';
import { recoveryScenarios } from './recovery.ts';
import { isolationScenarios } from './isolation.ts';
import { cleanupScenarios } from './cleanup.ts';

export type { ScenarioDef } from './types.ts';

export const SCENARIOS: readonly ScenarioDef[] = [
  ...stateScenarios,
  ...identityScenarios,
  ...evidenceScenarios,
  ...versioningScenarios,
  ...recoveryScenarios,
  ...isolationScenarios,
  ...cleanupScenarios,
];
