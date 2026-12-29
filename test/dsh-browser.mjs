import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { verifyScope } from './dsh-scope.mjs'

export async function verifyBrowser(port, serverLog, input, diagnostics = false) {
  const origin = `http://127.0.0.1:${port}`
  const entry = [...serverLog.matchAll(/https?:\/\/[^\s<>\u001b]+/gu)]
    .map(([value]) => { try { return new URL(value) } catch { return undefined } })
    .find((url) => url?.origin === origin && url.searchParams.has('token'))
  assert.ok(entry, 'DSH 未输出可用的本机登录链接')
  const unauthenticated = await fetch(`${origin}/smart-file-butler`, { redirect: 'manual' })
  assert.ok([401, 403].includes(unauthenticated.status), `未认证请求状态码 ${unauthenticated.status}`)

  const connect = new URL('/connect', origin)
  connect.searchParams.set('token', entry.searchParams.get('token'))
  const machine = await fetch(connect, { redirect: 'manual' })
  const machineCookie = machine.headers.getSetCookie()[0]?.split(';')[0]
  assert.ok(machineCookie, 'DSH 未签发测试 API 会话')
  const machineAccess = await fetch(`${origin}/smart-file-butler`, { headers: { cookie: machineCookie }, redirect: 'manual' })
  assert.equal(machineAccess.status, 403, 'API 会话必须无法访问管理界面')

  const require = createRequire(import.meta.url)
  const { chromium } = require(process.env.SFB_PLAYWRIGHT || 'playwright')
  const browser = await chromium.launch({
    executablePath: process.env.SFB_CHROME || undefined,
    headless: true,
    args: ['--disable-background-networking'],
  })
  try {
    const context = await browser.newContext()
    const page = await context.newPage()
    const confirmAction = async (label, okLabel) => {
      await page.getByRole('button', { name: label }).first().click()
      const dlg = page.getByRole('dialog')
      await dlg.waitFor()
      if (okLabel) await dlg.getByRole('button', { name: okLabel, exact: true }).click()
      else await dlg.locator('button').last().click()
    }
    await page.goto(entry.toString(), { waitUntil: 'domcontentloaded' })
    const link = page.getByRole('link', { name: '智能文件管家' })
    await link.waitFor()
    // An isolated DSH profile may still have the first-run modal over its page.
    assert.equal(await link.getAttribute('href'), '/smart-file-butler')
    const response = await page.goto(`${origin}/smart-file-butler`, { waitUntil: 'domcontentloaded' })
    assert.equal(response.status(), 200)
    if (diagnostics) {
      await page.getByText('数据库只读诊断').waitFor()
      await page.getByRole('heading', { name: '数据库备份' }).waitFor()
      assert.equal(await page.getByRole('button', { name: '目录与规则' }).isVisible(), false)
      await page.getByRole('button', { name: '校验备份' }).first().click()
      await page.getByText('备份完整性校验通过。').waitFor()
      await confirmAction('恢复此备份', '恢复备份')
      await page.getByText('已恢复数据库，请重启 DSH。').waitFor()
      assert.equal(await readFile(join(input, 'a.txt'), 'utf8'), 'test only')
      return true
    }
    await page.getByRole('heading', { name: '概览' }).waitFor()
    const badNonce = await page.evaluate(async () => {
      const res = await fetch('/smart-file-butler/api', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-SFB-Nonce': 'bad' },
        body: JSON.stringify({ action: 'approve', planId: 'arbitrary', approved: true }),
      })
      return res.status
    })
    assert.equal(badNonce, 403)
    const pageNonce = await page.locator('meta[name=sfb-nonce]').getAttribute('content')
    await page.context().addCookies([{ name: 'other_dev_service', value: 'changed', url: origin }])
    const crossSite = await page.request.post(`${origin}/smart-file-butler/api`, {
      data: { action: 'approve' },
      headers: { Origin: 'https://wrong-origin.test', 'Sec-Fetch-Site': 'cross-site', 'X-SFB-Nonce': pageNonce },
    })
    assert.equal(crossSite.status(), 403)

    const navigation = page.getByRole('navigation', { name: '文件管家' })
    await navigation.getByRole('button', { name: '目录与规则' }).click()
    await page.getByRole('heading', { name: '目录能力' }).waitFor()
    if (process.env.SFB_TEST_RESTRICTED) {
      await page.getByText(/系统拒绝写入所选目录/).waitFor()
      await navigation.getByRole('button', { name: '概览' }).click()
      await page.getByText('已允许整理 · 只能预览').waitFor()
      await page.getByRole('button', { name: '查看预览' }).first().click()
      await page.getByRole('heading', { name: '操作预览' }).waitFor()
      assert.equal(await page.getByRole('button', { name: '确认执行' }).count(), 0)
      assert.equal(await readFile(join(input, 'a.txt'), 'utf8'), 'test only')
      assert.equal(await readFile(join(input, 'b.txt'), 'utf8'), 'test only')
      return true
    }
    await page.getByText('此目录通过安全执行检测。').waitFor()
    await navigation.getByRole('button', { name: '扫描与分类' }).click()
    await page.getByLabel('修改日期自').fill('2026-12-31')
    await page.getByLabel('修改日期至').fill('2026-01-01')
    await page.getByRole('button', { name: '查找', exact: true }).click()
    await page.getByText('SFB_INVALID_ARGUMENT').waitFor()
    await page.getByRole('button', { name: '关闭提示' }).click()
    assert.ok(await page.getByRole('button', { name: '清除筛选' }).isEnabled())
    await navigation.getByRole('button', { name: '概览' }).click()
    await page.getByRole('heading', { name: '概览' }).waitFor()
    await navigation.getByRole('button', { name: '扫描与分类' }).click()
    assert.equal(await page.getByLabel('修改日期自').inputValue(), '')
    const button = (name) => page.getByRole('button', { name, exact: true })
    const requests = []
    page.on('request', (request) => {
      if (!request.url().endsWith('/smart-file-butler/api')) return
      const { action, scope, scanId } = request.postDataJSON()
      if (['plan', 'approve', 'execute'].includes(action)) requests.push({ action, scope, scanId })
    })
    await button('空文件').click()
    await page.getByText('没有符合条件的文件').waitFor()
    assert.equal(await page.getByLabel('最大大小', { exact: true }).inputValue(), '0')
    assert.equal(await page.getByLabel('最大大小单位', { exact: true }).inputValue(), '1')
    await button('大文件 ≥ 100 MiB').click()
    await button('移除最小大小 100 MiB').waitFor()
    assert.equal(await page.getByLabel('最小大小', { exact: true }).inputValue(), '100')
    assert.equal(await page.getByLabel('最小大小单位', { exact: true }).inputValue(), '1048576')
    assert.equal(await page.getByLabel('最大大小', { exact: true }).inputValue(), '')
    await button('空文件').click()
    await button('移除最大大小 0 B').waitFor()
    assert.equal(await page.getByLabel('最小大小', { exact: true }).inputValue(), '')
    await button('空文件').click()
    await page.getByText('匹配 2 / 2').waitFor()
    await button('文档 · 2').click()
    await button('移除分类 文档').waitFor()
    await button('.txt · 2').click()
    await button('移除扩展名 txt').waitFor()
    await button('.txt · 2').click()
    const sorted = page.waitForResponse((res) => res.url().endsWith('/smart-file-butler/api') &&
      res.request().postDataJSON().action === 'search' && res.request().postDataJSON().sort === 'size_desc')
    await page.getByLabel('排序方式').selectOption('size_desc')
    await sorted
    await page.locator('#panel[aria-busy="false"]').waitFor()
    await page.getByText('匹配 2 / 2').waitFor()
    await page.getByPlaceholder('文件名关键字').fill('a.txt')
    await page.getByText('请先应用筛选').waitFor()
    assert.equal(await button('空文件').isDisabled(), true)
    assert.equal(await button('只预览匹配的 2 个文件').isDisabled(), true)
    await page.getByPlaceholder('文件名关键字').press('Enter')
    await page.getByText('匹配 1 / 2').waitFor()
    await button('改用全部 2 个文件').click()
    await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click()
    assert.equal(requests.length, 0)
    await page.getByRole('button', { name: '只预览匹配的 1 个文件' }).click()
    await page.getByRole('heading', { name: '操作预览' }).waitFor()
    await page.getByText(/预览有效至/).waitFor()
    assert.equal(await page.getByRole('textbox', { name: 'b.txt 的目标位置' }).count(), 0)
    const target = page.getByRole('textbox', { name: 'a.txt 的目标位置' })
    const original = await target.inputValue()
    await target.fill('临时/a.txt')
    await page.getByText('本页有 1 项未保存，保存后更新统计。').waitFor()
    await button('还原 a.txt').click()
    assert.equal(await target.inputValue(), original)
    assert.equal(await page.getByText(/本页有 1 项未保存/).count(), 0)
    await button('日期序号重命名').click()
    assert.equal(requests.length, 1)
    assert.equal(await page.getByLabel('整理方式').inputValue(), 'rename')
    await page.getByText(/示例：a\.txt →/).waitFor()
    await button('按原范围生成').click()
    await page.getByText(/将整理 1 项/).waitFor()
    await page.locator('.metric').filter({ hasText: '重命名' }).getByText('1', { exact: true }).waitFor()
    assert.equal(requests.length, 2)
    assert.deepEqual(requests[0], requests[1])
    assert.equal(await page.getByRole('textbox', { name: 'b.txt 的目标位置' }).count(), 0)
    await button('取消全选').click()
    await page.getByText(/将整理 0 项/).waitFor()
    assert.equal(await button('确认执行').isDisabled(), true)
    await button('全选可用项').click()
    await page.getByText(/将整理 1 项/).waitFor()
    await target.fill('临时/a.txt')
    await navigation.getByRole('button', { name: '重复文件' }).click()
    await page.getByRole('button', { name: '继续编辑' }).click()
    assert.equal(await page.getByRole('textbox', { name: 'a.txt 的目标位置' }).inputValue(), '临时/a.txt')
    await navigation.getByRole('button', { name: '重复文件' }).click()
    await page.getByRole('button', { name: '放弃更改' }).click()
    await page.getByRole('button', { name: '检测重复文件' }).click()
    await page.getByText(/建议保留 a.txt/).waitFor()
    await page.locator('.metric').filter({ hasText: '涉及路径' }).getByText('2').waitFor()
    await page.locator('.metric').filter({ hasText: '理论冗余' }).getByText('9 B').waitFor()
    assert.equal(await button('全部').getAttribute('aria-pressed'), 'true')
    assert.equal(await button('复制路径').count(), 2)
    const [dupDownload] = await Promise.all([
      page.waitForEvent('download', { timeout: 5000 }),
      button('导出查重 JSON').click(),
    ])
    const dupJson = JSON.parse(await readFile(await dupDownload.path(), 'utf8'))
    assert.equal(dupJson.groupCount, 1)
    assert.equal(dupJson.totalPaths, 2)
    assert.equal(dupJson.totalRedundantBytes, 9)
    const dupReused = await page.request.get(dupDownload.url(), { headers: { 'Sec-Fetch-Site': 'same-origin' } })
    assert.equal(dupReused.status(), 403)
    await button('预览隔离副本').click()
    await page.getByRole('heading', { name: '操作预览' }).waitFor()
    await page.getByText(/重复文件隔离预览 · _待核对重复\//).waitFor()
    assert.equal(await page.getByRole('textbox', { name: 'b.txt 的目标位置' }).inputValue(), '_待核对重复/b.txt')
    assert.equal(await page.getByRole('textbox', { name: 'a.txt 的目标位置' }).count(), 0)
    await button('取消整理').click()
    await page.getByRole('heading', { name: '操作预览' }).waitFor({ state: 'hidden' })
    await navigation.getByRole('button', { name: '目录与规则' }).click()
    await button('新增规则').click()
    assert.equal(await page.locator('details').filter({ hasText: '高级匹配条件' }).evaluate((el) => el.open), false)
    await button('发票归档').click()
    await button('试算命中').click()
    await page.getByText('预计命中 0 / 2 个文件').waitFor()
    await button('取消').click()
    await page.getByText('预计命中 0 / 2 个文件').waitFor({ state: 'hidden' })
    await navigation.getByRole('button', { name: '整理预览' }).click()
    await page.getByLabel('已有预览').selectOption({ index: 1 })
    await button('重新选择范围').click()
    await page.getByText('已带入原范围，请核对条件后查找。').waitFor()
    assert.equal(await page.getByPlaceholder('文件名关键字').inputValue(), 'a.txt')
    await navigation.getByRole('button', { name: '整理预览' }).click()
    await button('取消整理').click()
    await button('取消整理').waitFor({ state: 'hidden' })
    await page.getByLabel('已有预览').selectOption({ index: 1 })
    await button('取消整理').click()
    await button('取消整理').waitFor({ state: 'hidden' })
    await navigation.getByRole('button', { name: '异常恢复', exact: true }).click()
    await page.getByRole('heading', { name: '中断与待核实批次' }).waitFor()
    await page.getByRole('button', { name: '创建数据库备份' }).click()
    await page.getByRole('button', { name: '校验备份' }).first().click()
    await page.getByText('备份完整性校验通过。').waitFor()
    await navigation.getByRole('button', { name: '概览' }).click()

    await page.getByRole('button', { name: '查看预览' }).first().click()
    await page.getByRole('heading', { name: '操作预览' }).waitFor()
    await page.getByRole('textbox', { name: 'a.txt 的目标位置' }).fill('整理/a.txt')
    const oldPreview = await page.getByRole('heading', { name: '操作预览' }).elementHandle()
    await page.getByRole('button', { name: '保存本页调整' }).click()
    await oldPreview.waitForElementState('hidden')
    const dialog = page.getByRole('dialog')
    assert.equal(await button('按原范围生成').count(), 0, '模型预览不能作为本地新预览的来源')
    await page.setViewportSize({ width: 390, height: 844 })
    await button('确认执行').click()
    await dialog.getByText('将整理 2 项，共 18 B').waitFor()
    assert.equal(await dialog.getByRole('button', { name: '取消' }).evaluate((el) => el === document.activeElement), true)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    assert.equal(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), true)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.activeElement.textContent === '确认执行')
    assert.equal(requests.length, 2)
    await page.setViewportSize({ width: 1280, height: 780 })
    assert.equal(await readFile(join(input, 'a.txt'), 'utf8'), 'test only')

    await button('确认执行').click()
    await button('确认整理 2 项').click()
    await page.getByRole('heading', { name: '整理结果' }).waitFor()
    await page.getByRole('button', { name: '生成撤销预览' }).waitFor()
    assert.equal(await readFile(join(input, '整理/a.txt'), 'utf8'), 'test only')
    assert.equal(await readFile(join(input, '文档/b.txt'), 'utf8'), 'test only')
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 5000 }),
      page.getByRole('button', { name: '导出 JSON 报告' }).click(),
    ])
    const exportResult = JSON.parse(await readFile(await download.path(), 'utf8'))
    assert.equal(exportResult.successCount, 2)
    assert.equal(exportResult.entries.length, 2)
    const reused = await page.request.get(download.url(), { headers: { 'Sec-Fetch-Site': 'same-origin' } })
    assert.equal(reused.status(), 403)
    await page.getByRole('button', { name: '生成撤销预览' }).click()
    await page.getByRole('heading', { name: '撤销预览' }).waitFor()
    await button('确认撤销').click()
    await dialog.getByText(/恢复原批次/).waitFor()
    await button('确认恢复 2 项').click()
    await page.getByRole('heading', { name: '撤销结果' }).waitFor()
    await page.getByText('已完成', { exact: true }).waitFor()
    assert.equal(await readFile(join(input, 'a.txt'), 'utf8'), 'test only')
    assert.equal(await readFile(join(input, 'b.txt'), 'utf8'), 'test only')
    await assert.rejects(readFile(join(input, '整理/a.txt')), { code: 'ENOENT' })

    let expired = false, checks = 0
    await page.route('**/smart-file-butler/api', async (route) => {
      const { action } = route.request().postDataJSON()
      if (expired && action === 'roots') {
        checks++
        // DSH 0.3 may deny a request before the plugin can send JSON.
        return route.fulfill({ status: 401, contentType: 'text/plain', body: 'unauthorized' })
      }
      if (action !== 'batch') return route.continue()
      const json = { data: { ...exportResult } }
      for (const key of ['selectedCount', 'unselectedCount', 'blockedCount']) delete json.data[key]
      return route.fulfill({ json })
    })
    await navigation.getByRole('button', { name: '操作历史' }).click()
    await button('撤销').click()
    await page.getByRole('button', { name: '撤销', exact: true, pressed: true }).waitFor()
    await page.locator('#panel[aria-busy="false"]').waitFor()
    assert.equal(await page.locator('tbody tr').count(), 1)
    assert.equal(await page.locator('tbody td').nth(1).textContent(), '撤销')
    await button('当前目录').click()
    await page.getByRole('button', { name: '当前目录', exact: true, pressed: true }).waitFor()
    await page.locator('#panel[aria-busy="false"]').waitFor()
    await page.getByRole('button', { name: '查看明细' }).first().waitFor()
    await button('全部类型').click()
    await page.getByRole('button', { name: '全部类型', exact: true, pressed: true }).waitFor()
    await page.locator('#panel[aria-busy="false"]').waitFor()
    assert.equal(await page.locator('tbody tr').count(), 2)
    await page.getByRole('button', { name: '查看明细' }).first().click()
    const skipped = page.locator('.metric').filter({ hasText: '已选但未执行' }).locator('strong')
    assert.equal(await skipped.textContent(), '—')
    expired = true
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.getByText('SFB_FORBIDDEN').waitFor()
    await page.getByRole('button', { name: '关闭提示' }).click()
    await page.waitForTimeout(5500)
    assert.equal(checks, 1)
    assert.ok(await page.locator('#problem').isHidden())
    await verifyScope(await context.newPage(), origin + '/smart-file-butler', input)
    return true
  } finally {
    await browser.close()
  }
}
