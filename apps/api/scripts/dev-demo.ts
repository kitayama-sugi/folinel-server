import { startDevelopmentServer } from './lib/development-server';

try {
  const server = await startDevelopmentServer({ port: 8787 });
  process.stdout.write(
    `开发演示 API 已启动：127.0.0.1:8787\n已创建 25 个独立测试账号（含 Free、有效 Pro、到期 Pro 和停用账号）。\n管理员邮箱：owner@example.test\n随机密码请在本机凭据文件查看：${server.credentialsFile}\n停止服务后删除本次演示数据。管理页面另运行 bun run dev:admin。\n`,
  );
} catch {
  process.stderr.write('开发演示启动失败，请检查 8787 端口和本机临时目录。\n');
  process.exitCode = 1;
}
