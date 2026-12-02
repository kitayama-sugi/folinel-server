import { NotFound, ParseError, ValidationError } from 'elysia';

import {
  LibraryError,
  errors as libraryErrors,
} from '../routes/library/errors';

// 不返回异常对象，避免错误原文、路径或查询参数进入响应。
export function publicErrorResponse(error: unknown): Response {
  const [status, code, message]: [number, string, string] =
    error instanceof LibraryError
      ? [libraryErrors[error.code][0], error.code, libraryErrors[error.code][1]]
      : error instanceof ParseError
        ? [400, 'INVALID_JSON', '请求正文不是有效的 JSON。']
        : error instanceof ValidationError && error.status === 422
          ? [422, 'INVALID_REQUEST', '请求参数无效。']
          : error instanceof NotFound
            ? [404, 'NOT_FOUND', '接口不存在。']
            : [500, 'INTERNAL_SERVER_ERROR', '服务暂时不可用，请稍后重试。'];
  return Response.json(
    { error: { code, message } },
    { status, headers: { 'cache-control': 'no-store' } },
  );
}
