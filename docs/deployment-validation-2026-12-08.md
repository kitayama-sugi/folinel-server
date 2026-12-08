# Git 部署准备与验证（2026-12-08）

本轮将已完成的存储压缩、串行上传回执、同步历史清理和运维脚本完整纳入 Git。按用户决定移除尚未发布的服务器 ZIP 备份模块；备份不存放在本站。

## 提交范围

- 保留正文／批注／位置压缩、新协议回执水位、过期游标恢复契约、认证与历史记录自动清理。
- 提交 `0007`／`0008` SQL、Drizzle snapshots 和 journal；新机自动创建完整数据库，已有库由部署脚本停服迁移。
- 删除未发布备份接口及其配置、错误映射和文档；重新生成 OpenAPI。增加 HTTP 404 与契约检查。
- 部署说明使用当前 `kitayama-sugi/folinel-server` 仓库，补齐 Python 3 等系统依赖、自动维护安装及新建／更新／搬家步骤。
- 部署前验证 Bun 的 Zstd 压缩解压能力。维护安装前检查 Python 3。
- 忽略 Python 缓存；真实环境变量、数据库、私钥及依赖目录不提交。

## 验证结果

- `bun run typecheck`：API 与管理端通过。
- `bun run lint`：API 与管理端通过。
- `bun run test`：44 个测试文件、1,322 项通过。
- `python3 -B -m unittest discover -s deploy/tests -v`：发布清理测试通过。
- `bash -n deploy/systemd.sh deploy/install-maintenance.sh`：通过。
- `bun run --cwd apps/api api:generate`：公开契约重新生成，不包含备份接口。

另将待提交的 Git tree 按 `deploy/systemd.sh` 的相同路径集合导出至临时目录，未复制本机 `.env` 或 `node_modules`，使用 Bun 1.4.4 进行生产安装：

```sh
bun install --frozen-lockfile --production --filter @folinel/api
```

从该独立目录执行并通过：

1. 显式初始化空 SQLite，重复执行升级无额外迁移；记录为9份迁移、0个账号。
2. 使用生产正文 codec 实际完成 Zstd 压缩与解压。
3. 运行现有 `tests/fixtures/sqlite-api-http.ts`，通过真实 HTTP 注册、登录、扫码、SSE 与内容同步检查。邮件使用测试替身，未实际发信；测试使用独立临时数据库。
4. 用正式 `src/index.ts` 入口启动 API，`/health` 返回200，备份列举／上传路径返回404。
5. SIGTERM 正常退出，SQLite `quick_check=ok`、外键错误0，未创建备份目录。

本轮验证没有另外创建一台全新 VPS，也没有在宿主安装 systemd／Caddy。新服务器仍需按 README 配置真实域名、SMTP 和 HTTPS；Git 推送不等于部署当前运行的服务器。本轮测试临时目录已自动删除。
