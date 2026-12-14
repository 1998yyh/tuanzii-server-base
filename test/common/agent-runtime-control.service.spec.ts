import { ServiceUnavailableException } from '@nestjs/common';
import { AgentRuntimeControlService } from 'src/common/runtime/agent-runtime-control.service';

describe('AgentRuntimeControlService（ADR-012 热切换与排空语义）', () => {
  it('默认全开启、渠道删除不冻结、处于已排空状态', () => {
    const svc = new AgentRuntimeControlService();
    const status = svc.getStatus();
    expect(status.flags).toEqual({
      executionEnabled: true,
      schedulerEnabled: true,
      backgroundWorkerEnabled: true,
      writeEnabled: true,
      channelDeleteFrozen: false,
    });
    expect(status.drained).toBe(true);
    expect(status.totalActive).toBe(0);
  });

  it('热切换关闭开关仅拦截新入口与渠道删除，放行已在途执行完成并归零计数', () => {
    const svc = new AgentRuntimeControlService();

    // 1. 两个在途任务先进入执行边界
    const releaseStream = svc.enterStream();
    const releaseBg = svc.tryEnterBackgroundTask();
    expect(releaseBg).not.toBeNull();
    expect(svc.getStatus().totalActive).toBe(2);
    expect(svc.getStatus().drained).toBe(false);

    // 2. 运行时热切换进入维护模式
    svc.updateFlags({
      executionEnabled: false,
      writeEnabled: false,
      schedulerEnabled: false,
      backgroundWorkerEnabled: false,
      channelDeleteFrozen: true,
    });

    // 3. 新入口全部被拦截
    expect(() => svc.enterStream()).toThrow(ServiceUnavailableException);
    expect(() => svc.enterSyncRun()).toThrow(ServiceUnavailableException);
    expect(() => svc.assertWriteEnabled()).toThrow(ServiceUnavailableException);
    expect(() => svc.assertChannelDeleteAllowed()).toThrow(ServiceUnavailableException);
    expect(svc.tryEnterBackgroundTask()).toBeNull();
    expect(svc.tryEnterScheduledRun()).toBeNull();

    // 4. 在途执行正常收尾释放（幂等），全部完成后 drained=true
    releaseStream();
    releaseStream(); // 重复释放幂等
    expect(svc.getStatus().totalActive).toBe(1);
    expect(svc.getStatus().drained).toBe(false);

    releaseBg!();
    expect(svc.getStatus().totalActive).toBe(0);
    expect(svc.getStatus().drained).toBe(true);
  });
});
