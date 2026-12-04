import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

export async function verifyBrowser(port, serverLog, input) {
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
    await page.goto(entry.toString(), { waitUntil: 'domcontentloaded' })
    const link = page.getByRole('link', { name: '智能文件管家' })
    await link.waitFor()
    // An isolated DSH profile may still have the first-run modal over its page.
    assert.equal(await link.getAttribute('href'), '/smart-file-butler')
    const response = await page.goto(`${origin}/smart-file-butler`, { waitUntil: 'domcontentloaded' })
    assert.equal(response.status(), 200)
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
    const crossSite = await page.request.post(`${origin}/smart-file-butler/api`, {
      data: { action: 'approve' },
      headers: { Origin: 'https://wrong-origin.test', 'Sec-Fetch-Site': 'cross-site', 'X-SFB-Nonce': pageNonce },
    })
    assert.equal(crossSite.status(), 403)

    await page.getByRole('button', { name: '查看预览' }).first().click()
    await page.getByRole('heading', { name: '操作预览' }).waitFor()
    await page.getByRole('textbox', { name: 'a.txt 的目标位置' }).fill('整理/a.txt')
    await page.getByRole('button', { name: '保存本页调整' }).click()
    await page.getByRole('button', { name: '确认执行' }).waitFor()
    page.once('dialog', (dialog) => dialog.dismiss())
    await page.getByRole('button', { name: '确认执行' }).click()
    assert.equal(await readFile(join(input, 'a.txt'), 'utf8'), 'test only')

    page.once('dialog', (dialog) => dialog.accept())
    await page.getByRole('button', { name: '确认执行' }).click()
    await page.getByRole('heading', { name: '整理结果' }).waitFor()
    await page.getByRole('button', { name: '生成撤销预览' }).waitFor()
    assert.equal(await readFile(join(input, '整理/a.txt'), 'utf8'), 'test only')
    assert.equal(await readFile(join(input, '文档/b.txt'), 'utf8'), 'test only')
    await page.getByRole('button', { name: '生成撤销预览' }).click()
    await page.getByRole('heading', { name: '撤销预览' }).waitFor()
    page.once('dialog', (dialog) => dialog.accept())
    await page.getByRole('button', { name: '确认撤销' }).click()
    await page.getByRole('heading', { name: '撤销结果' }).waitFor()
    await page.getByText('已完成', { exact: true }).waitFor()
    assert.equal(await readFile(join(input, 'a.txt'), 'utf8'), 'test only')
    assert.equal(await readFile(join(input, 'b.txt'), 'utf8'), 'test only')
    await assert.rejects(readFile(join(input, '整理/a.txt')), { code: 'ENOENT' })
    return true
  } finally {
    await browser.close()
  }
}
