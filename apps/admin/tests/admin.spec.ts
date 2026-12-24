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

test("AI 提示词：固定任务、完整发布与冲突时重新读取", async ({ page }) => {
  await login(page)
  const tasks = [
    "translation",
    "summary",
    "article_qa",
    "article_summary",
    "library_qa",
    "library_summary",
    "custom_question",
  ]
  let revision = 0
  let templates = tasks.map((task) => ({
    task,
    template: null as string | null,
  }))
  let writes = 0
  let failReload = false
  await page.route("**/api/v1/admin/ai-prompts", (route) => {
    if (route.request().method() === "GET") {
      return failReload
        ? route.fulfill({
            status: 500,
            json: {
              error: { code: "INTERNAL_SERVER_ERROR", message: "内部错误" },
            },
          })
        : route.fulfill({ json: { data: { revision, templates } } })
    }
    expect(route.request().method()).toBe("PUT")
    const body = route.request().postDataJSON()
    writes++
    if (writes === 1) {
      expect(body).toEqual({
        revision: 0,
        templates: tasks.map((task) => ({ task, template: `草稿 ${task}` })),
      })
      revision = 1
      templates = tasks.map((task) => ({ task, template: `远程 ${task}` }))
      failReload = true
      return route.fulfill({
        status: 409,
        json: { error: { code: "AI_PROMPT_CONFLICT", message: "修订冲突" } },
      })
    }
    expect(body).toEqual({
      revision: 1,
      templates: templates.map((row) =>
        row.task === "translation"
          ? { ...row, template: "新的翻译提示词" }
          : row
      ),
    })
    templates = body.templates
    return route.fulfill({
      json: { data: { revision: ++revision, templates } },
    })
  })
  await page.getByRole("link", { name: "AI 任务提示词" }).click()
  await expect(page.getByRole("textbox")).toHaveCount(7)
  const translation = page.getByRole("textbox", {
    name: "翻译 · translation",
    exact: true,
  })
  const publish = page.getByRole("button", { name: "发布提示词" })
  await expect(translation).toHaveValue("")
  await translation.fill("只有一项")
  await publish.click()
  await expect(page.getByRole("alert")).toHaveText("七项模板均须填写非空内容。")
  for (const task of tasks) {
    await page.locator(`textarea[name="${task}"]`).fill(`草稿 ${task}`)
  }
  await publish.click()
  await expect(page.getByRole("alert")).toContainText("修订冲突")
  await expect(translation).toHaveValue("草稿 translation")
  await expect(publish).toBeDisabled()
  failReload = false
  await page.getByRole("button", { name: "重新读取" }).click()
  await expect(translation).toHaveValue("远程 translation")
  await expect(page.getByText("当前修订 1")).toBeVisible()
  await translation.fill("新的翻译提示词")
  await publish.click()
  await expect(page.getByRole("status")).toHaveText("已发布修订 2。")
  await expect(publish).toBeDisabled()
})

test("AI 钱包：查询余额、幂等重试发放、发行与停用点数码", async ({ page }) => {
  await login(page)
  const userId = "wallet-test-user"
  const createdAt = "2026-12-23T00:00:00.000Z"
  const entry = {
    id: crypto.randomUUID(),
    entryType: "purchase_grant",
    category: "grant",
    giftDelta: 0,
    purchasedDelta: 1500,
    createdAt,
  }
  let requestId: string | undefined
  await page.route(`**/api/v1/admin/ai-wallets/${userId}`, (route) =>
    route.fulfill({
      json: {
        data: {
          wallet: {
            eligible: true,
            unitScale: 500,
            giftUnits: 125,
            purchasedUnits: requestId ? 2500 : 1000,
            reservedGiftUnits: 1,
            reservedPurchasedUnits: 50,
            period: null,
          },
          ledger: requestId ? [entry] : [],
        },
      },
    })
  )
  await page.route(`**/api/v1/admin/ai-wallets/${userId}/grants`, (route) => {
    const body = route.request().postDataJSON()
    expect(route.request().method()).toBe("POST")
    if (!requestId) {
      expect(body).toEqual({
        points: 3,
        requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      })
      requestId = body.requestId
      return route.abort()
    }
    expect(body).toEqual({ points: 3, requestId })
    return route.fulfill({ json: { data: entry } })
  })
  const code = {
    id: crypto.randomUUID(),
    suffix: "abcd",
    units: 2500,
    createdAt,
    expiresAt: null,
    status: "active",
  }
  const secret = "AI-0000000000000000000000000000abcd"
  let issued = false
  await page.route("**/api/v1/admin/ai-purchase-codes", (route) => {
    if (route.request().method() === "GET")
      return route.fulfill({ json: { data: issued ? [code] : [] } })
    expect(route.request().method()).toBe("POST")
    expect(route.request().postDataJSON()).toEqual({ points: 5 })
    issued = true
    return route.fulfill({ json: { data: { ...code, code: secret } } })
  })
  await page.route(
    `**/api/v1/admin/ai-purchase-codes/${code.id}/disable`,
    (route) => {
      expect(route.request().method()).toBe("PATCH")
      code.status = "disabled"
      return route.fulfill({ json: { data: code } })
    }
  )
  await page.getByRole("link", { name: "AI 点数钱包" }).click()
  await page.getByLabel("账号 ID").fill(userId)
  await page.getByRole("button", { name: "查询钱包" }).click()
  await expect(page.getByText("0.25 点", { exact: true })).toBeVisible()
  await expect(page.getByText("2 点", { exact: true })).toBeVisible()
  await page.getByLabel("购买点数").fill("3")
  await page.getByRole("button", { name: "人工发放" }).click()
  await page.getByRole("button", { name: "确认发放" }).click()
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText(
    "尚未确认"
  )
  await page.getByRole("button", { name: "取消" }).click()
  await page.getByRole("button", { name: "重试原发放请求" }).click()
  await page.getByRole("button", { name: "确认发放" }).click()
  await expect(page.getByText("5 点", { exact: true })).toBeVisible()
  await expect(page.getByText(entry.id)).toBeVisible()

  await page.getByRole("button", { name: "发行点数码" }).click()
  await page.getByRole("dialog").getByLabel("购买点数").fill("5")
  await page.getByRole("button", { name: "确认发行" }).click()
  await expect(page.getByRole("dialog").getByText(secret)).toBeVisible()
  await page.getByRole("button", { name: "已保存，关闭" }).click()
  await expect(page.getByText(secret)).toHaveCount(0)
  await page.getByRole("button", { name: "停用尾号 abcd 的点数码" }).click()
  await page.getByRole("button", { name: "确认停用" }).click()
  await expect(
    page.getByRole("table", { name: "最近 100 个点数码" }).getByText("已停用")
  ).toBeVisible()
})

test("AI 钱包冲正：明确确认、断线原请求重试、冲突不扣点", async ({ page }) => {
  await login(page)
  const userId = "reversal-test-user"
  const grant = {
    id: crypto.randomUUID(),
    entryType: "purchase_grant",
    category: "grant",
    giftDelta: 0,
    purchasedDelta: 2000,
    createdAt: "2026-12-23T00:00:00.000Z",
  }
  const codeGrant = { ...grant, id: crypto.randomUUID() }
  const reversal = {
    ...grant,
    id: crypto.randomUUID(),
    entryType: "adjustment",
    category: "adjustment",
    purchasedDelta: -1000,
    createdAt: "2026-12-23T00:01:00.000Z",
  }
  const requests: { grantId: string; points: number }[] = []
  let committed = false
  await page.route("**/api/v1/admin/ai-purchase-codes", (route) =>
    route.fulfill({ json: { data: [] } })
  )
  await page.route(`**/api/v1/admin/ai-wallets/${userId}`, (route) =>
    route.fulfill({
      json: {
        data: {
          wallet: {
            eligible: false,
            unitScale: 500,
            giftUnits: 0,
            purchasedUnits: committed ? 3000 : 4000,
            reservedGiftUnits: 0,
            reservedPurchasedUnits: 0,
            period: null,
          },
          ledger: committed ? [reversal, grant, codeGrant] : [grant, codeGrant],
        },
      },
    })
  )
  await page.route(
    `**/api/v1/admin/ai-wallets/${userId}/reversals`,
    (route) => {
      expect(route.request().method()).toBe("POST")
      const body = route.request().postDataJSON()
      requests.push(body)
      if (body.grantId === codeGrant.id || body.points !== 2) {
        return route.fulfill({
          status: 409,
          json: {
            error: {
              code: "AI_WALLET_CONFLICT",
              message: "入账操作冲突或可冲正余额不足。",
            },
          },
        })
      }
      if (committed) return route.fulfill({ json: { data: reversal } })
      committed = true
      return route.abort()
    }
  )
  await page.getByRole("link", { name: "AI 点数钱包" }).click()
  await page.getByLabel("账号 ID").fill(userId)
  await page.getByRole("button", { name: "查询钱包" }).click()
  await expect(page.getByText("8 点", { exact: true })).toBeVisible()
  await page.getByText("追加人工发放冲正", { exact: true }).click()
  const grantId = page.getByLabel("原人工发放流水 ID")
  const points = page.getByLabel("冲正点数")
  const review = page.getByRole("button", { name: "核对冲正" })
  const dialog = page.getByRole("dialog", { name: "确认追加购买点冲正" })
  await grantId.fill(grant.id.toUpperCase())
  await points.fill("5")
  await review.click()
  await expect(page.getByRole("alert")).toContainText("超过原发放")
  await expect(dialog).toHaveCount(0)
  await points.fill("2")
  await review.click()
  await expect(dialog).toContainText(userId)
  await expect(dialog).toContainText(grant.id)
  await expect(dialog).toContainText("扣回 2 点")
  await expect(dialog).toContainText("不修改原记录，也不退款")
  expect(requests).toEqual([])
  await dialog.getByRole("button", { name: "取消" }).click()
  expect(requests).toEqual([])
  await review.click()
  await dialog.getByRole("button", { name: "确认冲正" }).click()
  await expect(dialog.getByRole("alert")).toContainText("尚未确认")
  await dialog.getByRole("button", { name: "取消" }).click()
  await expect(review).toBeDisabled()
  await expect(
    page.getByRole("button", { name: "人工发放", exact: true })
  ).toBeDisabled()
  await page.getByRole("button", { name: "重试原冲正请求" }).click()
  await expect(dialog).toContainText("扣回 2 点")
  await dialog.getByRole("button", { name: "重试冲正" }).click()
  await expect(page.getByRole("status")).toContainText(
    `已确认冲正 2 点。冲正流水 ID：${reversal.id}`
  )
  await expect(page.getByText("6 点", { exact: true })).toBeVisible()
  const ledger = page.getByRole("table", { name: "最近 100 条点数流水" })
  await expect(ledger.getByText(grant.id, { exact: true })).toBeVisible()
  await expect(ledger.getByText(reversal.id, { exact: true })).toHaveCount(1)
  expect(requests).toEqual(Array(2).fill({ grantId: grant.id, points: 2 }))

  await grantId.fill(codeGrant.id)
  await review.click()
  await dialog.getByRole("button", { name: "确认冲正" }).click()
  await expect(dialog.getByRole("alert")).toContainText(
    "可确认未消费的余额不足"
  )
  await dialog.getByRole("button", { name: "取消" }).click()
  await expect(page.getByText("6 点", { exact: true })).toBeVisible()
  await expect(ledger.getByText(reversal.id, { exact: true })).toHaveCount(1)
  expect(requests.at(-1)).toEqual({ grantId: codeGrant.id, points: 2 })
})

test("AI 用量：切换月份、核对站点账单、显示每千点成本", async ({ page }) => {
  await login(page)
  await page.getByRole("link", { name: "AI 用量与成本" }).click()
  await expect(page.getByText("本月暂无站点调用")).toBeVisible()
  let costFen: number | null = null
  let revision = 0
  let billWrites = 0
  const providerId = crypto.randomUUID()
  await page.route("**/ai-wallet-usage?month=2025-02", (route) =>
    route.fulfill({
      json: {
        data: {
          month: "2025-02",
          unitScale: 500,
          categories: [
            {
              category: "generation",
              requests: 2,
              settled: 1,
              released: 1,
              reserved: 0,
              chargedUnits: 250000,
            },
            {
              category: "embedding_index",
              requests: 1,
              settled: 1,
              released: 0,
              reserved: 0,
              chargedUnits: 250,
            },
            {
              category: "embedding_query",
              requests: 1,
              settled: 0,
              released: 0,
              reserved: 1,
              chargedUnits: 0,
            },
          ],
        },
      },
    })
  )
  await page.route("**/ai-usage?month=2025-02", (route) =>
    route.fulfill({
      json: {
        data: {
          month: "2025-02",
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
              revision,
              costFen,
            },
          ],
        },
      },
    })
  )
  await page.route("**/ai-usage/cost", (route) => {
    expect(route.request().method()).toBe("PUT")
    const body = route.request().postDataJSON()
    expect(body).toEqual({
      month: "2025-02",
      providerId,
      costFen: [125, 125, 0, null][billWrites],
      revision,
    })
    if (++billWrites === 1) {
      costFen = 250
      revision++
      return route.fulfill({
        status: 409,
        json: {
          error: {
            code: "AI_CONFIG_CONFLICT",
            message: "配置已更改，请重新加载。",
          },
        },
      })
    }
    costFen = body.costFen
    return route.fulfill({ json: { data: { ...body, revision: ++revision } } })
  })
  await page.getByLabel("统计月份").fill("2025-02")
  await expect(page.getByText("待核账", { exact: true })).toBeVisible()
  const categories = page.getByRole("table", { name: "钱包分类用量" })
  await expect(
    categories.getByRole("row", { name: /官方生成/ }).getByRole("cell")
  ).toHaveText(["官方生成", "2", "1", "1", "0", "500"])
  await expect(
    categories.getByRole("row", { name: /向量索引/ }).getByRole("cell")
  ).toHaveText(["向量索引", "1", "1", "0", "0", "0.5"])
  await expect(
    categories.getByRole("row", { name: /向量检索/ }).getByRole("cell")
  ).toHaveText(["向量检索", "1", "0", "0", "1", "0"])
  await page.getByRole("button", { name: "录入账单" }).click()
  await page.getByLabel("账单金额（元）").fill("1.25")
  await page.getByRole("button", { name: "保存账单" }).click()
  const bill = page.getByRole("dialog")
  await expect(bill.getByRole("alert")).toContainText("核对最新金额")
  await expect(bill.getByRole("button", { name: "保存账单" })).toBeDisabled()
  await bill.getByRole("button", { name: "关闭", exact: true }).last().click()
  const modify = page.getByRole("button", { name: "修改账单" })
  await modify.click()
  const amount = bill.getByLabel("账单金额（元）")
  const save = bill.getByRole("button", { name: "保存账单" })
  await expect(amount).toHaveValue("2.50")
  await amount.fill("1.25")
  await save.click()
  await expect(bill).toBeHidden()
  await expect(page.getByText("¥2.50", { exact: true })).toBeVisible()
  await modify.click()
  await amount.fill("0")
  await save.click()
  await modify.click()
  await expect(amount).toHaveValue("0.00")
  await amount.clear()
  await save.click()
  await expect(page.getByText("待核账", { exact: true })).toBeVisible()
  expect(billWrites).toBe(4)
  await page.setViewportSize({ width: 390, height: 844 })
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth
    )
  ).toBe(true)
})

test("AI 生成服务：统一模型、固定费率、排序、密钥及停用", async ({ page }) => {
  await login(page)
  await page.getByRole("link", { name: "AI 生成服务" }).click()
  const save = async () => {
    await page.getByRole("button", { name: "保存配置" }).click()
    await page.getByRole("button", { name: "确认保存" }).click()
    await expect(page.getByText("AI 生成配置已保存")).toBeVisible()
  }
  await page.getByLabel("开启官方 AI").check()
  await page.getByLabel("统一模型").fill("example-1")
  await expect(
    page.getByText(/每 500 个非空白 Unicode 码点折合 1 点/)
  ).toBeVisible()
  await expect(page.getByLabel(/输入单价|输出单价/)).toHaveCount(0)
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
  await expect(
    page.getByText(/每 500 个非空白 Unicode 码点折合 1 点/)
  ).toBeVisible()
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
  await expect(
    page.getByText(/每 500 个非空白 Unicode 码点折合 1 点/)
  ).toBeVisible()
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
  await expect(page.getByRole("link", { name: "AI 任务提示词" })).toHaveCount(0)
  await expect(page.getByRole("link", { name: "AI 点数钱包" })).toHaveCount(0)
  await expect(page.getByRole("link", { name: "AI 用量与成本" })).toHaveCount(0)
  await expect(page.getByRole("link", { name: "官网配置" })).toHaveCount(0)
  await expect(
    page.getByRole("heading", { name: "用户管理", exact: true })
  ).toBeVisible()
  await expect(
    page.getByRole("link", { name: "兑换码", exact: true })
  ).toHaveCount(0)
  const forbidden = await page.evaluate(async () => {
    const response = await fetch("/api/v1/admin/redemption-codes", {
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
  await page.route("**/api/v1/admin/users?*", (route) =>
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
  await page.unroute("**/api/v1/admin/users?*")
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

test("移动端抽屉导航、桌面/窄屏切换与全页面零横向溢出", async ({ page }) => {
  // 登录页窄屏无横向溢出
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto("/")
  await expect(page.getByRole("heading", { name: "登录管理后台" })).toBeVisible()
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
  ).toBe(true)

  // 桌面端登录并检查桌面壳层可见性
  await page.setViewportSize({ width: 1440, height: 900 })
  await login(page)
  await expect(page.locator(".sidebar")).toBeVisible()
  await expect(page.locator(".mobile-menu-trigger")).toBeHidden()
  await expect(page.locator(".mobile-signout")).toBeHidden()

  // 模拟完整监控图表数据，验证 12 组 Recharts 图表在移动端不溢出
  const nowSec = Math.floor(Date.now() / 1000)
  const samplePoint = (offsetMin: number) => ({
    ts: nowSec - offsetMin * 60,
    cpuTotal: 28.4,
    cpuUser: 18.2,
    cpuSystem: 6.1,
    cpuIowait: 3.4,
    cpuSteal: 0.7,
    load1: 0.62,
    load5: 0.55,
    load15: 0.48,
    memUsedBytes: 1_800_000_000,
    memCachedBytes: 720_000_000,
    memUsedPercent: 45.2,
    swapUsedBytes: 16_000_000,
    diskReadBps: 120_000,
    diskWriteBps: 450_000,
    diskReadIops: 12.4,
    diskWriteIops: 34.8,
    netRxBps: 88_000,
    netTxBps: 142_000,
    tcpEstablished: 42,
    tcpTimeWait: 11,
    tcpCloseWait: 0,
    tcpListen: 8,
    apiRssBytes: 190_000_000,
    apiCpuPercent: 4.5,
    apiFdCount: 96,
    crdtRssBytes: 110_000_000,
    crdtCpuPercent: 2.1,
    crdtFdCount: 64,
    caddyRssBytes: 62_000_000,
    caddyCpuPercent: 1.3,
    caddyFdCount: 48,
    sysFdAllocated: 1820,
    sysFdMax: 65536,
    sseActive: 18,
    sseMaxGlobal: 3500,
    sseRatio: 18 / 3500,
    dbWriteCount: 240,
    dbWriteSlowCount: 0,
    dbWriteP95Ms: 4.2,
    dbWriteMaxMs: 11.8,
    libraryDbBytes: 42_000_000,
    libraryWalBytes: 1_200_000,
    accountDbBytes: 8_400_000,
    accountWalBytes: 320_000,
    http1mTotal: 125,
    http1m429: 0,
    http1m5xx: 0,
    http1m502: 0,
  })
  await page.route("**/ops/metrics*", (route) =>
    route.fulfill({
      json: {
        data: {
          available: true,
          range: "1h",
          updatedAt: new Date().toISOString(),
          host: {
            hostname: "folinel-prod-01",
            kernel: "6.8.0-generic",
            cpuCores: 4,
            memTotalBytes: 4_000_000_000,
            diskTotalBytes: 80_000_000_000,
            diskPath: "/",
            uptimeSeconds: 864000,
          },
          latest: {
            level: "ok",
            alerts: [],
            point: samplePoint(0),
            storage: {
              diskUsedPercent: 36.5,
              diskUsedBytes: 29_200_000_000,
              diskFreeBytes: 50_800_000_000,
              inodeUsedPercent: 8.2,
            },
            caddyWindow5m: { total: 640, status429: 0, status5xx: 0 },
            services: {
              "lateron.service": {
                activeState: "active",
                mainPid: 1201,
                cpuPercent: 4.5,
                rssBytes: 190_000_000,
                threads: 12,
                fdCount: 96,
              },
            },
          },
          points: [samplePoint(10), samplePoint(5), samplePoint(0)],
        },
      },
    })
  )

  // 切换至 390px 手机端验证抽屉开关与自动收起
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.locator(".sidebar")).toBeHidden()
  await expect(page.locator(".mobile-menu-trigger")).toBeVisible()
  await expect(page.locator(".mobile-signout")).toBeVisible()

  await page.getByRole("button", { name: "打开导航菜单", exact: true }).click()
  const drawer = page.getByRole("dialog")
  await expect(drawer).toBeVisible()
  await drawer.getByRole("link", { name: "资源监控", exact: true }).click()
  await expect(drawer).toBeHidden()
  await expect(page.getByRole("heading", { name: "资源监控" })).toBeVisible()

  // 抽屉打开时恢复桌面视口应自动收起
  await page.getByRole("button", { name: "打开导航菜单", exact: true }).click()
  await expect(drawer).toBeVisible()
  await page.setViewportSize({ width: 1280, height: 900 })
  await expect(drawer).toBeHidden()

  // 逐页校验 390px 移动端与 768px 平板端无横向文档溢出
  const routes: Array<[string, string]> = [
    ["#users", "用户管理"],
    ["#codes", "兑换码"],
    ["#domains", "邮箱域名"],
    ["#audit", "操作审计"],
    ["#ai", "AI 生成服务"],
    ["#ai-prompts", "AI 任务提示词"],
    ["#ai-usage", "AI 用量与成本"],
    ["#ai-wallet", "AI 点数钱包"],
    ["#vectors", "向量服务"],
    ["#site", "官网配置"],
    ["#metrics", "资源监控"],
    ["#alerts", "运维告警通知"],
    ["#backups", "异地热备份"],
  ]

  for (const viewport of [
    { width: 390, height: 844 },
    { width: 768, height: 1024 },
  ]) {
    await page.setViewportSize(viewport)
    for (const [hash, heading] of routes) {
      await page.evaluate((target) => {
        location.hash = target
      }, hash)
      await expect(
        page.getByRole("heading", { name: heading, level: 1, exact: true })
      ).toBeVisible()
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }))
      expect(
        overflow.scrollWidth,
        `${hash} at ${viewport.width}px overflowed (${overflow.scrollWidth} > ${overflow.innerWidth})`
      ).toBeLessThanOrEqual(overflow.innerWidth)
    }
  }

  await logout(page)
})
