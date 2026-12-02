import * as prompts from '@clack/prompts';

function cancelled(): number {
  prompts.cancel('已取消初始化，未创建账号。');
  return 130;
}

export async function runSuperAdminInit(
  args = process.argv.slice(2),
): Promise<number> {
  if (args.length > 0 || !process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write(
      '请在交互式终端运行 bun run admin:init；此命令不接受参数或管道输入。\n',
    );
    return 1;
  }

  let runtime: typeof import('../src/db/sqlite/runtime') | undefined;
  let bootstrap: typeof import('../src/auth/bootstrap-super-admin') | undefined;
  try {
    runtime = await import('../src/db/sqlite/runtime');
    prompts.intro('初始化首个超级管理员');
    prompts.note(
      `文件：${JSON.stringify(runtime.sqlitePath())}`,
      '请核对目标 SQLite',
    );
    const targetConfirmed = await prompts.confirm({
      message: '确认在此数据库初始化超级管理员？',
      initialValue: false,
    });
    if (prompts.isCancel(targetConfirmed)) return cancelled();
    if (!targetConfirmed) {
      prompts.outro('未确认目标数据库，未创建账号。');
      return 0;
    }

    const { db } = runtime;
    await runtime.openDatabase();
    bootstrap = await import('../src/auth/bootstrap-super-admin');
    const configuredBootstrap = bootstrap;
    if (
      await db.transaction((transaction) =>
        configuredBootstrap.hasSuperAdmin(transaction),
      )
    ) {
      throw new bootstrap.SuperAdminBootstrapError('SUPER_ADMIN_EXISTS');
    }
    const { bootstrapEmailSchema, bootstrapPasswordSchema } = bootstrap;

    const email = await prompts.text({
      message: '超级管理员邮箱',
      validate: (value) =>
        bootstrapEmailSchema.safeParse(value).success
          ? undefined
          : '请输入有效邮箱（最多 254 个字符）。',
    });
    if (prompts.isCancel(email)) return cancelled();
    const password = await prompts.password({
      message: '设置密码（8–128 个字符）',
      mask: '*',
      validate: (value) =>
        bootstrapPasswordSchema.safeParse(value).success
          ? undefined
          : '密码长度必须为 8–128 个字符。',
    });
    if (prompts.isCancel(password)) return cancelled();
    const repeatedPassword = await prompts.password({
      message: '再次输入密码',
      mask: '*',
      validate: (value) =>
        value === password ? undefined : '两次密码不一致，请重新输入。',
    });
    if (prompts.isCancel(repeatedPassword)) return cancelled();
    const confirmed = await prompts.confirm({
      message: '确认邮箱归你控制，并新建已验证的 super_admin？不会发送验证码。',
      initialValue: false,
    });
    if (prompts.isCancel(confirmed)) return cancelled();
    if (!confirmed) {
      prompts.outro('已取消初始化，未创建账号。');
      return 0;
    }

    await bootstrap.initializeSuperAdmin(db, { email, password });
    prompts.outro('超级管理员已创建。请通过邮箱和密码登录；此命令不建立会话。');
    return 0;
  } catch (error) {
    const message =
      bootstrap && error instanceof bootstrap.SuperAdminBootstrapError
        ? error.message
        : '初始化未能确认成功，请检查数据库连接、迁移和认证配置后重新运行。';
    prompts.log.error(message);
    return 1;
  } finally {
    if (runtime) {
      try {
        await runtime.closeDatabase();
      } catch {
        prompts.log.error('数据库连接清理失败，请退出后重新运行命令。');
      }
    }
  }
}

if (import.meta.main) {
  process.exitCode = await runSuperAdminInit();
}
