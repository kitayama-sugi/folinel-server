import type { BetterAuthOptions } from 'better-auth';

type VerificationCreateHooks = NonNullable<
  NonNullable<
    NonNullable<BetterAuthOptions['databaseHooks']>['verification']
  >['create']
>;

// 通过官方配置创建测试实例，保留项目已有轮换 hook；不访问未公开的内部队列。
export function usingVerificationCreateHooks<T>(
  auth: { options: BetterAuthOptions },
  hooks: VerificationCreateHooks,
  operation: () => T,
): T {
  const previous = auth.options.databaseHooks;
  const originalCreate = previous?.verification?.create;
  auth.options.databaseHooks = {
    ...previous,
    verification: {
      ...previous?.verification,
      create: {
        before: async (record, context) => {
          const original = await originalCreate?.before?.(record, context);
          if (original === false) return false;
          const actual =
            original && typeof original === 'object'
              ? ({ ...record, ...original.data } as typeof record)
              : record;
          const extra = await hooks.before?.(actual, context);
          if (extra === false) return false;
          return extra && typeof extra === 'object'
            ? { data: { ...actual, ...extra.data } }
            : original;
        },
        after: async (record, context) => {
          await originalCreate?.after?.(record, context);
          await hooks.after?.(record, context);
        },
      },
    },
  };
  try {
    // createTransactionAuth 同步复制 options；新实例持有本次 hook 对象。
    return operation();
  } finally {
    auth.options.databaseHooks = previous;
  }
}
