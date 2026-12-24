import assert from 'node:assert/strict'
import { chmod, mkdir, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Butler } from '../dist/butler.js'
import { settings } from '../dist/config.js'

// A second directory in the disposable DSH profile, never a user folder.
export async function verifyScope(page, url, input) {
  const path = join(input, '..', '范围测试')
  const butler = new Butler(settings({ stateDir: join(input, '..', 'state') }))
  const names = Array.from({ length: 31 }, (_, n) => `合同${n}.txt`).sort()
  const button = (name) => page.getByRole('button', { name, exact: true })
  const text = (value) => page.getByText(value, { exact: true }).waitFor()
  page.setDefaultTimeout(8000)
  try {
    await mkdir(path)
    const root = butler.authorize(path, 6, [], false, true)
    const scan = () => butler.waitForScan(butler.startScan(root.id).id)
    for (const name of names) await writeFile(join(path, name), 'abc')
    for (let n = 0; n < 26; n++) await writeFile(join(path, `其他${n}.txt`), Buffer.alloc(n))
    for (const delta of [-1, 0, 1]) {
      const file = join(path, `文件${delta}.bin`)
      await writeFile(file, '')
      await truncate(file, 104857600 + delta)
    }
    const denied = join(path, 'inaccessible.txt')
    await writeFile(denied, 'temporary', { mode: 0 })
    const first = await scan()
    assert.equal(first.status, 'partial')
    assert.equal(first.files, 60)
    await chmod(denied, 0o600)
    const after = new Date()
    after.setHours(0, 0, 0, 0)
    after.setDate(after.getDate() - 1)
    const scope = butler.search(first.id, { name: '合同', modifiedAfter: after.getTime() }).scope
    const initial = await butler.createPlan(first.id, { scope, extension: 'txt' })
    for (let n = 0; n < 20; n++) await scan()
    assert.ok(!butler.overview(root.id).scans.some((item) => item.id === first.id))
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await page.locator('#root').selectOption(root.id)
    await button('查看预览').first().click()
    await button('按原范围生成').waitFor()
    const extension = page.getByLabel('仅处理扩展名')
    assert.equal(await extension.isEditable(), false)
    assert.equal(await extension.inputValue(), 'txt')
    await button('重新选择范围').click()
    await text('已带入原范围，请核对条件后查找。')
    assert.equal(await page.getByLabel('扫描任务').inputValue(), first.id)
    assert.ok(await page.getByLabel('修改日期自').inputValue())
    await button('查找').click()
    await text('匹配 31 / 60')
    await button('下一页').click()
    await text('第 26–31 项，共 31 项')
    const partial = async (label) => {
      const request = page.waitForResponse((res) => res.url().endsWith('/smart-file-butler/api') &&
        res.request().postDataJSON().action === 'plan')
      await button(label).click()
      await page.getByRole('dialog').getByRole('button', { name: '继续预览已读取文件', exact: true }).click()
      const res = await request
      const args = res.request().postDataJSON()
      assert.equal(args.scanId, first.id)
      assert.equal(args.confirmPartial, true)
      const { data } = await res.json()
      if (label === '按原范围生成') {
        assert.equal(args.mode, 'rename')
        assert.equal(data.operationCount, 30, JSON.stringify([data.moves, data.renames, data.operations[0].target, data.operations[0].reason]))
      }
      assert.deepEqual(butler.plan(data.id).operations.map((op) => op.source), names)
      await page.waitForFunction((id) => document.querySelector('.plan-editor select')?.value === id, data.id)
      return args
    }
    await partial('只预览匹配的 31 个文件')
    await page.getByLabel('已有预览').selectOption(initial.id)
    await page.waitForFunction((id) => document.querySelector('.plan-editor select')?.value === id, initial.id)
    await page.getByLabel('整理方式').selectOption('rename')
    await page.getByPlaceholder('{date}_{seq}', { exact: true }).fill('新版{seq}')
    await writeFile(join(path, '新版001.txt'), 'occupied')
    const args = await partial('按原范围生成')
    assert.deepEqual(args.scope, scope)
    assert.equal(args.extension, 'txt')
    await text('将整理 30 项，共 90 B')
    for (const [label, count] of [['只看冲突', 1], ['只看已选', 30], ['全部', 31]]) {
      await button(label).click()
      await page.getByText(new RegExp('当前列表 ' + count + ' 项')).waitFor()
      if (label === '只看冲突') await page.locator('.badge--conflict').getByText('目标已存在', { exact: true }).waitFor()
      await button('确认执行').click()
      const dialog = page.getByRole('dialog')
      await dialog.getByText('将整理 30 项，共 90 B').waitFor()
      await dialog.getByText(/扫描结果不完整/).waitFor()
      await dialog.getByRole('button', { name: '取消', exact: true }).click()
    }
    assert.equal(butler.history(0, 1, root.id).length, 0)
    const odd = butler.search(first.id, { name: '合同', modifiedAfter: after.getTime() + 1 }).scope
    const timed = await butler.createPlan(first.id, { scope: odd })
    await button('概览').click()
    await button('查看预览').first().click()
    await button('重新选择范围').click()
    await text('含不可直接还原的条件，请重新确认范围并查找。')
    assert.equal(await page.getByLabel('修改日期自').inputValue(), '')
    assert.equal(await page.getByRole('button', { name: /预览匹配/ }).count(), 0)
    await button('概览').click()
    await page.getByRole('heading', { name: '概览' }).waitFor()
    await button('扫描与分类').click()
    await page.getByLabel('扫描任务').waitFor()
    assert.equal(await page.getByLabel('扫描任务').inputValue(), first.id)
    assert.equal(await page.getByText(/含不可直接还原的条件/).count(), 0)
    await text('匹配 60 / 60')
    await button('大文件 ≥ 100 MiB').click()
    await text('匹配 2 / 60')
    await button('空文件').click()
    await text('匹配 1 / 60')
    await text('其他0.txt')
    await button('空文件').click()
    await text('匹配 60 / 60')
    await button('重复文件').click()
    await page.getByLabel('最小字节数').fill('200000000')
    await button('检测重复文件').click()
    await page.getByText(/扫描不完整。仅统计/).waitFor()
    assert.equal(await page.getByText(/此次检测未发现重复/).count(), 0)

    // Simulate cleanup by another client, then a late search from a different root.
    const api = '**/smart-file-butler/api'
    await page.route(api, (route) => {
      const data = route.request().postDataJSON()
      if (data.action === 'scan-status' && data.scanId === first.id) {
        return route.fulfill({ status: 404, json: { error: { code: 'SFB_SCAN_NOT_FOUND' } } })
      }
      return route.continue()
    })
    await button('整理预览').click()
    await text('原扫描已失效')
    assert.equal(await page.getByLabel('已有预览').inputValue(), timed.id)
    await button('重新查找').click()
    await text('请重新选择扫描')
    assert.equal(await page.getByLabel('扫描任务').inputValue(), '')
    await page.unroute(api)
    await page.getByLabel('扫描任务').selectOption({ index: 1 })
    await text('匹配 61 / 61')
    let release
    const hold = new Promise((resolve) => { release = resolve })
    const pending = page.waitForRequest((req) => req.url().endsWith('/smart-file-butler/api') &&
      req.postDataJSON().name === '过期搜索')
    await page.route(api, async (route) => {
      if (route.request().postDataJSON().name === '过期搜索') await hold
      return route.continue()
    })
    await page.getByPlaceholder('文件名关键字').fill('过期搜索')
    await button('查找').click()
    await pending
    const returned = page.waitForResponse((res) => res.url().endsWith('/smart-file-butler/api') &&
      res.request().postDataJSON().name === '过期搜索')
    await page.locator('#root').selectOption({ label: input })
    await text('匹配 2 / 2')
    release()
    await returned
    await button('概览').click()
    await button('扫描与分类').click()
    await text('匹配 2 / 2')
    assert.equal(await page.getByPlaceholder('文件名关键字').inputValue(), '')

    // Hold a real response until the original plan's directory is no longer active.
    await page.unroute(api)
    await page.locator('#root').selectOption(root.id)
    await text('匹配 61 / 61')
    await button('概览').click()
    await button('查看预览').first().click()
    await button('按原范围生成').waitFor()
    const draft = page.getByRole('textbox', { name: /的目标位置/ }).first()
    await draft.fill('暂存.txt')
    await button('按原范围生成').click()
    await page.getByRole('dialog').getByRole('button', { name: '继续预览已读取文件', exact: true }).click()
    await button('继续编辑').click()
    assert.equal(await draft.inputValue(), '暂存.txt')
    await button('重新选择范围').click()
    await button('继续编辑').click()
    assert.equal(await draft.inputValue(), '暂存.txt')
    await button('保存本页调整').click()
    await page.getByText(/本页有 1 项未保存/).waitFor({ state: 'hidden' })
    await page.locator('#panel[aria-busy="false"]').waitFor()
    const ready = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const done = Promise.withResolvers()
    await page.route(api, async (route) => {
      if (route.request().postDataJSON().action !== 'plan') return route.continue()
      const response = await route.fetch()
      ready.resolve()
      await resume.promise
      try { await route.fulfill({ response }) } finally { done.resolve() }
    })
    await button('按原范围生成').click()
    await page.getByRole('dialog').getByRole('button', { name: '继续预览已读取文件', exact: true }).click()
    await ready.promise
    await page.locator('#root').selectOption({ label: input })
    await page.getByRole('heading', { name: '新建预览' }).waitFor()
    resume.resolve()
    await done.promise
    assert.equal(await page.getByLabel('已有预览').inputValue(), '')
    assert.equal(await button('按原范围生成').count(), 0)
  } finally {
    await page.close()
    await butler.close()
  }
}
