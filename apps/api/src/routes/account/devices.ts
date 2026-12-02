import { Elysia, t } from 'elysia';
import { listOwnDevices, revokeOwnDevice } from '../../auth/device-management';
import { errorResponseModel } from '../../libs/error-model';
import { sessionErrors, sessionRevokeModel } from '../session-model';

const deviceIdModel = t.String({
  format: 'uuid',
  description:
    '服务端登记的设备 UUID，支持标准大小写；不是设备秘密或会话 token。',
});
const deviceListModel = t.Object({
  data: t.Object({
    devices: t.Array(
      t.Object({
        id: deviceIdModel,
        createdAt: t.String({
          format: 'date-time',
          description: '安装登记时间；退出后保留，不代表物理设备出厂时间。',
        }),
        lastLoggedInAt: t.String({
          format: 'date-time',
          description: '该安装最近成功登录时间，不表示最近活跃或即时在线。',
        }),
        isCurrent: t.Boolean({
          description: '是否关联发起请求的当前会话，由服务端判定。',
        }),
      }),
      {
        description:
          '本人全部有效设备，最近成功登录时间降序／UUID 升序；按不同安装关联去重，无 100 条默认上限，不返回秘密／哈希或目标会话 token。',
      },
    ),
  }),
});
const unauthorized = {
  error: { code: 'UNAUTHORIZED', message: '请先登录账号。' },
} as const;
const forbidden = {
  error: { code: 'FORBIDDEN', message: '当前账号不能管理设备。' },
} as const;
const invalid = {
  error: { code: 'INVALID_REQUEST', message: '请求参数无效。' },
} as const;

export const accountDeviceRoutes = new Elysia({ name: 'account-devices' })
  .onBeforeHandle(({ request, set, status }) => {
    set.headers['cache-control'] = 'no-store';
    if (!/^Bearer \S+$/i.test(request.headers.get('authorization') ?? ''))
      return status(401, unauthorized);
  })
  .get(
    '/devices',
    {
      response: { 200: deviceListModel, ...sessionErrors },
      detail: {
        operationId: 'listOwnDevices',
        summary: 'GET /api/v1/account/devices',
        description:
          '三角色以有效、已绑定的 Bearer 查询自己的全部有效安装；不要求近期登录、密码、OTP 或设备秘密，禁止停用／代登录。固定四字段，同设备多会话去重，无会话／仅过期或代登录残留不列出；列表业务只读，前置认证仍处理会员到期或未绑定旧会话。不增加后台设备权限或物理硬件认证。',
        tags: ['账户'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ request, status }) => {
      const result = await listOwnDevices({
        authorization: request.headers.get('authorization') ?? '',
      });
      switch (result.status) {
        case 'listed':
          return { data: result.data };
        case 'unauthorized':
          return status(401, unauthorized);
        case 'forbidden':
          return status(403, forbidden);
      }
    },
  )
  .delete(
    '/devices/:deviceId',
    {
      params: t.Object({ deviceId: deviceIdModel }),
      response: {
        200: sessionRevokeModel,
        404: errorResponseModel(t.Literal('DEVICE_NOT_FOUND')),
        ...sessionErrors,
      },
      detail: {
        operationId: 'revokeOwnDevice',
        summary: 'DELETE /api/v1/account/devices/:deviceId',
        description:
          '按 UUID 退出自己一个有效设备，删除该设备全部会话（包含过期／异常残留），允许当前设备。三角色只需当前有效、已绑定 Bearer，无正文；未知／他人／无有效会话统一 404。用户锁后重鉴权，删除、核验与成功审计同事务；保留设备登记／秘密和其他设备，不改变账号或会员。当前退出后旧 Bearer 下一请求 401；不发布新 Cookie 或凭据，也不禁止日后正确密码重登。',
        tags: ['账户'],
        security: [{ bearerAuth: [] }],
      },
    },
    async ({ params, request, status }) => {
      const result = await revokeOwnDevice({
        authorization: request.headers.get('authorization') ?? '',
        deviceId: params.deviceId,
      });
      switch (result.status) {
        case 'revoked':
          return { data: result.data };
        case 'unauthorized':
          return status(401, unauthorized);
        case 'forbidden':
          return status(403, forbidden);
        case 'invalid':
          return status(422, invalid);
        case 'device_missing':
          return status(404, {
            error: {
              code: 'DEVICE_NOT_FOUND',
              message: '目标有效设备不存在。',
            },
          });
      }
    },
  );
