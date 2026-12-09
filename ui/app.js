const panel = document.querySelector('#panel')
const rootPicker = document.querySelector('#root')
const notice = document.querySelector('#notice')
const problem = document.querySelector('#problem')
const nonce = document.querySelector('meta[name=sfb-nonce]').content
const pageSize = 25
const state = { view: 'overview', roots: [], root: null, scan: null, plan: null, batch: null, offset: 0 }
const statuses = {
  pending: '等待中', running: '进行中', completed: '已完成', partial: '部分完成', failed: '失败',
  cancelled: '已取消', skipped: '跳过', succeeded: '成功', undone: '已撤销',
  prepared: '已记录意图', needs_recovery: '待核实', MOVE: '移动', RENAME: '重命名', SKIP: '保留',
  missing: '不存在', matches: '与记录一致', differs: '与记录不同', unavailable: '无法读取', not_applicable: '—',
}

function showError(error) {
  problem.hidden = false
  problem.replaceChildren(el('strong', error.message), error.hint ? el('p', error.hint) : el('p'),
    error.code ? el('small', error.code) : el('small'),
    toolbar(
      ['database', 'recovery'].includes(error.category) ? button('前往异常恢复', () => view('recovery')) : null,
      button('关闭提示', () => { problem.hidden = true }),
    ))
}

function notify(message) {
  notice.textContent = message
  clearTimeout(notice.timer)
  notice.timer = setTimeout(() => { notice.textContent = '' }, 6500)
}

async function api(action, args = {}, signal) {
  const response = await fetch('/smart-file-butler/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-SFB-Nonce': nonce },
    body: JSON.stringify({ action, ...args }),
    credentials: 'same-origin',
    signal,
  })
  const content = await response.json().catch(() => ({}))
  if (!response.ok) {
    const { code, category, hint, retryable, message } = content.error ?? {}
    throw Object.assign(new Error(message ?? `无法连接文件管家（${response.status}）`), { code, category, hint, retryable })
  }
  return content.data
}

function el(tag, content, className) {
  const item = document.createElement(tag)
  if (typeof content === 'string' || typeof content === 'number') item.textContent = content
  if (className) item.className = className
  return item
}

function add(parent, ...items) {
  parent.append(...items.filter(Boolean))
  return parent
}

function section(title, ...items) {
  return add(el('section', '', 'card'), title ? el('h3', title) : null, ...items)
}

function toolbar(...items) {
  return add(el('div', '', 'toolbar'), ...items)
}

function button(label, task, style, disabled = false) {
  const control = el('button', label, style)
  control.type = 'button'
  control.disabled = disabled
  control.addEventListener('click', async (event) => {
    if (!event.isTrusted) return
    control.disabled = true
    try { await task() } catch (error) { showError(error) }
    finally { control.disabled = disabled }
  })
  return control
}

function input(type, init = '', placeholder = '') {
  const control = el('input')
  control.type = type
  control.value = init
  control.placeholder = placeholder
  return control
}

function field(label, control, wide = false) {
  return add(el('label', '', wide ? 'field wide' : 'field'), el('span', label), control)
}

function checked(label, enabled = false, disabled = false) {
  const control = input('checkbox')
  control.checked = enabled
  control.disabled = disabled
  return { control, label: add(el('label', '', 'check'), control, label) }
}

function select(options, current) {
  const control = el('select')
  for (const [value, text] of options) {
    const option = el('option', text)
    option.value = value
    option.selected = current === value
    control.append(option)
  }
  return control
}

function metrics(...entries) {
  return add(el('div', '', 'metrics'), ...entries.map(([label, value]) =>
    add(el('div', '', 'metric'), el('small', label), el('strong', value))))
}

function table(headings, rows) {
  const grid = el('table')
  const header = add(el('thead'), add(el('tr'), ...headings.map((name) => el('th', name))))
  const body = el('tbody')
  for (const row of rows) {
    body.append(add(el('tr'), ...row.map((item) => item instanceof Node ? add(el('td'), item) : el('td', item ?? ''))))
  }
  return add(el('div', '', 'table-scroll'), add(grid, header, body))
}

const date = (time) => time ? new Date(time).toLocaleString('zh-CN') : '—'
const pretty = (status) => statuses[status] ?? status
const bytes = (n) => n < 1024 ? `${n} B` : n < 1_048_576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1_048_576).toFixed(1)} MiB`
const currentRoot = () => state.roots.find((root) => root.id === state.root)
const paging = (total) => toolbar(
  button('上一页', () => page(Math.max(0, state.offset - pageSize)), '', !state.offset),
  el('span', total ? `第 ${state.offset + 1}–${Math.min(state.offset + pageSize, total)} 项，共 ${total} 项` : '没有记录', 'muted'),
  button('下一页', () => page(state.offset + pageSize), '', state.offset + pageSize >= total),
)

function page(offset) {
  state.offset = offset
  return render()
}

function view(name, value) {
  state.view = name
  state.offset = 0
  if (name === 'history') state.batch = value ?? null
  if (name === 'recovery') state.recoveryBatch = value ?? null
  if (name === 'plan' && value) state.plan = value
  if (name === 'scan' && value) state.scan = value
  return render()
}

async function refreshRoots() {
  const result = await api('roots')
  state.roots = result.roots
  state.writable = result.writable
  state.excluded = result.excludedNames
  state.retention = result.retention
  state.ai = result.ai
  state.root = currentRoot()?.id ?? state.roots[0]?.id ?? null
  rootPicker.replaceChildren(...select([
    ['', '请选择目录'], ...state.roots.map((root) => [root.id, root.path]),
  ], state.root).children)
  rootPicker.disabled = state.roots.length === 0
  document.querySelector('#mode').textContent = state.writable ? '文件分析在本机运行' : '当前平台提供分析与预览'
}

function latest(list, id) {
  return list.find((item) => item.id === id) ?? list[0]
}

async function overview() {
  const recovery = await api('recovery', { limit: 1 })
  const attention = recovery.length || state.database?.restored ? section('需要核对',
    el('p', state.database?.restored ? '数据库已从备份恢复，请核对操作历史并重新确认目录权限。' : '有中断或待核实的整理批次。'),
    button('打开异常恢复', () => view('recovery'))) : null
  if (!state.root) return add(el('div'), attention,
    section(null, el('p', '添加一个文件夹后即可开始扫描。'), button('添加目录', () => view('settings'), 'primary')))
  if (currentRoot()?.needsReauthorization) return add(el('div'), attention, section('确认目录权限',
    el('p', `要使用从备份恢复的索引，请先确认对 ${currentRoot().path} 的只读授权。`),
    button('查看目录权限', () => view('settings'), 'primary')))
  const result = await api('overview', { rootId: state.root })
  const found = result.scans[0]
  return add(el('div'), attention, metrics(
    ['目录权限', currentRoot()?.allowWrite ? '允许整理' : '只读'],
    ['上次扫描', date(found?.finishedAt)],
    ['已索引文件', found?.files ?? '—'],
    ['预览中的冲突', result.plans[0]?.conflicts ?? '—'],
  ), section('工作目录', el('p', currentRoot()?.path), toolbar(
    button('扫描文件', startScan, 'primary'), button('目录与规则', () => view('settings')),
  )), section('最近整理',
    result.history[0] ? toolbar(el('span', `${date(result.history[0].startedAt)} · ${pretty(result.history[0].status)}`),
      button('查看结果', () => view('history', result.history[0].id))) : el('p', '暂无执行记录。', 'muted')),
  section('最近预览', ...(result.plans.length ? result.plans.map((plan) => toolbar(
    el('span', `${date(plan.createdAt)} · ${plan.operationCount} 项`),
    plan.batchId ? button('查看执行结果', () => view('history', plan.batchId)) : button('查看预览', () => view('plan', plan.id)),
  )) : [el('p', '暂无整理预览。', 'muted')])))
}

async function startScan() {
  const scan = await api('scan', { rootId: state.root })
  state.search = null
  await view('scan', scan.id)
}

async function scans(forDuplicates = false) {
  const info = await api('overview', { rootId: state.root })
  const eligible = forDuplicates ? info.scans.filter((scan) => ['completed', 'partial'].includes(scan.status)) : info.scans
  const current = latest(eligible, state.scan)
  if (!current) return section(null, el('p', '此目录暂无扫描结果。'), button('扫描文件', startScan, 'primary'))
  state.scan = current.id
  const picker = select(eligible.map((scan) => [scan.id, `${date(scan.startedAt)} · ${pretty(scan.status)}`]), current.id)
  picker.addEventListener('change', () => {
    state.scan = picker.value
    state.fileDuplicates = null
    state.search = null
    page(0).catch(showError)
  })
  const content = el('div')
  content.append(toolbar(field('扫描任务', picker), button('重新扫描', startScan)))
  if (forDuplicates) {
    const results = state.fileDuplicates
    content.append(section('完全重复的文件', toolbar(button('检测重复文件', async () => {
      state.fileDuplicates = await api('duplicates', { scanId: current.id, limit: 100 })
      await render()
    }, 'primary')), results ? metrics(['重复组', results.groupCount], ['校验失败', results.failed]) : el('p', '对同大小文件比较完整内容。', 'muted')))
    if (results) {
      for (const group of results.groups) {
        content.append(section(`${group.count} 个文件 · 理论可节省 ${bytes(group.redundantBytes)}`,
          el('p', `建议保留 ${group.suggestedKeep}`, 'muted'),
          add(el('ul'), ...group.paths.map((path) => el('li', path)))))
      }
      if (results.groupCount > results.groups.length) content.append(el('p', '界面展示前 100 组。', 'muted'))
    }
    return content
  }
  const scan = await api('scan-status', { scanId: current.id, offset: state.offset, limit: pageSize })
  content.append(metrics(['状态', pretty(scan.status)], ['文件', scan.files], ['子目录', scan.directories], ['跳过', scan.skipped], ['失败', scan.failed]))
  if (scan.warnings.length) content.append(section('扫描问题', add(el('ul'), ...scan.warnings.map((warning) =>
    el('li', `${warning.path || '根目录'} · ${warning.code}`)))))
  if (['pending', 'running'].includes(scan.status)) {
    content.append(button('取消扫描', async () => { await api('scan-cancel', { scanId: scan.id }); await render() }))
    schedule()
    return content
  }
  if (['completed', 'partial'].includes(scan.status)) {
    const classification = await api('classify', { scanId: scan.id, limit: 0 })
    content.append(section('分类统计', metrics(...Object.entries(classification.counts))))
    const name = input('text', state.search?.name, '文件名关键字')
    const extension = input('text', state.search?.extension, '例如 pdf')
    const after = input('date', state.search?.after)
    content.append(toolbar(field('文件名', name), field('扩展名', extension), field('修改日期自', after),
      button('查找', () => { state.search = { name: name.value, extension: extension.value, after: after.value }; return page(0) }),
      button('清除筛选', () => { state.search = null; return page(0) }),
      button('生成整理预览', async () => {
        const plan = await api('plan', { scanId: scan.id })
        await view('plan', plan.id)
      }, 'primary')))
  }
  const search = state.search && await api('search', {
    scanId: scan.id, name: state.search.name, extension: state.search.extension,
    modifiedAfter: state.search.after ? new Date(state.search.after + 'T00:00:00').getTime() : undefined,
    offset: state.offset, limit: pageSize,
  })
  content.append(table(['相对路径', '分类', '分类依据', '大小', '修改时间'], (search?.files ?? scan.entries).map((file) =>
    [file.relativePath, file.classification?.category ?? '目录', file.classification?.reason, bytes(file.size), date(file.modifiedAt)])))
  content.append(paging(search?.total ?? scan.files + scan.directories))
  return content
}

async function planView() {
  const { plans, scans } = await api('overview', { rootId: state.root })
  const picked = select([['', '选择已有预览'], ...plans.map((plan) => [plan.id, `${date(plan.createdAt)} · ${plan.operationCount} 项`])], state.plan)
  picked.addEventListener('change', () => { state.plan = picked.value || null; page(0).catch(showError) })
  const modes = select([['category', '按分类整理'], ['rename', '在原目录重命名'], ['combined', '分类并重命名']])
  const dates = select([['modified', '文件修改时间（UTC）'], ['capture', '图片拍摄日期'], ['document', '文档标题日期']])
  const destination = input('text', '', '例如 文档/合同/{year}')
  const subtype = input('text', '', '例如 合同')
  const content = checked('提取文档标题辅助分类')
  const template = input('text', '', '{date}_{seq}')
  const extension = input('text', '', '全部类型')
  const eligible = latest(scans.filter((scan) => ['completed', 'partial'].includes(scan.status)), state.scan)
  const container = add(el('div'), section('生成预览', toolbar(field('整理方式', modes), field('模板', template),
    field('仅处理扩展名', extension), field('目标目录模板', destination), field('仅处理子分类', subtype),
    field('模板日期来源', dates), content.label, button('生成', async () => {
      const next = await api('plan', {
        scanId: eligible.id, mode: modes.value, renameTemplate: template.value || undefined, extension: extension.value || undefined,
        dateSource: dates.value, classificationMode: content.control.checked ? 'content' : 'rules',
        relativeDirectory: destination.value || undefined, subcategory: subtype.value || undefined,
      })
      state.plan = next.id
      await page(0)
    }, 'primary', !eligible)), field('已有预览', picked)))
  if (!state.plan) return container
  let plan
  try {
    plan = await api('plan-detail', { planId: state.plan, limit: pageSize, offset: state.offset })
  } catch (error) {
    if (error.code !== 'SFB_PLAN_EXPIRED' && error.code !== 'SFB_PLAN_NOT_FOUND') throw error
    container.append(section(null, el('p', error.message, 'error'), el('p', '请用上方设置重新生成预览。')))
    return container
  }
  const capability = await api('root-capability', { rootId: plan.rootId })
  const used = plans.find((item) => item.id === plan.id)?.batchId
  if (used) {
    container.append(section(null, el('p', '此预览已有执行记录。'), button('查看结果', () => view('history', used))))
    return container
  }
  const dirty = new Map()
  const edits = []
  const rows = plan.operations.map((item) => {
    const check = checked('', item.selected)
    check.control.setAttribute('aria-label', `选择 ${item.source}`)
    const target = input('text', item.target ?? '', '填写相对目标路径')
    target.setAttribute('aria-label', `${item.source} 的目标位置`)
    target.readOnly = Boolean(plan.undoBatchId)
    let privateName = false
    const change = () => dirty.set(item.id, {
      id: item.id, selected: check.control.checked, target: target.value !== (item.target ?? '') ? target.value : undefined, privateName,
    })
    check.control.addEventListener('change', change)
    target.addEventListener('input', change)
    edits.push({ item, check: check.control, change })
    const level = state.roots.find((root) => root.id === plan.rootId)?.aiPrivacy ?? 0
    let activeAI
    const progress = el('span', '', 'muted')
    progress.setAttribute('role', 'status')
    const cancelAI = button('取消 AI 建议', () => activeAI?.abort())
    cancelAI.hidden = true
    const ai = state.ai && level > 0 && !plan.undoBatchId && button('AI 建议', async () => {
      const fields = ['类型、大小和修改时间', '类型、大小、修改时间及获许可的文件名和相对路径',
        '类型、大小、修改时间及标题或至多 800 个字符的内容片段'][level - 1]
      if (!confirm(`将此文件的${fields}发送至 ${state.ai.host}（${state.ai.model}）？\n已发送的数据无法由插件撤回。`)) return
      activeAI = new AbortController()
      progress.textContent = `等待 ${state.ai.host} 返回建议（L${level}）…`
      cancelAI.hidden = false
      let suggestion
      try {
        suggestion = await api('ai', { scanId: plan.scanId, fileId: item.fileId, level }, activeAI.signal)
      } catch (error) {
        if (activeAI.signal.aborted) {
          notify('已取消 AI 请求。已发送的数据无法撤回。')
          return
        }
        throw error
      } finally {
        activeAI = undefined
        progress.textContent = ''
        cancelAI.hidden = true
      }
      if (suggestion.source !== 'ai') { notify('已使用离线规则建议。'); return }
      const current = target.value || item.source
      const slash = current.lastIndexOf('/')
      const folder = suggestion.category && suggestion.category !== '其他' ? suggestion.category :
        slash < 0 ? '' : current.slice(0, slash)
      const name = suggestion.name || current.slice(slash + 1)
      target.value = folder ? `${folder}/${name}` : name
      privateName = true
      check.control.checked = true
      change()
      notify('建议已填入，请核对并保存本页。')
    })
    return [check.control, item.source, add(el('div'), target, ai, ai && progress, ai && cancelAI),
      pretty(item.type), item.conflict ? `${item.reason} · ${item.conflict}` : item.reason]
  })
  const save = async () => {
    if (!dirty.size) return plan
    return api('plan-edit', { planId: plan.id, digest: plan.digest, edits: [...dirty.values()], offset: state.offset })
  }
  const approve = async () => {
    if (dirty.size) { await save(); await render(); notify('预览已更新，请核对后再次确认。'); return }
    const action = plan.undoBatchId ? '恢复' : '整理'
    if (!confirm(`确认${action} ${plan.operationCount} 个文件？\n目录：${currentRoot()?.path}\n请确认已核对预览中的全部目标位置。`)) return
    const args = { planId: plan.id, digest: plan.digest }
    const grant = await api('approve', args)
    const batch = await api('execute', { ...args, token: grant.token })
    await view('history', batch.id)
  }
  container.append(section(plan.undoBatchId ? '撤销预览' : '操作预览',
    metrics(['列出文件', plan.total], ['移动', plan.moves], ['重命名', plan.renames], ['未选择', plan.total - plan.operationCount], ['冲突', plan.conflicts]),
    ...(plan.warnings ?? []).map((text) => el('p', text, 'error')),
    capability.canExecute ? null : el('p', capabilityMessage(capability), 'muted'),
    toolbar(
      button('全选可用项', async () => {
        const current = await save()
        await api('plan-select', { planId: plan.id, digest: current.digest, selected: true })
        await render()
      }),
      button('本页全选可用项', () => {
        for (const row of edits.filter((row) => row.item.type !== 'SKIP')) {
          row.check.checked = true
          row.change()
        }
      }),
      button('取消本页选择', () => { for (const row of edits) { row.check.checked = false; row.change() } }),
      button('保存本页调整', async () => { await save(); await render() }),
      button('取消整理', async () => {
        await api('plan-discard', { planId: plan.id, digest: plan.digest })
        state.plan = null
        await render()
      }),
      button(plan.undoBatchId ? '确认撤销' : '确认执行', approve, 'primary', !capability.canExecute || !plan.operationCount),
    ),
    table(['选择', '原路径', '目标路径', '类型', '依据与冲突'], rows),
    toolbar(
      button('上一页', async () => { await save(); await page(Math.max(0, state.offset - pageSize)) }, '', !state.offset),
      el('span', plan.total ? `第 ${state.offset + 1}–${Math.min(state.offset + pageSize, plan.total)} 项，共 ${plan.total} 项` : '没有操作', 'muted'),
      button('下一页', async () => { await save(); await page(state.offset + pageSize) }, '', state.offset + pageSize >= plan.total),
    ),
  ))
  return container
}

async function history(recovering = false) {
  const batchId = recovering ? state.recoveryBatch : state.batch
  if (!batchId) {
    const batches = await api('history', { offset: state.offset, limit: pageSize + 1 })
    return section(null, toolbar(button('清理过期记录', async () => {
      notify(`已清理 ${(await api('cleanup')).deleted} 条记录。`)
      await render()
    })), batches.length ? table(['日期', '类型', '目录', '状态', '成功 / 失败 / 跳过', ''], batches.slice(0, pageSize).map((batch) =>
      [date(batch.startedAt), batch.kind === 'undo' ? '撤销' : '整理', batch.rootPath,
        pretty(batch.status), `${batch.successCount} / ${batch.failedCount} / ${batch.skippedCount}`,
        button('查看明细', () => view('history', batch.id))])) : el('p', '暂无操作记录。', 'muted'),
    toolbar(button('上一页', () => page(state.offset - pageSize), '', !state.offset),
      button('下一页', () => page(state.offset + pageSize), '', batches.length <= pageSize)))
  }
  const batch = await api(recovering ? 'recovery-detail' : 'batch', { batchId, offset: state.offset, limit: pageSize })
  if (batch.status === 'running') schedule()
  return section(batch.kind === 'undo' ? '撤销结果' : '整理结果', el('p', batch.rootPath),
    metrics(['状态', pretty(batch.status)], ['成功', batch.successCount], ['失败', batch.failedCount], ['跳过', batch.skippedCount], ['待核实', batch.recoveryCount]),
    toolbar(button(recovering ? '返回异常恢复' : '返回历史', () => view(recovering ? 'recovery' : 'history')),
      batch.status === 'running' ? button('停止未开始的操作', async () => { await api('batch-cancel', { batchId: batch.id }); await render() }) : null,
      batch.recoveryCount ? button('核实文件状态', async () => { await api('reconcile', { batchId: batch.id }); await render() }) : null,
      recovering
        ? button('刷新磁盘状态', render)
        : button('检查当前磁盘状态', () => view('recovery', batch.id)),
      batch.canRetry ? button('预览未执行项', async () => {
        const plan = await api('recovery-retry', { batchId: batch.id })
        state.root = batch.rootId
        rootPicker.value = batch.rootId
        await view('plan', plan.id)
      }) : null,
      button('导出 JSON 报告', async () => {
        const report = await api('report', { batchId: batch.id })
        const link = el('a')
        link.href = report.url
        link.click()
      }, '', !batch.finishedAt),
      batch.finishedAt && batch.kind === 'organize' ? button('生成撤销预览', async () => {
        const root = state.roots.find((item) => item.id === batch.rootId)
        if (!root) throw new Error('原目录的授权已撤销。')
        const undo = await api('undo', { batchId: batch.id })
        state.root = root.id
        rootPicker.value = root.id
        await view('plan', undo.id)
      }, 'primary') : null),
    table(['原位置', '目标', '结果', '详情', ...(recovering ? ['原位置现在', '目标现在'] : [])], batch.entries.map((entry) =>
      [entry.operation.source, entry.operation.target, pretty(entry.state), entry.code ?? date(entry.finishedAt),
        ...(recovering ? [pretty(entry.sourceState), pretty(entry.targetState)] : [])])),
    paging(batch.operationCount))
}

async function recoveryView() {
  if (state.recoveryBatch && !state.database?.degraded) return history(true)
  const database = await api('database')
  state.database = database
  const backups = section('数据库备份',
    database.degraded
      ? el('p', `${database.message}（${database.code}）`, 'error')
      : el('p', '备份包含扫描索引、规则和操作历史。系统每天保留一份备份，也可手动创建。', 'muted'),
    database.restored ? el('p', '此数据库来自备份。请检查操作历史和磁盘状态，再按目录重新开放写入或模型访问。备份日期之后的操作可能需要用原数据库核对。') : null,
    database.degraded ? el('p', '选择备份后请重启 DSH。原数据库及其日志会保留，真实文件继续保留在当前位置。')
      : button('创建数据库备份', async () => { await api('database-backup'); await render() }),
    database.backups.length ? table(['创建时间', '类型', '大小', '操作'], database.backups.map((backup) => [
      date(backup.createdAt), backup.kind === 'migration' ? '升级前备份' : '常规备份', bytes(backup.bytes),
      toolbar(button('校验备份', async () => {
        await api('database-verify', { name: backup.name })
        notify('备份完整性校验通过。')
      }), database.degraded ? button('恢复此备份', async () => {
        if (!confirm(`确认恢复 ${date(backup.createdAt)} 的数据库备份？恢复后请重启 DSH，核对文件和历史记录。`)) return
        await api('database-restore', { name: backup.name })
        state.restoreReady = true
        await render()
      }, '', state.restoreReady) : null),
    ])) : el('p', '没有可选备份。', 'muted'),
    state.restoreReady ? el('p', '已恢复数据库，请重启 DSH。', 'error') : null)
  if (database.degraded) return backups
  const batches = await api('recovery', { offset: state.offset, limit: pageSize + 1 })
  return add(el('div'), section('中断与待核实批次',
    batches.length ? table(['日期', '目录', '状态', '成功 / 未执行 / 待核实', ''], batches.slice(0, pageSize).map((batch) =>
      [date(batch.startedAt), batch.rootPath, batch.interrupted ? '执行中断' : pretty(batch.status),
        `${batch.successCount} / ${batch.skippedCount} / ${batch.recoveryCount}`,
        button('检查批次', () => view('recovery', batch.id))])) : el('p', '暂无待核实或中断的批次。', 'muted'),
    toolbar(button('上一页', () => page(state.offset - pageSize), '', !state.offset),
      button('下一页', () => page(state.offset + pageSize), '', batches.length <= pageSize))), backups)
}

function capabilityMessage(capability) {
  const { code, volume, sandbox } = capability
  if (capability.canExecute) return '此目录通过安全执行检测。'
  if (!capability.readable) return '无法读取已授权目录。请检查目录位置和系统权限。'
  if (code === 'SFB_READ_ONLY_ROOT') return '此目录为只读授权，可扫描及生成预览。'
  if (code === 'SFB_PERMISSION_DENIED') return '系统拒绝写入所选目录，请检查目录和系统访问权限。'
  if (volume?.readOnly) return '此卷为只读，可扫描及生成预览。'
  if (volume && !volume.local) return '网络卷仅支持扫描及生成预览。'
  if (volume?.caseSensitive) return '区分大小写的卷仅支持扫描及生成预览。'
  if (code === 'SFB_SANDBOX_UNAVAILABLE') return '当前 macOS 宿主不允许启用写入沙箱，仅可扫描及生成预览。'
  if (code === 'SFB_SANDBOX_SETUP_FAILED') return '写入沙箱未通过自检，仅可扫描及生成预览。'
  if (sandbox === false) return '系统写入沙箱不可用，当前仅支持扫描及生成预览。'
  return '当前系统或文件系统仅支持扫描及生成预览。'
}

function rootForm(root, capability) {
  if (root?.needsReauthorization) return section('确认恢复的目录',
    el('p', root.path), el('p', '确认只读访问后，旧索引可以继续在本机查看。可以在核对历史后另行设置写入或模型访问权限。'),
    toolbar(button('确认只读权限', async () => {
      if (!confirm(`重新授予对 ${root.path} 的只读访问权限？`)) return
      await api('root-reauthorize', { rootId: root.id })
      await refreshRoots()
      await render()
    }, 'primary'), button('撤销授权', async () => {
      if (!confirm('撤销此目录的访问授权和索引？')) return
      await api('root-revoke', { rootId: root.id })
      await refreshRoots()
      await render()
    }, 'danger')))
  const path = input('text', root?.path, '/…/业务资料')
  path.disabled = Boolean(root)
  const depth = input('number', root?.maxDepth ?? 6)
  depth.min = '0'
  depth.max = '64'
  const exclude = input('text', root?.exclude.join(', '), '缓存/**, drafts')
  const privacy = select([['0', 'L0 完全离线'], ['1', 'L1 基础元数据'],
    ['2', 'L2 文件名及相对路径'], ['3', 'L3 标题及内容片段']], String(root?.aiPrivacy ?? 0))
  const share = checked('允许 DSH 模型查看文件元数据', root?.shareMetadata, Number(privacy.value) < 2)
  privacy.addEventListener('change', () => {
    share.control.disabled = Number(privacy.value) < 2
    if (share.control.disabled) share.control.checked = false
  })
  const write = checked('允许人工审批后整理', root?.allowWrite, !state.writable)
  return section(root ? '目录权限' : '添加目录',
    toolbar(field('绝对路径', path, true), field('最大扫描深度', depth), field('排除规则（逗号分隔）', exclude, true)),
    capability ? section('目录能力',
      metrics(['可读取', capability.readable ? '是' : '否'], ['可生成预览', capability.canPreview ? '是' : '否'],
        ['可安全执行', capability.canExecute ? '是' : '否']),
      el('p', capabilityMessage(capability)),
      el('p', [`${capability.platform} / ${capability.arch}`, capability.volume?.filesystem,
        capability.volume && (capability.volume.local ? capability.volume.removable ? '可移除本地卷' : '本地卷' : '网络卷'),
        capability.volume?.caseSensitive !== null && capability.volume && (capability.volume.caseSensitive ? '区分大小写' : '不区分大小写')]
        .filter(Boolean).join(' · '), 'muted')) : null,
    toolbar(write.label, field('允许发送的 AI 数据级别', privacy), share.label),
    el('p', 'DSH 模型访问需达到 L2 并单独开启。AI 建议逐文件确认发送。已发送的数据无法由插件撤回。', 'muted'),
    toolbar(button(root ? '保存目录设置' : '授权目录', async () => {
      if (root && !confirm('保存后，此目录的旧扫描索引和待执行计划将失效。')) return
      const result = await api(root ? 'root-update' : 'root-add', {
        path: path.value, rootId: root?.id,
        maxDepth: +depth.value, exclude: exclude.value.split(',').map((part) => part.trim()).filter(Boolean),
        shareMetadata: !share.control.disabled && share.control.checked, allowWrite: write.control.checked, aiPrivacy: Number(privacy.value),
      })
      state.root = result.id
      state.scan = state.plan = null
      await refreshRoots()
      await render()
      notify(root ? '目录设置已保存。' : '目录已授权。')
    }, 'primary'), root ? button('撤销授权', async () => {
      if (!confirm('撤销此目录的访问授权？操作历史会按保留期继续保存。')) return
      await api('root-revoke', { rootId: root.id })
      state.scan = state.plan = null
      await refreshRoots()
      await render()
    }, 'danger') : null))
}

async function settingsView() {
  const rules = await api('rules')
  const root = currentRoot()
  const capability = root ? await api('root-capability', { rootId: root.id }) : null
  const ruleForm = el('div')
  const categories = [['', '不限'], ...['文档', '表格', '演示文稿', '图片', '视频', '音频', '压缩包', '安装包', '代码', '其他'].map((text) => [text, text])]
  const openRule = (rule) => {
    const name = input('text', rule?.name)
    const priority = input('number', rule?.priority ?? 0)
    const enabled = checked('启用规则', rule?.enabled !== false)
    const skip = checked('保留文件原位', rule?.action.skip)
    const whenFields = [
      ['extensions', '扩展名（逗号分隔）', rule?.when.extensions?.join(', ')],
      ['nameGlob', '文件名通配式', rule?.when.nameGlob],
      ['under', '来源相对目录', rule?.when.under],
      ['mimeType', 'MIME 类型', rule?.when.mimeType],
      ['keywords', '包含关键词', rule?.when.keywords?.join(', ')],
      ['excludeKeywords', '排除关键词', rule?.when.excludeKeywords?.join(', ')],
      ['minSize', '最小字节数', rule?.when.minSize],
      ['maxSize', '最大字节数', rule?.when.maxSize],
    ].map(([key, label, initial]) => [key, label, input(key.endsWith('Size') ? 'number' : 'text', initial)])
    const start = input('datetime-local', datetimeInput(rule?.when.modifiedAfter))
    const end = input('datetime-local', datetimeInput(rule?.when.modifiedBefore))
    const matchCategory = select(categories, rule?.when.category)
    const toCategory = select(categories, rule?.action.category)
    const directory = input('text', rule?.action.directory, '文档/PDF')
    const rename = input('text', rule?.action.rename, '{name}_{seq}')
    ruleForm.replaceChildren(section(rule ? '编辑规则' : '新增规则',
      toolbar(field('规则名称', name, true), field('优先级', priority), enabled.label),
      toolbar(...whenFields.map(([, label, control]) => field(label, control)), field('源分类', matchCategory),
        field('修改时间自', start), field('修改时间至', end)),
      toolbar(field('目标目录', directory, true), field('命名模板', rename), field('设置分类', toCategory), skip.label),
      button('保存规则', async () => {
        const when = Object.fromEntries(whenFields.filter(([, , control]) => control.value !== '').map(([key, , control]) => [
          key, ['extensions', 'keywords', 'excludeKeywords'].includes(key)
            ? control.value.split(',').map((part) => part.trim()).filter(Boolean)
            : key.endsWith('Size') ? +control.value : control.value,
        ]))
        if (start.value) when.modifiedAfter = new Date(start.value).getTime()
        if (end.value) when.modifiedBefore = new Date(end.value).getTime()
        if (matchCategory.value) when.category = matchCategory.value
        const action = { skip: skip.control.checked || undefined, category: toCategory.value || undefined,
          directory: directory.value || undefined, rename: rename.value || undefined }
        const updated = { id: rule?.id ?? crypto.randomUUID(), name: name.value, priority: +priority.value,
          enabled: enabled.control.checked, when, action }
        await api('rules-save', { rules: [...rules.filter((item) => item.id !== updated.id), updated] })
        await render()
      }, 'primary')))
  }
  return add(el('div'), rootForm(), root ? rootForm(root, capability) : null, section('默认保护',
    el('p', state.excluded.join('、'), 'muted'), el('p', `操作历史默认保留 ${state.retention} 天；待核实记录继续保留。`, 'muted')),
  section('分类规则', button('新增规则', () => openRule()), table(['规则', '优先级', '状态', '操作'], rules.map((rule) =>
    [rule.name, rule.priority, rule.enabled === false ? '停用' : '启用', toolbar(button('编辑', () => openRule(rule)),
      button(rule.enabled === false ? '启用' : '停用', async () => {
        await api('rules-save', { rules: rules.map((entry) => entry.id === rule.id ? { ...entry, enabled: entry.enabled === false } : entry) })
        await render()
      }),
      button('删除规则', async () => {
        if (!confirm(`删除规则「${rule.name}」？`)) return
        await api('rules-save', { rules: rules.filter((entry) => entry.id !== rule.id) })
        await render()
      }, 'danger'))]))), ruleForm)
}

function datetimeInput(value) {
  if (!value) return ''
  const time = new Date(value)
  return new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

let renderId = 0
let poll
function schedule() {
  clearTimeout(poll)
  poll = setTimeout(() => render().catch(showError), 1000)
}

async function render() {
  clearTimeout(poll)
  const id = ++renderId
  const titles = { overview: '概览', scan: '扫描与分类', duplicates: '重复文件', plan: '整理预览',
    history: '操作历史', settings: '目录与规则', recovery: '异常恢复' }
  for (const option of document.querySelectorAll('nav button')) {
    if (option.dataset.view === state.view) option.setAttribute('aria-current', 'page')
    else option.removeAttribute('aria-current')
  }
  panel.setAttribute('aria-busy', 'true')
  try {
    const body = state.view === 'recovery' ? await recoveryView() : state.view === 'settings' ? await settingsView()
      : state.view === 'history' ? await history() :
      !state.root || state.view === 'overview' ? await overview() :
      state.view === 'scan' ? await scans() : state.view === 'duplicates' ? await scans(true) : await planView()
    if (id === renderId) panel.replaceChildren(el('h2', titles[state.view]), body)
  } finally {
    if (id === renderId) panel.setAttribute('aria-busy', 'false')
  }
}

for (const option of document.querySelectorAll('nav button')) {
  option.addEventListener('click', () => view(option.dataset.view).catch(showError))
}
rootPicker.addEventListener('change', () => {
  state.root = rootPicker.value || null
  state.scan = state.plan = state.batch = state.fileDuplicates = state.search = null
  page(0).catch(showError)
})
async function initialize() {
  state.database = await api('database')
  if (state.database.degraded) {
    for (const option of document.querySelectorAll('nav button')) option.hidden = option.dataset.view !== 'recovery'
    rootPicker.disabled = true
    document.querySelector('#mode').textContent = '数据库只读诊断'
    await view('recovery')
  } else {
    await refreshRoots()
    await render()
  }
}

initialize().catch((error) => {
  panel.replaceChildren(el('h2', '无法打开文件管家'), el('p', error.message))
  panel.setAttribute('aria-busy', 'false')
  showError(error)
})
