import { GitHubRestClient, type FetchLike } from '../../src/update-plans/github/github-rest.client';

describe('GitHubRestClient', () => {
  const token = 'test-only-opaque-token';
  const payload = { title: '测试', body: '正文', labels: ['bug'] };
  function setup() {
    const send = jest.fn<ReturnType<FetchLike>, Parameters<FetchLike>>();
    const client = new GitHubRestClient(send);
    return { send, client };
  }

  it('固定 API 主机、禁止跟随重定向，条件读取 304 时保留 ETag 且不读正文', async () => {
    const { client, send } = setup();
    send.mockResolvedValueOnce(new Response(null, { status: 304, headers: { etag: '"v1"' } }));
    const result = await client.getIssue(token, 'owner', 'repo', 13, '"v1"');
    expect(result).toMatchObject({ status: 304, data: null, etag: '"v1"', errorCode: null });
    const [url, request] = send.mock.calls[0];
    expect(url).toBe('https://api.github.com/repos/owner/repo/issues/13');
    expect(request).toMatchObject({
      redirect: 'error',
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + token,
        'If-None-Match': '"v1"',
        'X-GitHub-Api-Version': '2026-03-10',
      },
    });
    expect(request.signal).toBeInstanceOf(AbortSignal);
  });

  it('按最近更新时间分页读取当前用户的仓库，不跟随响应中的分页地址', async () => {
    const { client, send } = setup();
    send.mockResolvedValueOnce(
      Response.json([{ id: 9, full_name: 'team/tools' }], {
        headers: { Link: '<https://example.test/page/4>; rel="next"' },
      }),
    );
    const result = await client.listViewerRepositories(token, 3);
    expect(send).toHaveBeenCalledTimes(1);
    const [url, request] = send.mock.calls[0];
    expect(url).toBe(
      'https://api.github.com/user/repos?sort=updated&direction=desc&per_page=100&page=3',
    );
    expect(request).toMatchObject({
      method: 'GET',
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + token },
    });
    expect(result).toMatchObject({ hasNextPage: true, data: [{ id: 9, full_name: 'team/tools' }] });
  });

  it('标签路径编码特殊字符，只从 Link 读取分页标记，标题检索固定仓库范围', async () => {
    const { client, send } = setup();
    send
      .mockResolvedValueOnce(Response.json({ name: '前端 / UX?' }))
      .mockResolvedValueOnce(
        Response.json([], { headers: { Link: '<https://example.test/page/2>; rel="next"' } }),
      )
      .mockResolvedValueOnce(Response.json({ items: [] }));
    await client.getLabel(token, 'owner', 'repo', '前端 / UX?');
    expect(send.mock.calls[0][0]).toBe(
      'https://api.github.com/repos/owner/repo/labels/' + encodeURIComponent('前端 / UX?'),
    );
    const labels = await client.listLabels(token, 'owner', 'repo', 1);
    expect(labels.hasNextPage).toBe(true);
    await client.searchIssuesByTitle(token, 'owner', 'repo', '"input"  repo:other/name', 1);
    const search = new URL(send.mock.calls[2][0]);
    expect(search.origin).toBe('https://api.github.com');
    expect(search.searchParams.get('q')).toBe(
      'repo:owner/repo is:issue in:title "input repo:other/name"',
    );
    expect(send).toHaveBeenCalledTimes(3);
  });

  it.each([
    [403, {}, 'Resource not accessible', 'GITHUB_FORBIDDEN', null],
    [403, {}, 'You have exceeded a secondary rate limit', 'RATE_LIMITED', null],
    [403, { 'X-RateLimit-Remaining': '0' }, 'Quota exhausted', 'RATE_LIMITED', null],
    [429, { 'Retry-After': '27' }, 'Please retry', 'RATE_LIMITED', 27],
    [401, {}, 'Bad credentials', 'GITHUB_TOKEN_INVALID', null],
  ] as const)(
    '识别 HTTP %i 和 %s 的错误类型并隐藏上游原文',
    async (status, headers, message, errorCode, retryAfterSeconds) => {
      const { client, send } = setup();
      send.mockResolvedValueOnce(
        Response.json({ message: message + ' ' + token }, { status, headers }),
      );
      const result = await client.verifyViewer(token);
      expect(result).toMatchObject({
        status,
        errorCode,
        retryAfterSeconds,
        isRateLimited: errorCode === 'RATE_LIMITED',
        data: null,
      });
      expect(JSON.stringify(result)).not.toContain(token);
    },
  );

  it('POST 断开与 201 无法解析都不重试，异常消息不向外泄露', async () => {
    const { client, send } = setup();
    send
      .mockRejectedValueOnce(new Error('socket reset ' + token))
      .mockResolvedValueOnce(new Response('incomplete', { status: 201 }));
    const lost = await client.createIssue(token, 'owner', 'repo', payload);
    expect(lost).toMatchObject({ status: 0, networkError: true });
    expect(JSON.stringify(lost)).not.toContain(token);
    expect(send).toHaveBeenCalledTimes(1);
    const parsed = await client.createIssue(token, 'owner', 'repo', payload);
    expect(parsed).toMatchObject({ status: 201, errorCode: 'UPSTREAM_INVALID_JSON', data: null });
    expect(send).toHaveBeenCalledTimes(2);
    for (const [url, req] of send.mock.calls) {
      expect(url).toBe('https://api.github.com/repos/owner/repo/issues');
      expect(req).toMatchObject({
        redirect: 'error',
        method: 'POST',
        body: JSON.stringify(payload),
      });
    }
  });
});
