import { assertPublicUrl } from '../common/utils/ssrf.util';

const UPLOAD_URL = 'https://www.superbed.cn/upload';
const UPLOAD_TIMEOUT_MS = 120_000;

/** 聚合图床兼容上传接口：https://www.superbed.cn/help */
export async function uploadToSuperbed(
  buffer: Buffer,
  fileName: string,
  mimeType: string,
  token: string,
  categories?: string,
): Promise<string> {
  const form = new FormData();
  // 兼容上传接口实际读取表单 token；仅使用 X-API-Key 会返回 Missing API key。
  form.append('token', token);
  form.append('file', new Blob([new Uint8Array(buffer)], { type: mimeType }), fileName);
  form.append('filename', fileName);
  if (categories) form.append('categories', categories);

  let response: Response;
  try {
    response = await fetch(UPLOAD_URL, {
      method: 'POST',
      headers: { 'X-API-Key': token },
      body: form,
      redirect: 'manual',
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
  } catch {
    // 网络错误可能带请求头/凭据；不向任务记录或 API 透出底层异常。
    throw new Error('聚合图床上传失败，请检查网络或稍后重试');
  }
  if (!response.ok) {
    throw new Error(`聚合图床上传失败（HTTP ${response.status}）`);
  }

  try {
    const result: unknown = await response.json();
    if (!result || typeof result !== 'object' || !('err' in result) || result.err !== 0) {
      throw new Error();
    }
    const url =
      'url' in result && typeof result.url === 'string'
        ? result.url
        : 'urls' in result && Array.isArray(result.urls)
          ? (result.urls[0] as unknown)
          : undefined;
    // media_files.url 最大 500 字符；避免上传成功后因外链非法而登记失败。
    if (typeof url !== 'string' || !url || url.length > 500) throw new Error();
    return (await assertPublicUrl(url)).href;
  } catch {
    // 不透出远端 msg，避免凭据被回显；也不接受内网或非 HTTP(S) 外链。
    throw new Error('聚合图床上传失败或返回的图片外链无效，请检查账户与 API 配置');
  }
}
