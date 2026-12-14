import { Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface AgentRuntimeFlags {
  executionEnabled: boolean;
  schedulerEnabled: boolean;
  backgroundWorkerEnabled: boolean;
  writeEnabled: boolean;
  channelDeleteFrozen: boolean;
}

export interface AgentActiveCounters {
  activeStreams: number;
  activeSyncRuns: number;
  activeBackgroundTasks: number;
  activeScheduledRuns: number;
}

export interface AgentRuntimeStatus {
  flags: AgentRuntimeFlags;
  active: AgentActiveCounters;
  totalActive: number;
  drained: boolean;
}

/**
 * Agent 迁移期单写者与维护排空控制服务（ADR-012）。
 *
 * - 环境变量提供启动默认值（兼容版默认全开、渠道删除默认不冻结，保持既有行为 100% 不变）；
 * - 支持运行时热切换，且仅在「新入口 / 新任务认领」处拦截，绝不拦截已在途执行的落库收尾；
 * - 实时追踪活跃执行计数，用于切流前确认排空（drained === true）。
 */
@Injectable()
export class AgentRuntimeControlService {
  private flags: AgentRuntimeFlags;
  private active: AgentActiveCounters = {
    activeStreams: 0,
    activeSyncRuns: 0,
    activeBackgroundTasks: 0,
    activeScheduledRuns: 0,
  };

  constructor(@Optional() config?: ConfigService) {
    const read = (key: string) => config?.get<string>(key) ?? process.env[key];
    this.flags = {
      executionEnabled: read('AGENT_EXECUTION_ENABLED') !== 'false',
      schedulerEnabled: read('AGENT_SCHEDULER_ENABLED') !== 'false',
      backgroundWorkerEnabled: read('AGENT_BACKGROUND_WORKER_ENABLED') !== 'false',
      writeEnabled: read('AGENT_WRITE_ENABLED') !== 'false',
      channelDeleteFrozen: read('AI_CHANNEL_DELETE_FROZEN') === 'true',
    };
  }

  getFlags(): AgentRuntimeFlags {
    return { ...this.flags };
  }

  updateFlags(patch: Partial<AgentRuntimeFlags>): AgentRuntimeStatus {
    this.flags = {
      ...this.flags,
      ...(patch.executionEnabled !== undefined ? { executionEnabled: patch.executionEnabled } : {}),
      ...(patch.schedulerEnabled !== undefined ? { schedulerEnabled: patch.schedulerEnabled } : {}),
      ...(patch.backgroundWorkerEnabled !== undefined
        ? { backgroundWorkerEnabled: patch.backgroundWorkerEnabled }
        : {}),
      ...(patch.writeEnabled !== undefined ? { writeEnabled: patch.writeEnabled } : {}),
      ...(patch.channelDeleteFrozen !== undefined
        ? { channelDeleteFrozen: patch.channelDeleteFrozen }
        : {}),
    };
    return this.getStatus();
  }

  getStatus(): AgentRuntimeStatus {
    const totalActive =
      this.active.activeStreams +
      this.active.activeSyncRuns +
      this.active.activeBackgroundTasks +
      this.active.activeScheduledRuns;
    return {
      flags: { ...this.flags },
      active: { ...this.active },
      totalActive,
      drained: totalActive === 0,
    };
  }

  isExecutionEnabled(): boolean {
    return this.flags.executionEnabled;
  }

  isSchedulerEnabled(): boolean {
    return this.flags.schedulerEnabled;
  }

  isBackgroundWorkerEnabled(): boolean {
    return this.flags.backgroundWorkerEnabled;
  }

  isWriteEnabled(): boolean {
    return this.flags.writeEnabled;
  }

  isChannelDeleteFrozen(): boolean {
    return this.flags.channelDeleteFrozen;
  }

  assertWriteEnabled(): void {
    if (!this.flags.writeEnabled) {
      throw new ServiceUnavailableException('Agent 服务当前处于维护模式，暂不允许写入操作');
    }
  }

  assertExecutionEnabled(): void {
    if (!this.flags.executionEnabled) {
      throw new ServiceUnavailableException('Agent 服务当前处于维护模式，暂不接收新的执行请求');
    }
  }

  assertChannelDeleteAllowed(): void {
    if (this.flags.channelDeleteFrozen) {
      throw new ServiceUnavailableException('当前处于迁移维护窗口，AI 渠道删除已临时冻结');
    }
  }

  /** 进入流式执行（入口拦截，在途收尾不受后续开关关闭影响） */
  enterStream(): () => void {
    this.assertExecutionEnabled();
    return this.track('activeStreams');
  }

  /** 进入同步执行（入口拦截，在途收尾不受后续开关关闭影响） */
  enterSyncRun(): () => void {
    this.assertExecutionEnabled();
    return this.track('activeSyncRuns');
  }

  /** 尝试进入后台任务执行（开关关闭时返回 null，不认领新任务） */
  tryEnterBackgroundTask(): (() => void) | null {
    if (!this.flags.backgroundWorkerEnabled || !this.flags.executionEnabled) {
      return null;
    }
    return this.track('activeBackgroundTasks');
  }

  /** 尝试进入定时任务执行（开关关闭时返回 null，不触发新执行） */
  tryEnterScheduledRun(): (() => void) | null {
    if (!this.flags.schedulerEnabled || !this.flags.executionEnabled) {
      return null;
    }
    return this.track('activeScheduledRuns');
  }

  private track(key: keyof AgentActiveCounters): () => void {
    this.active[key] += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active[key] = Math.max(0, this.active[key] - 1);
    };
  }
}
