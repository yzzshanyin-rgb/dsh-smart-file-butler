import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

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
    const page = await browser.newPage()
    const confirmAction = (label, accepted = true) => Promise.all([
      page.waitForEvent('dialog', { timeout: 5000 }).then((dialog) => accepted ? dialog.accept() : dialog.dismiss()),
      page.getByRole('button', { name: label }).first().click(),
    ])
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
      await confirmAction('恢复此备份')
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
    await page.getByPlaceholder('文件名关键字').fill('a.txt')
    await page.getByText('请先应用筛选').waitFor()
    assert.equal(await page.getByRole('button', { name: /预览本次扫描/ }).isDisabled(), true)
    await page.getByRole('button', { name: '查找', exact: true }).click()
    await page.getByRole('button', { name: '只预览匹配的 1 个文件' }).click()
    await page.getByRole('heading', { name: '操作预览' }).waitFor()
    assert.equal(await page.getByRole('textbox', { name: 'b.txt 的目标位置' }).count(), 0)
    await page.getByRole('textbox', { name: 'a.txt 的目标位置' }).fill('临时/a.txt')
    await navigation.getByRole('button', { name: '重复文件' }).click()
    await page.getByRole('button', { name: '继续编辑' }).click()
    assert.equal(await page.getByRole('textbox', { name: 'a.txt 的目标位置' }).inputValue(), '临时/a.txt')
    await navigation.getByRole('button', { name: '重复文件' }).click()
    await page.getByRole('button', { name: '放弃更改' }).click()
    await page.getByRole('button', { name: '检测重复文件' }).click()
    await page.getByText(/建议保留 a.txt/).waitFor()
    await navigation.getByRole('button', { name: '整理预览' }).click()
    await page.getByRole('button', { name: '取消整理' }).click()
    await page.getByRole('heading', { name: '操作预览' }).waitFor({ state: 'hidden' })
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
    await confirmAction('确认执行', false)
    assert.equal(await readFile(join(input, 'a.txt'), 'utf8'), 'test only')

    await confirmAction('确认执行')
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
    await confirmAction('确认撤销')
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
    return true
  } finally {
    await browser.close()
  }
}
