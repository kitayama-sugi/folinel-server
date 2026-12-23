import { t } from 'elysia';
import type { ManagementInput } from '../auth/management-policy';
import { errorResponseModel } from './error-model';

export const baseAdminErrorModels = {
  401: errorResponseModel(t.Literal('UNAUTHORIZED')),
  403: errorResponseModel(t.Literal('FORBIDDEN')),
  500: errorResponseModel(t.Literal('INTERNAL_SERVER_ERROR')),
};

export function adminDetail(
  operationId: string,
  summary: string,
  tags: string[] = ['管理'],
) {
  return {
    operationId,
    summary,
    description: summary,
    tags,
    security: [{ bearerAuth: [] }],
  };
}

export function adminActor(
  request: Request,
  actorUserId: string,
): ManagementInput {
  return {
    actorUserId,
    authorization: request.headers.get('authorization') ?? '',
  };
}

export function noStoreJson(
  body: unknown,
  status = 200,
  headers?: Record<string, string>,
): Response {
  return Response.json(body, {
    status,
    headers: { 'cache-control': 'no-store', ...headers },
  });
}

export async function respondAdminResult<T>(
  work: () => Promise<T | 'unauthorized' | 'forbidden'>,
  options: {
    forbiddenMessage: string;
    mapError?: (error: unknown) => Response | null;
  },
): Promise<Response> {
  try {
    const result = await work();
    if (result === 'unauthorized') {
      return noStoreJson(
        { error: { code: 'UNAUTHORIZED', message: '未登录或会话已失效。' } },
        401,
      );
    }
    if (result === 'forbidden') {
      return noStoreJson(
        { error: { code: 'FORBIDDEN', message: options.forbiddenMessage } },
        403,
      );
    }
    return noStoreJson({ data: result }, 200);
  } catch (error) {
    const mapped = options.mapError?.(error);
    if (mapped) return mapped;
    throw error;
  }
}
