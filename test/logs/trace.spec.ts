import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { FileLogger, logContext, requestLogging } from 'src/logs/file-logger';
import { LogStore } from 'src/logs/log-store';
import { LOG_SERVICE } from 'src/logs/log-record';

it('隔离并发请求，忽略外部标头并在结束时保留真实来源和链路', async () => {
  const write = jest.fn();
  const logger = new FileLogger({ write } as unknown as LogStore);
  const fake = randomUUID();
  const responses = [1, 2].map(() => {
    const headers: Record<string, string> = {};
    const response = Object.assign(new EventEmitter(), {
      setHeader: (key: string, value: string) => (headers[key] = value),
      statusCode: 200,
      writableFinished: true,
    });
    requestLogging(logger)(
      { method: 'GET', path: '/api/agents', headers: { 'x-trace-id': fake } } as never,
      response as never,
      () => {
        expect(logContext.getStore()?.traceId).toBe(headers['X-Trace-Id']);
        logger.log({ message: 'record', service: 'unknown', traceId: fake });
      },
    );
    return { headers, response };
  });
  const ids = new Set<string>();
  for (const { headers, response } of responses.reverse()) {
    response.emit('finish');
    response.emit('close');
    const traceId = headers['X-Trace-Id'];
    expect(traceId).not.toBe(fake);
    expect(headers['X-Service']).toBe(LOG_SERVICE);
    ids.add(traceId);
    const records = write.mock.calls.filter(([, value]) => value.traceId === traceId);
    expect(records).toHaveLength(2);
    for (const [, value] of records) {
      expect(value.service).toBe(LOG_SERVICE);
      expect(value.requestId).toBe(headers['X-Request-Id']);
    }
  }
  expect(ids.size).toBe(2);
});

it('链路精确查询与游标绑定，历史日志保留来源但不猜测链路', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tuanzi-trace-'));
  const date = '2026-12-16';
  const now = () => new Date(date + 'T04:00:00.000Z');
  const store = new LogStore({ directory, now });
  try {
    const old = { id: 'legacy', timestamp: now().toISOString(), level: 'info', message: 'old' };
    await writeFile(
      join(directory, 'app-2026-12-16-1797393599000.jsonl'),
      JSON.stringify(old) + '\n',
    );
    await store.initialize();
    const traceId = randomUUID();
    store.write('info', { service: 'other', traceId, requestId: 'a', message: 'first' });
    store.write('info', { traceId: randomUUID(), requestId: 'b', message: 'other' });
    store.write('info', { traceId, requestId: 'c', message: 'last' });
    await store.flush();
    const all = await store.query({ date });
    expect(all.items).toHaveLength(4);
    expect(all.items.every((r) => r.service === LOG_SERVICE)).toBe(true);
    expect(all.items.find((r) => r.id === 'legacy')?.traceId).toBeUndefined();
    const page = await store.query({ date, traceId, limit: 1 });
    expect(page.items.map((r) => r.requestId)).toEqual(['c']);
    const cursor = page.nextCursor!;
    expect(cursor).toBeTruthy();
    expect((await store.query({ date, traceId, cursor })).items.map((r) => r.requestId)).toEqual([
      'a',
    ]);
    await expect(store.query({ date, traceId: randomUUID(), cursor })).rejects.toThrow('游标');
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
