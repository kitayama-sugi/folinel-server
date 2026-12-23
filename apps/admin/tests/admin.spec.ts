import { test, expect, type Page } from "@playwright/test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

type Account = { email: string; password: string; id: string }
function account(name: string): Account {
  return JSON.parse(
    readFileSync(
      join(process.env.FOLINEL_ADMIN_E2E_DIRECTORY!, "credentials.json"),
      "utf8"
    )
  )[name]
}
async function login(page: Page, name = "owner") {
  const user = account(name)
  await page.goto("/")
  await page.getByLabel("邮箱", { exact: true }).fill(user.email)
  await page.getByLabel("密码", { exact: true }).fill(user.password)
  await page.getByRole("button", { name: "登录", exact: true }).click()
}
async function openReader(page: Page) {
  await page.getByPlaceholder("搜索名称或邮箱").fill("reader@example.test")
  await page.getByRole("button", { name: "查询", exact: true }).click()
  await page
    .getByRole("button", { name: "查看 reader@example.test", exact: true })
    .click()
  await expect(page.getByRole("heading", { name: "用户详情" })).toBeVisible()
  await expect(page.getByText("林间读者", { exact: true })).toBeVisible()
}
async function logout(page: Page) {
  await page.getByRole("button", { name: "退出登录", exact: true }).click()
  await expect(
    page.getByRole("heading", { name: "登录管理后台" })
  ).toBeVisible()
}

test("AI 用量：切换月份、核对站点账单、显示每千点成本", async ({ page }) => {
  await login(page)
  await page.getByRole("link", { name: "AI 用量与成本" }).click()
  await expect(page.getByText("本月暂无站点调用")).toBeVisible()
  let costFen: number | null = null
  const providerId = crypto.randomUUID()
  await page.route("**/ai-usage?month=2025-02", (route) =>
    route.fulfill({
      json: {
        data: {
          month: "2025-02",
          users: 1,
          daily: [
            {
              day: "2025-02-01",
              requests: 2,
              completed: 1,
              failed: 1,
              pending: 0,
              cancelled: 0,
              inputCharacters: 1000,
              outputCharacters: 120,
              chargedUnits: 500000,
            },
          ],
          providers: [
            {
              month: "2025-02",
              providerId,
              name: "测试站",
              calls: 3,
              tests: 1,
              failed: 1,
              cancelled: 0,
              inputCharacters: 1100,
              outputCharacters: 130,
              firstTextMs: 1200,
              firstTextCount: 2,
              latencyMs: 3600,
              revision: 0,
              costFen,
            },
          ],
        },
      },
    })
  )
  await page.route("**/ai-usage/cost", (route) => {
    const body = route.request().postDataJSON()
    expect(body).toEqual({
      month: "2025-02",
      providerId,
      costFen: 125,
      revision: 0,
    })
    costFen = body.costFen
    return route.fulfill({ json: { data: body } })
  })
  await page.getByLabel("统计月份").fill("2025-02")
  await expect(page.getByText("待核账", { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "录入账单" }).click()
  await page.getByLabel("账单金额（元）").fill("1.25")
  await page.getByRole("button", { name: "保存账单" }).click()
  await expect(page.getByText("¥2.50", { exact: true })).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth
    )
  ).toBe(true)
})

test("AI 生成服务：统一模型、计费、排序、密钥及停用", async ({ page }) => {
  await login(page)
  await page.getByRole("link", { name: "AI 生成服务" }).click()
  const save = async () => {
    await page.getByRole("button", { name: "保存配置" }).click()
    await page.getByRole("button", { name: "确认保存" }).click()
    await expect(page.getByText("AI 生成配置已保存")).toBeVisible()
  }
  await page.getByLabel("开启官方 AI").check()
  await page.getByLabel("统一模型").fill("example-1")
  await page.getByLabel("输入单价").fill("5")
  await page.getByLabel("输出单价").fill("9")
  await page.getByLabel("单次输出上限").fill("1200")
  for (const name of ["first", "second"]) {
    await page.getByRole("button", { name: "添加站点" }).click()
    await page.getByLabel("站点名称").last().fill(name)
    await page
      .getByLabel("接口地址")
      .last()
      .fill(`https://${name}.example.test/v1`)
    await page.getByLabel("API Key").last().fill(crypto.randomUUID())
  }
  await page.getByLabel("上游模型标识").last().fill("other")
  await page.getByRole("button", { name: "保存配置" }).click()
  await expect(page.getByText(/站点模型必须与统一模型一致/)).toBeVisible()
  await page.getByLabel("上游模型标识").last().fill("vendor/example-1")
  await page.getByRole("button", { name: "上移站点 2" }).click()
  await save()
  await page.reload()
  await expect(page.getByLabel("站点名称").first()).toHaveValue("second")
  await expect(page.getByLabel("API Key").first()).toHaveValue("")
  await expect(page.getByLabel("单次输出上限")).toHaveValue("1200")
  await expect(page.getByLabel("输入单价")).toHaveValue("5")
  await page.route("**/ai-providers/*/test", (route) =>
    route.fulfill({ json: { data: { firstTextMs: 40, latencyMs: 80 } } })
  )
  await page.getByRole("button", { name: "测试连接" }).first().click()
  await expect(page.getByText(/首字 40 ms/)).toBeVisible()
  await page.setViewportSize({ width: 390, height: 844 })
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth
    )
  ).toBe(true)
  await page.getByLabel("开启官方 AI").uncheck()
  await save()
})

test("向量服务：新增、排序、保存、刷新不回显密钥，允许清空站点", async ({
  page,
}) => {
  await login(page)
  await page.getByRole("link", { name: "向量服务" }).click()
  const save = async () => {
    await page.getByRole("button", { name: "保存配置" }).click()
    await page.getByRole("button", { name: "确认保存" }).click()
    await expect(page.getByText("向量配置已保存")).toBeVisible()
  }
  await page.getByLabel("每 1,000 个非空白字符扣除的点数").fill("2")
  for (const name of ["primary", "backup"]) {
    await page.getByRole("button", { name: "添加站点" }).click()
    await page.getByLabel("站点名称").last().fill(name)
    await page
      .getByLabel("接口地址")
      .last()
      .fill(`https://${name}.example.test/v1`)
    await page.getByLabel("API Key").last().fill(crypto.randomUUID())
  }
  await page.getByRole("button", { name: "上移站点 2" }).click()
  await save()
  await page.reload()
  await expect(page.getByLabel("站点名称").first()).toHaveValue("backup")
  await expect(page.getByLabel("API Key").first()).toHaveValue("")
  await page.setViewportSize({ width: 390, height: 844 })
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth
    )
  ).toBe(true)
  await page.getByLabel("启用", { exact: true }).first().uncheck()
  await save()
  await page.getByRole("button", { name: "删除站点 2" }).click()
  await page.getByRole("button", { name: "删除站点 1" }).click()
  await save()
  await expect(page.getByText("尚未配置站点。", { exact: false })).toBeVisible()
})

test("官网配置：发布下载、价格与跳转链接，刷新后保留，清空恢复默认", async ({
  page,
  request,
}) => {
  await login(page)
  await page.getByRole("link", { name: "官网配置" }).click()
  const publish = async () => {
    await page.getByRole("button", { name: "发布到官网" }).click()
    await page.getByRole("button", { name: "确认发布" }).click()
    await expect(page.getByText("已发布到官网")).toBeVisible()
  }
  const version = page.getByLabel("版本号", { exact: true })
  await page.getByLabel("更新日志链接").fill("javascript:alert(1)")
  await page.getByRole("button", { name: "发布到官网" }).click()
  await expect(page.getByLabel("更新日志链接")).toBeFocused()
  await page.getByRole("button", { name: "撤销修改" }).click()
  await expect(page.getByLabel("更新日志链接")).toHaveValue("")
  await version.fill("1.2.3")
  await page.getByLabel("更新日志链接").fill("/changelog")
  await page
    .getByLabel("macOS · Apple 芯片 下载链接")
    .fill("https://cdn.example.test/arm.dmg")
  await page.getByLabel("macOS · Apple 芯片 文件大小").fill("46 MB")
  await page.getByRole("button", { name: "定价与支付" }).click()
  await page.getByLabel("Pro 价格").fill("¥52")
  await page.getByLabel("隐藏原价").check()
  await page.getByLabel("早鸟标记").selectOption("false")
  await page.getByLabel("中包 推荐").selectOption("false")
  await page.getByLabel("中包 支付链接").fill("/pay/medium")
  await publish()
  expect(await (await request.get("/api/v1/pricing")).json()).toEqual({
    data: {
      pro: { price: "¥52", originalPrice: null, earlyBirdActive: false },
      packs: { medium: { featured: false, checkoutUrl: "/pay/medium" } },
    },
  })
  expect(
    await (await request.get("/api/v1/releases/latest")).json()
  ).toMatchObject({
    data: {
      version: "1.2.3",
      releaseNotesUrl: "/changelog",
      artifacts: {
        "macos-arm64": {
          url: "https://cdn.example.test/arm.dmg",
          size: "46 MB",
        },
      },
    },
  })
  await page.reload()
  await expect(version).toHaveValue("1.2.3")
  await page.setViewportSize({ width: 390, height: 844 })
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth
    )
  ).toBe(true)
  await page.getByLabel("macOS · Apple 芯片 下载链接").fill("")
  await page.getByRole("button", { name: "定价与支付" }).click()
  await expect(page.getByLabel("隐藏原价")).toBeChecked()
  await page.getByLabel("Pro 价格").fill("")
  await page.getByLabel("隐藏原价").uncheck()
  await page.getByLabel("早鸟标记").selectOption("")
  await page.getByLabel("中包 推荐").selectOption("")
  await page.getByLabel("中包 支付链接").fill("")
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth
    )
  ).toBe(true)
  await publish()
  expect(await (await request.get("/api/v1/pricing")).json()).toEqual({
    data: {},
  })
  const cleared = await (await request.get("/api/v1/releases/latest")).json()
  expect(cleared.data.artifacts).toEqual({})
})

test("真实登录、分页、筛选、详情与多次重登无需设备凭据", async ({ page }) => {
  await login(page)
  await expect(
    page.getByRole("heading", { name: "用户管理", exact: true })
  ).toBeVisible()
  await expect(page.getByText("共 25 条", { exact: false })).toBeVisible()
  await page.screenshot({
    path: "test-results/admin-users-desktop.png",
    fullPage: true,
  })
  await page.getByRole("button", { name: "下一页", exact: true }).click()
  await expect(page.getByText("第 2 页", { exact: false })).toBeVisible()
  await openReader(page)
  await expect(page.getByRole("heading", { name: "会员权益" })).toBeVisible()
  await expect(page.getByRole("heading", { name: "登录会话" })).toHaveCount(0)
  await expect(
    page.getByRole("button", { name: "设为管理员", exact: true })
  ).toBeVisible()
  await page.getByRole("button", { name: "关闭", exact: true }).click()
  await page.reload()
  await expect(
    page.getByRole("heading", { name: "用户管理", exact: true })
  ).toBeVisible()
  for (let i = 0; i < 2; i++) {
    await logout(page)
    await login(page)
    await expect(
      page.getByRole("heading", { name: "用户管理", exact: true })
    ).toBeVisible()
  }
  const status = await page.evaluate(async () => {
    const token = sessionStorage.getItem("folinel.admin.session.v1")
    const response = await fetch("/api/v1/account/devices", {
      headers: { authorization: `Bearer ${token}` },
    })
    return response.status
  })
  expect(status).toBe(404)
  await logout(page)
})

test("用户停用恢复、管理员任免及停用仍撤销基础会话", async ({
  page,
  browser,
}) => {
  const readerContext = await browser.newContext()
  const readerPage = await readerContext.newPage()
  await readerPage.goto("http://127.0.0.1:5175")
  const reader = account("reader")
  await readerPage.getByLabel("邮箱", { exact: true }).fill(reader.email)
  await readerPage.getByLabel("密码", { exact: true }).fill(reader.password)
  await readerPage.getByRole("button", { name: "登录", exact: true }).click()
  await expect(
    readerPage.getByRole("heading", { name: "此账号没有后台访问权限" })
  ).toBeVisible()
  await login(page)
  await openReader(page)
  await expect(
    page.getByRole("button", { name: "撤销", exact: true })
  ).toHaveCount(0)
  await page.getByRole("button", { name: "停用账号", exact: true }).click()
  await page
    .getByLabel("原因", { exact: true })
    .fill("隔离浏览器测试：验证停用流程")
  await page.getByRole("button", { name: "确认停用", exact: true }).click()
  await expect(
    page.getByRole("button", { name: "恢复账号", exact: true })
  ).toBeVisible()
  await readerPage.reload()
  await expect(
    readerPage.getByRole("heading", { name: "登录管理后台" })
  ).toBeVisible()
  await readerContext.close()
  await page.getByRole("button", { name: "恢复账号", exact: true }).click()
  await page.getByRole("button", { name: "确认恢复", exact: true }).click()
  await expect(
    page.getByRole("button", { name: "停用账号", exact: true })
  ).toBeVisible()
  await page.getByRole("button", { name: "设为管理员", exact: true }).click()
  await page.getByRole("button", { name: "确认调整", exact: true }).click()
  await expect(
    page.getByRole("button", { name: "撤销管理员", exact: true })
  ).toBeVisible()
  await page.getByRole("button", { name: "撤销管理员", exact: true }).click()
  await page.getByRole("button", { name: "确认调整", exact: true }).click()
  await expect(
    page.getByRole("button", { name: "设为管理员", exact: true })
  ).toBeVisible()
  await page.getByRole("button", { name: "关闭", exact: true }).click()
  await logout(page)
})

test("普通管理员限制、窄屏深色与普通账号拒绝", async ({ page }) => {
  await login(page, "manager")
  await expect(page.getByRole("link", { name: "AI 用量与成本" })).toHaveCount(0)
  await expect(page.getByRole("link", { name: "官网配置" })).toHaveCount(0)
  await expect(
    page.getByRole("heading", { name: "用户管理", exact: true })
  ).toBeVisible()
  await expect(
    page.getByRole("link", { name: "兑换码", exact: true })
  ).toHaveCount(0)
  const forbidden = await page.evaluate(async () => {
    const response = await fetch("/api/admin/v1/redemption-codes", {
      headers: {
        authorization: `Bearer ${sessionStorage.getItem("folinel.admin.session.v1")}`,
      },
    })
    return response.status
  })
  expect(forbidden).toBe(403)
  await page.goto("/#codes")
  await expect(
    page.getByRole("heading", { name: "用户管理", exact: true })
  ).toBeVisible()
  await openReader(page)
  await expect(
    page.getByRole("button", { name: "设为管理员", exact: true })
  ).toHaveCount(0)
  await page.getByRole("button", { name: "关闭", exact: true }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByLabel("外观").selectOption("dark")
  await page.screenshot({
    path: "test-results/admin-mobile-dark.png",
    fullPage: true,
  })
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth
    )
  ).toBe(true)
  await logout(page)
  await login(page, "reader")
  await expect(
    page.getByRole("heading", { name: "此账号没有后台访问权限" })
  ).toBeVisible()
  await logout(page)
})

test("生成Pro+一次性原文、查询和停用兑换码，域名增删与审计", async ({
  page,
}) => {
  await login(page)
  await page.getByRole("link", { name: "兑换码", exact: true }).click()
  await page.getByRole("button", { name: "生成兑换码", exact: true }).click()
  await page
    .getByRole("dialog")
    .getByRole("combobox", { name: "会员方案", exact: true })
    .selectOption("pro_plus")
  await page.getByLabel("数量", { exact: true }).fill("2")
  await page.getByRole("button", { name: "确认生成", exact: true }).click()
  await expect(
    page.getByRole("heading", { name: "兑换码已生成" })
  ).toBeVisible()
  await expect(page.getByLabel("生成的兑换码").locator("code")).toHaveCount(2)
  const codeText = await page.getByLabel("生成的兑换码").innerText()
  expect(codeText).toMatch(/^MEM-/)
  await page.getByRole("button", { name: "已保存，关闭", exact: true }).click()
  expect(
    await page.evaluate(() =>
      JSON.stringify({ ...localStorage, ...sessionStorage })
    )
  ).not.toContain("MEM-")
  await page
    .getByRole("button", { name: /^查看尾号/ })
    .first()
    .click()
  await page.getByRole("button", { name: "停用兑换码", exact: true }).click()
  await page
    .getByLabel("原因", { exact: true })
    .fill("隔离浏览器测试：验证停用")
  await page.getByRole("button", { name: "确认停用", exact: true }).click()
  await expect(
    page.getByRole("dialog").getByText("已停用", { exact: true })
  ).toBeVisible()
  await page.getByRole("button", { name: "关闭", exact: true }).click()
  await page.getByRole("link", { name: "邮箱域名", exact: true }).click()
  await page.getByRole("button", { name: "添加限制", exact: true }).click()
  await page
    .getByLabel("邮箱域名", { exact: true })
    .fill("blocked.example.test")
  await page.getByRole("button", { name: "确认添加", exact: true }).click()
  await expect(
    page.getByText("blocked.example.test", { exact: true })
  ).toBeVisible()
  await page
    .getByRole("button", { name: "移除 blocked.example.test", exact: true })
    .click()
  await page.getByRole("button", { name: "确认移除", exact: true }).click()
  await expect(
    page.getByText("blocked.example.test", { exact: true })
  ).toHaveCount(0)
  await page.getByRole("link", { name: "操作审计", exact: true }).click()
  await expect(page.locator("tbody tr").first()).toBeVisible()
  await page.getByLabel("操作类型", { exact: true }).fill("unknown.test")
  await page.getByRole("button", { name: "查询", exact: true }).click()
  await expect(
    page.getByText("暂无符合条件的记录", { exact: true })
  ).toBeVisible()
  await logout(page)
})

test("请求失败可重试，过期会话清除当前界面", async ({ page }) => {
  await login(page)
  await expect(
    page.getByRole("heading", { name: "用户管理", exact: true })
  ).toBeVisible()
  await page.route("**/api/admin/v1/users?*", (route) =>
    route.fulfill({
      status: 500,
      json: { error: { code: "INTERNAL_SERVER_ERROR", message: "内部错误" } },
    })
  )
  await page.getByRole("button", { name: "刷新列表", exact: true }).click()
  await expect(
    page.getByRole("button", { name: "重新加载", exact: true })
  ).toBeVisible()
  await expect(page.locator("tbody tr")).toHaveCount(0)
  await page.unroute("**/api/admin/v1/users?*")
  await page.getByRole("button", { name: "重新加载", exact: true }).click()
  await expect(page.locator("tbody tr").first()).toBeVisible()
  // 使用真实退出撤销服务端会话，再触发业务请求核验 401。
  await page.evaluate(async () => {
    const token = sessionStorage.getItem("folinel.admin.session.v1")
    await fetch("/api/auth/sign-out", {
      method: "POST",
      credentials: "omit",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: "{}",
    })
  })
  await page.getByRole("button", { name: "刷新列表", exact: true }).click()
  await expect(
    page.getByRole("heading", { name: "登录管理后台" })
  ).toBeVisible()
  expect(
    await page.evaluate(() =>
      sessionStorage.getItem("folinel.admin.session.v1")
    )
  ).toBeNull()
})

test("角色被撤销后及时隐藏管理数据，错误密码不建立会话", async ({
  page,
  browser,
}) => {
  const manager = account("manager")
  await page.goto("/")
  await page.getByLabel("邮箱", { exact: true }).fill(manager.email)
  await page
    .getByLabel("密码", { exact: true })
    .fill("isolated-invalid-password")
  await page.getByRole("button", { name: "登录", exact: true }).click()
  await expect(page.getByRole("alert")).toHaveText("邮箱或密码不正确。")
  expect(
    await page.evaluate(() =>
      sessionStorage.getItem("folinel.admin.session.v1")
    )
  ).toBeNull()
  await login(page, "manager")
  await expect(
    page.getByRole("heading", { name: "用户管理", exact: true })
  ).toBeVisible()
  const ownerContext = await browser.newContext({
    baseURL: "http://127.0.0.1:5175",
  })
  const ownerPage = await ownerContext.newPage()
  await login(ownerPage)
  await ownerPage.getByPlaceholder("搜索名称或邮箱").fill(manager.email)
  await ownerPage.getByRole("button", { name: "查询", exact: true }).click()
  await ownerPage
    .getByRole("button", { name: `查看 ${manager.email}`, exact: true })
    .click()
  await ownerPage
    .getByRole("button", { name: "撤销管理员", exact: true })
    .click()
  await expect(ownerPage.getByRole("dialog").last()).toBeFocused()
  await ownerPage.getByRole("button", { name: "确认调整", exact: true }).click()
  await expect(
    ownerPage.getByRole("button", { name: "设为管理员", exact: true })
  ).toBeVisible()
  await page.getByRole("button", { name: "刷新列表", exact: true }).click()
  await expect(
    page.getByRole("heading", { name: "此账号没有后台访问权限" })
  ).toBeVisible()
  await expect(page.locator("tbody tr")).toHaveCount(0)
  await ownerPage
    .getByRole("button", { name: "设为管理员", exact: true })
    .click()
  await ownerPage.getByRole("button", { name: "确认调整", exact: true }).click()
  await expect(
    ownerPage.getByRole("button", { name: "撤销管理员", exact: true })
  ).toBeVisible()
  await ownerPage.getByRole("button", { name: "关闭", exact: true }).click()
  await logout(ownerPage)
  await ownerContext.close()
  await logout(page)
})

test("会员详情展示当前档位和Pro／Pro+各自期限，不展示设备额度", async ({
  page,
}) => {
  await login(page)
  for (const sample of [
    {
      email: "reader@example.test",
      plan: "Free",
      expiry: "尚未开通 Pro",
    },
    {
      email: "member01@example.test",
      plan: "Pro",
      expiry: "Pro 到期时间：",
    },
    {
      email: "member07@example.test",
      plan: "Free",
      expiry: "Pro 已到期：",
    },
  ]) {
    await page.getByPlaceholder("搜索名称或邮箱").fill(sample.email)
    await page.getByRole("button", { name: "查询", exact: true }).click()
    await page
      .getByRole("button", { name: `查看 ${sample.email}`, exact: true })
      .click()
    const membership = page.locator(".membership-grid")
    await expect(page.locator(".membership-current")).toContainText(
      `当前方案：${sample.plan}`
    )
    await expect(page.locator(".membership-current")).not.toContainText("设备")
    await expect(
      membership.getByText(sample.expiry, {
        exact: sample.expiry === "尚未开通 Pro",
      })
    ).toBeVisible()
    await expect(membership).not.toContainText(/Max|Lifetime|赠点/)
    if (sample.plan === "Pro") {
      await page.screenshot({ path: "test-results/admin-pro-detail.png" })
    }
    await page.getByRole("button", { name: "关闭", exact: true }).click()
  }
  await page.getByRole("link", { name: "兑换码", exact: true }).click()
  await page.getByRole("button", { name: "生成兑换码", exact: true }).click()
  await expect(
    page.getByText(
      "Pro／Pro+ 按固定 24 小时天数续期。Pro+ 按开通日刷新月度 AI 点数，提前续费不额外发点。"
    )
  ).toBeVisible()
  await expect(page.getByLabel("会员天数")).toBeVisible()
  await expect(page.getByLabel("首次一次赠点")).toHaveCount(0)
  await page.getByRole("button", { name: "取消", exact: true }).click()
  await logout(page)
})
