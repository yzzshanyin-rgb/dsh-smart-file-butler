const panel = document.querySelector('#panel')
const rootPicker = document.querySelector('#root')
const notice = document.querySelector('#notice')
const problem = document.querySelector('#problem')
const nonce = document.querySelector('meta[name=sfb-nonce]').content
const pageSize = 25
const state = { view: 'overview', roots: [], root: null, scan: null, plan: null, batch: null, offset: 0 }
const statuses = {
  pending: '等待中', running: '进行中', completed: '已完成', partial: '部分完成', failed: '失败',
  queued: '排队中', cancelled: '已取消', skipped: '跳过', succeeded: '成功', undone: '已撤销',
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
    if (!content.error && [401, 403].includes(response.status)) {
      throw Object.assign(new Error('DSH 未授权此请求，请刷新页面并重新登录。'), { code: 'SFB_FORBIDDEN' })
    }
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

const date = (time) => time != null ? new Date(time).toLocaleString('zh-CN') : '—'
const pretty = (status) => statuses[status] ?? status
const bytes = (n) => n < 1024 ? `${n} B` : n < 1_048_576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1_048_576).toFixed(1)} MiB`
const currentRoot = () => state.roots.find((root) => root.id === state.root)
const paging = (total) => toolbar(
  button('上一页', () => page(Math.max(0, state.offset - pageSize)), '', !state.offset),
  el('span', total ? `第 ${state.offset + 1}–${Math.min(state.offset + pageSize, total)} 项，共 ${total} 项` : '没有记录', 'muted'),
  button('下一页', () => page(state.offset + pageSize), '', state.offset + pageSize >= total),
)

let draft
const requests = new Set()
function choose(title, content, actions) {
  const dialog = el('dialog')
  const heading = el('h3', title)
  heading.id = 'dialog-' + crypto.randomUUID()
  dialog.setAttribute('aria-labelledby', heading.id)
  const controls = toolbar()
  const focus = document.activeElement
  return new Promise((resolve) => {
    for (const [key, name] of actions) {
      const option = button(name, () => dialog.close(key))
      option.autofocus = !controls.childElementCount
      controls.append(option)
    }
    add(dialog, heading, content, controls)
    document.body.append(dialog)
    dialog.onclose = () => { dialog.remove(); focus?.focus(); resolve(dialog.returnValue) }
    dialog.showModal()
  })
}

async function leave() {
  if (draft?.dirty.size) {
    const answer = await choose('本页有未保存的修改', el('p', `已修改 ${draft.dirty.size} 项，离开前如何处理？`),
      [['stay', '继续编辑'], ['save', '保存后离开'], ['discard', '放弃更改']])
    if (!answer || answer === 'stay') return false
    if (answer === 'save') await draft.save()
  }
  for (const request of requests) request.abort()
  draft = null
  return true
}
window.addEventListener('beforeunload', (event) => {
  if (draft?.dirty.size) { event.preventDefault(); event.returnValue = true }
})

async function page(offset) {
  if (!await leave()) return
  state.offset = offset
  return render()
}

async function view(name, value) {
  if (!await leave()) return
  state.planView = 'all'
  state.view = name
  state.offset = 0
  if (name === 'history') state.batch = value ?? null
  if (name === 'recovery') state.recoveryBatch = value ?? null
  if (name === 'plan' && value !== undefined) state.plan = value || null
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
  const recovery = await api('recovery-count')
  const attention = recovery || state.database?.restored ? section('需要核对',
    el('p', state.database?.restored ? '数据库已从备份恢复，请核对操作历史并重新确认目录权限。' : `有 ${recovery} 项待处理。`),
    button('打开异常恢复', () => view('recovery'))) : null
  if (!state.root) return add(el('div'), attention,
    section(null, el('p', '添加一个文件夹后即可开始扫描。'), button('添加目录', () => view('settings'), 'primary')))
  if (currentRoot()?.needsReauthorization) return add(el('div'), attention, section('确认目录权限',
    el('p', `要使用从备份恢复的索引，请先确认对 ${currentRoot().path} 的只读授权。`),
    button('查看目录权限', () => view('settings'), 'primary')))
  const [result, capability] = await Promise.all([api('overview', { rootId: state.root }), api('root-capability', { rootId: state.root })])
  const found = result.scans[0]
  return add(el('div'), attention, metrics(
    ['目录权限', currentRoot()?.allowWrite ? capability.canExecute ? '允许整理' : '已允许整理 · 只能预览' : '只读'],
    ['上次扫描', date(found?.finishedAt)],
    ['已索引文件', found?.files ?? '—'],
    ['预览中的冲突', result.plans[0]?.conflicts ?? '—'],
  ), section('工作目录', el('p', currentRoot()?.path), el('p', capabilityMessage(capability)), toolbar(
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

const duplicateJobs = new Map()
async function scans(forDuplicates = false, search = state.search) {
  const request = renderId
  const rootId = state.root
  const info = await api('overview', { rootId: state.root })
  if (request !== renderId) return el('div')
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
    const key = rootId + '/' + current.id
    const existing = duplicateJobs.get(key)
    const minimum = input('number', existing?.minSize ?? 0)
    minimum.min = '0'
    const start = button('检测重复文件', async () => {
      const minSize = +minimum.value
      const result = await api('duplicates-start', { scanId: current.id, minSize })
      duplicateJobs.set(key, { ...result, minSize })
      if (request === renderId && current.id === state.scan && rootId === state.root) await page(0)
    }, 'primary')
    const header = section('完全重复的文件', toolbar(field('最小字节数', minimum), start),
      el('p', '理论冗余，不代表实际可释放空间。硬链接只计一次。', 'muted'))
    content.append(header)
    if (!existing) return content
    const { jobId } = existing
    try {
      const job = await api('duplicates-status', { jobId })
      if (request !== renderId || current.id !== state.scan || job.scanId !== current.id) return content
      header.append(el('p', `${pretty(job.status)} · ${job.candidates ? '已核验 ' + job.verified + ' / ' + job.candidates + ' 个候选文件' : '按大小分组'}`))
      if (['queued','running'].includes(job.status)) {
        start.disabled = true
        header.append(button('停止查重', async () => {
          await api('duplicates-cancel', { jobId })
          if (request === renderId) await render()
        }))
        schedule()
      }
      if (!['completed','partial'].includes(job.status)) return content
      const results = await api('duplicates-page', { jobId, offset: state.offset, limit: pageSize })
      header.append(metrics(['重复组', results.groupCount], ['校验失败', results.failed]))
      for (const group of results.groups) {
        const paths = el('div')
        const draw = (items, offset) => {
          const load = async (pathOffset) => {
            const result = await api('duplicates-page', { jobId, groupId: group.id, pathOffset })
            if (request === renderId) draw(result.groups[0].paths, pathOffset)
          }
          paths.replaceChildren(add(el('ul'), ...items.map((path) => el('li', path))))
          if (group.count > pageSize) paths.append(toolbar(
            button('上一页路径', () => load(offset - pageSize), '', !offset),
            button('下一页路径', () => load(offset + pageSize), '', offset + pageSize >= group.count)))
        }
        draw(group.paths, 0)
        content.append(section(`${group.count} 个文件 · 理论冗余 ${bytes(group.redundantBytes)}`,
          el('p', `建议保留 ${group.suggestedKeep}`, 'muted'), paths))
      }
      content.append(paging(results.groupCount))
    } catch (error) {
      if (error.code !== 'SFB_DUPLICATES_EXPIRED') throw error
      if (duplicateJobs.get(key)?.jobId === jobId) duplicateJobs.delete(key)
      header.append(el('p', error.message, 'error'))
    }
    return content
  }
  const scan = await api('scan-status', { scanId: current.id, offset: state.offset,
    limit: ['completed', 'partial'].includes(current.status) ? 0 : pageSize })
  content.append(metrics(['状态', pretty(scan.status)], ['文件', scan.files], ['子目录', scan.directories], ['跳过', scan.skipped], ['失败', scan.failed]))
  if (scan.warnings.length) content.append(section('扫描问题', add(el('ul'), ...scan.warnings.map((warning) =>
    el('li', `${warning.path || '根目录'} · ${warning.code}`)))))
  if (['pending', 'running'].includes(scan.status)) {
    content.append(button('取消扫描', async () => { await api('scan-cancel', { scanId: scan.id }); await render() }))
    schedule()
    return content
  }
  if (['completed', 'partial'].includes(scan.status)) {
    const classification = { counts: scan.counts ?? {} }
    content.append(section('扫描时分类', metrics(...Object.entries(classification.counts))))
    const applied = search ?? {}
    const controls = {
      name: input('text', applied.name, '文件名关键字'), extension: input('text', applied.extension, '例如 pdf'),
      directory: input('text', applied.directory, '例如 工作/文档'),
      category: select([['', '不限'], ...Object.keys(classification.counts).map((key) => [key, key])], applied.category),
      minSize: input('number', applied.minSize), maxSize: input('number', applied.maxSize),
      after: input('date', applied.after), before: input('date', applied.before),
    }
    const query = { ...applied }
    for (const key of ['minSize', 'maxSize']) if (query[key]) query[key] = Number(query[key])
    if (query.after) query.modifiedAfter = new Date(query.after + 'T00:00:00').getTime()
    if (query.before) {
      const next = new Date(query.before + 'T00:00:00')
      next.setDate(next.getDate() + 1)
      query.modifiedBefore = next.getTime() - 1
    }
    const offset = search === state.search ? state.offset : 0
    const result = await api('search', { scanId: scan.id, ...query, offset, limit: pageSize })
    if (request !== renderId) return content
    state.offset = offset
    state.search = search
    const filtered = result.scope.kind === 'filtered'
    const generate = async (all) => {
      if (all && !confirm(`将范围从 ${result.total} 个匹配文件扩大到本次扫描的全部 ${scan.files} 个文件？`)) return
      const scope = all ? (await api('search', { scanId: scan.id, limit: 0 })).scope : result.scope
      if (scan.status === 'partial' && !confirm('本次扫描不完整，是否只预览已读取的文件？')) return
      const plan = await api('plan', { scanId: scan.id, scope, confirmPartial: scan.status === 'partial' })
      await view('plan', plan.id)
    }
    const preview = button(filtered ? `只预览匹配的 ${result.total} 个文件` : `预览本次扫描的 ${scan.files} 个文件`,
      () => generate(false), 'primary', !result.total)
    const expand = button(`改用全部 ${scan.files} 个文件`, () => generate(true), '', !scan.files)
    const hint = el('span', '', 'muted')
    const values = () => Object.fromEntries(Object.entries(controls).filter(([, control]) => control.value !== '').map(([key, c]) => [key, c.value]))
    const form = toolbar(...Object.values(controls).map((control, i) => field(
      ['文件名', '扩展名', '目录', '分类', '最小字节数', '最大字节数', '修改日期自', '修改日期至'][i], control)),
      button('查找', () => render(values())),
      button('清除筛选', () => render({})))
    form.addEventListener('input', () => {
      const dirty = JSON.stringify(applied) !== JSON.stringify(values())
      preview.disabled = dirty || !result.total
      expand.disabled = dirty || !scan.files
      hint.textContent = dirty ? '请先应用筛选' : ''
    })
    content.append(form, toolbar(preview, filtered && expand, hint))
    if (scan.status === 'partial') content.append(el('p', `仅含已读取文件 · 失败 ${scan.failed} · ${scan.limited ? '达到扫描上限' : '未截断'}`, 'error'))
    content.append(table(['相对路径', '分类', '分类依据', '大小', '修改时间'], result.files.map((file) =>
      [file.relativePath, file.classification?.category, file.classification?.reason, bytes(file.size), date(file.modifiedAt)])), paging(result.total))
    return content
  }
  content.append(table(['相对路径', '分类', '分类依据', '大小', '修改时间'], scan.entries.map((file) =>
    [file.relativePath, file.classification?.category ?? '目录', file.classification?.reason, bytes(file.size), date(file.modifiedAt)])))
  content.append(paging(scan.files + scan.directories))
  return content
}

const aiLabels = { extension: '扩展名', size: '大小', modifiedAt: '修改时间', title: '标题', excerpt: '正文片段',
  name: '文件名', relativePath: '相对路径' }

async function reviewAI(ids, level, signal, previous = []) {
  const preview = await api('ai-preview', { ...ids, level }, signal)
  if (preview.local) return preview.local
  const names = Object.keys(preview.fields)
  const label = (keys) => keys.map((key) => aiLabels[key]).join('、') || '无'
  const values = add(el('details'), el('summary', '在本机查看实际内容'), table(['字段', '待发送值'],
    Object.entries(preview.fields).map(([name, value]) => [aiLabels[name], value])))
  const selection = await choose('确认本次 AI 建议', add(el('div'),
    el('p', `接收方 · ${preview.host} / ${preview.model}`),
    el('p', `实际发送 · ${label(names)}`), values,
    el('p', `本次省略 · ${label(preview.omitted)}${preview.protected ? '（路径受保护）' : ''}`),
    previous.length && el('p', `新增 · ${label(names.filter((name) => !previous.includes(name)))}。去除 · ${label(previous.filter((name) => !names.includes(name)))}`),
    el('p', '片段可能包含敏感信息。发送后无法撤回。')),
    [['cancel', '取消'], ['offline', '使用离线规则'], ...(level > 1 ? [['1', '仅本次使用基础字段']] : []),
      ...(level === 3 && !preview.protected ? [['2', '允许加入路径并重新核对']] : []), ['send', '确认本次发送']])
  if (selection !== 'send') await api('ai-cancel', { token: preview.token })
  if (selection === '1' || selection === '2') return reviewAI(ids, Number(selection), signal, names)
  if (selection === 'offline') return { source: 'rules' }
  if (selection !== 'send') return
  return api('ai', { ...ids, level, token: preview.token }, signal)
}

async function planView() {
  const { plans, scans } = await api('overview', { rootId: state.root })
  const picked = select([['', '选择已有预览'], ...plans.map((plan) => [plan.id, `${date(plan.createdAt)} · ${plan.operationCount} 项`])], state.plan)
  picked.addEventListener('change', () => {
    const next = picked.value
    picked.value = state.plan ?? ''
    view('plan', next).catch(showError)
  })
  const modes = select([['category', '按分类整理'], ['rename', '在原目录重命名'], ['combined', '分类并重命名']])
  const dates = select([['modified', '文件修改时间（UTC）'], ['capture', '图片拍摄日期'], ['document', '文档标题日期']])
  const destination = input('text', '', '例如 文档/合同/{year}')
  const subtype = input('text', '', '例如 合同')
  const content = checked('提取文档标题辅助分类')
  const template = input('text', '', '{date}_{seq}')
  const extension = input('text', '', '全部类型')
  const eligible = latest(scans.filter((scan) => ['completed', 'partial'].includes(scan.status)), state.scan)
  const selectedPlan = plans.find((item) => item.id === state.plan)
  const existingScope = selectedPlan?.scope
  const container = add(el('div'), section('生成预览', toolbar(field('整理方式', modes), field('模板', template),
    field('仅处理扩展名', extension), field('目标目录模板', destination), field('仅处理子分类', subtype),
    field('模板日期来源', dates), content.label, button('生成', async () => {
      if (existingScope?.kind === 'filtered' && !confirm(`这将按新条件从本次扫描的 ${eligible.files} 个文件重新生成预览，是否继续？`)) return
      if (!await leave()) return
      const { scope } = await api('search', { scanId: eligible.id, extension: extension.value, limit: 0 })
      if (eligible.status === 'partial' && !confirm('本次扫描不完整，是否只预览已读取的文件？')) return
      const next = await api('plan', { scope, confirmPartial: eligible.status === 'partial',
        scanId: eligible.id, mode: modes.value, renameTemplate: template.value || undefined, extension: extension.value || undefined,
        dateSource: dates.value, classificationMode: content.control.checked ? 'content' : 'rules',
        relativeDirectory: destination.value || undefined, subcategory: subtype.value || undefined,
      })
      state.planView = 'all'
      state.plan = next.id
      await page(0)
    }, 'primary', !eligible)), field('已有预览', picked)))
  if (!state.plan) return container
  let plan
  try {
    plan = await api('plan-detail', { planId: state.plan, view: state.planView, limit: pageSize, offset: state.offset })
  } catch (error) {
    if (error.code !== 'SFB_PLAN_EXPIRED' && error.code !== 'SFB_PLAN_NOT_FOUND') throw error
    if (error.code === 'SFB_PLAN_EXPIRED') {
      const previous = state.reviewed
      if (previous?.id === state.plan && previous.rootId === state.root && previous.scope?.channel === 'local') {
        container.append(button('按原范围重新生成', async () => {
          if (!confirm('重新验证原范围并生成新预览？旧审批和手动调整不再沿用。')) return
          const next = await api('plan', { ...previous.options, scanId: previous.scanId, scope: previous.scope,
            confirmPartial: previous.partial })
          await view('plan', next.id)
        }))
      }
    }
    container.append(section(null, el('p', error.message, 'error'), el('p', '请用上方设置重新生成预览。')))
    return container
  }
  const root = state.roots.find((entry) => entry.id === plan.rootId)
  if (!root || plan.rootId !== state.root) return section('目录已变化', el('p', '请切换至原目录后重新核对预览。'))
  const capability = await api('root-capability', { rootId: plan.rootId })
  if (plan.rootId !== state.root || plan.id !== state.plan) return container
  state.reviewed = { id: plan.id, rootId: plan.rootId, scanId: plan.scanId, scope: plan.scope, options: plan.options,
    partial: scans.find((item) => item.id === plan.scanId)?.status === 'partial' }
  const used = selectedPlan?.batchId
  if (used) {
    container.append(section(null, el('p', '此预览已有执行记录。'), button('查看结果', () => view('history', used))))
    return container
  }
  const dirty = new Map()
  const edits = []
  const rows = plan.operations.map((item) => {
    const check = checked('', item.selected, item.conflict === 'SFB_HARDLINK_READ_ONLY')
    check.control.setAttribute('aria-label', `选择 ${item.source}`)
    const target = input('text', item.target ?? '', '填写相对目标路径')
    target.setAttribute('aria-label', `${item.source} 的目标位置`)
    target.readOnly = Boolean(plan.undoBatchId) || check.control.disabled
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
      const before = target.value
      activeAI = new AbortController()
      requests.add(activeAI)
      progress.textContent = '正在核对发送字段与接收方…'
      cancelAI.hidden = false
      let suggestion
      try {
        suggestion = await reviewAI({ scanId: plan.scanId, fileId: item.fileId }, level, activeAI.signal)
        if (!suggestion || activeAI.signal.aborted || !target.isConnected || draft?.baseDigest !== plan.digest) return
      } catch (error) {
        if (activeAI.signal.aborted) {
          notify('已取消 AI 请求。已发送的数据无法撤回。')
          return
        }
        throw error
      } finally {
        requests.delete(activeAI)
        activeAI = undefined
        progress.textContent = ''
        cancelAI.hidden = true
      }
      if (suggestion.source !== 'ai') { notify(`使用本地规则 · ${suggestion.category ?? item.reason}`); return }
      const current = target.value || item.source
      const slash = current.lastIndexOf('/')
      const folder = suggestion.category && suggestion.category !== '其他' ? suggestion.category :
        slash < 0 ? '' : current.slice(0, slash)
      const name = suggestion.name || current.slice(slash + 1)
      if (dirty.has(item.id) || target.value !== before) {
        progress.textContent = `建议仅供对比 · ${folder ? folder + '/' : ''}${name}`
        return
      }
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
    try {
      const result = await api('plan-edit', { planId: plan.id, digest: plan.digest, edits: [...dirty.values()], view: state.planView, offset: state.offset })
      dirty.clear()
      return result
    } catch (error) {
      if (error.code === 'SFB_PLAN_MISMATCH') {
        const latest = await api('plan-detail', { planId: plan.id, offset: state.offset, view: state.planView })
        container.append(section('其他窗口已更新预览，本页修改仍保留',
          table(['原路径', '最新目标', '本页草稿'], latest.operations.filter((op) => dirty.has(op.id)).map((op) =>
            [op.source, op.target, dirty.get(op.id).target ?? '仅调整选择']))))
      }
      throw error
    }
  }
  draft = { rootId: root.id, planId: plan.id, baseDigest: plan.digest, dirty, save }
  const approve = async () => {
    if (state.root !== plan.rootId || state.plan !== plan.id) throw new Error('请切换到原目录并重新核对。')
    if (dirty.size) { await save(); await render(); notify('预览已更新，请核对后再次确认。'); return }
    const action = plan.undoBatchId ? '恢复' : '整理'
    if (!confirm(`确认${action} ${plan.operationCount} 个文件？\n目录：${root.path}\n请确认已核对预览中的全部目标位置。`)) return
    const args = { planId: plan.id, digest: plan.digest }
    const grant = await api('approve', args)
    const payload = { ...args, token: grant.token }
    let batch
    try { batch = await api('execute', payload) } catch (error) {
      if (error.code && error.code !== 'SFB_BUSY') throw error
      batch = await api('receipt', payload)
      if (!batch) throw error
    }
    await view('history', batch.id)
  }
  const changeView = async (view, offset = 0) => {
    if (!await leave()) return
    state.planView = view
    state.offset = offset
    await render()
  }
  const scope = plan.scope
  container.append(section(plan.undoBatchId ? '撤销预览' : '操作预览',
    el('p', scope ? `${scope.kind === 'all' ? '本次扫描' : '搜索匹配'} ${scope.count} / ${scans.find((scan) => scan.id === plan.scanId)?.files ?? '—'}` :
      plan.undoBatchId ? '固定恢复原名' : plan.retryBatchId ? '确认未执行的文件' : '未记录范围，请重新生成'),
    toolbar(button('全部', () => changeView('all')), button('只看冲突', () => changeView('conflicts')),
      button('只看已选', () => changeView('selected')), button('下一处冲突', () => changeView('conflicts', plan.nextConflictOffset), '', plan.nextConflictOffset == null)),
    metrics(['列出文件', plan.total], ['移动', plan.moves], ['重命名', plan.renames], ['未选择', plan.unselectedCount], ['保留', plan.blockedCount], ['冲突', plan.conflicts]),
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
        if (dirty.size && !confirm('确认放弃本页修改并丢弃预览？')) return
        await api('plan-discard', { planId: plan.id, digest: plan.digest })
        draft = null
        state.plan = null
        await render()
      }),
      capability.canExecute && (scope || plan.undoBatchId || plan.retryBatchId)
        ? button(plan.undoBatchId ? '确认撤销' : '确认执行', approve, 'primary', !plan.operationCount) : el('span', '只能预览'),
    ),
    table(['选择', '原路径', '目标路径', '类型', '依据与冲突'], rows),
    paging(plan.filteredTotal),
  ))
  return container
}

function resolutionAction(entry, batch) {
  const status = entry.resolution
  if (!status) return ''
  const id = entry.operation.id
  const root = state.roots.find((item) => item.id === batch.rootId)
  if (status.state === 'resolved_manual') return '人工结案，结果未证实'
  if (status.state === 'abandoned') return '本次不再整理'
  if (status.state === 'resolved') return '已处理'
  if (!root || root.needsReauthorization) return button('恢复授权', () => view('settings'))
  if (status.state === 'running' || status.state === 'tracking') return button('查看进度', () => view('history', status.follow_batch))
  if (status.state === 'preview') return button('继续审阅', async () => {
    state.root = rootPicker.value = root.id
    await view('plan', status.plan_id)
  })
  if (status.state === 'ready') return button('本次不再整理', async () => {
    if (!confirm('放弃此项后不会自动重试，原文件和操作记录将保留。')) return
    await api('recovery-abandon', { id, version: status.version })
    await render()
  })
  if (entry.sourceState !== 'differs' || entry.targetState !== 'missing') return '待核实'
  return button('人工核对', async () => {
    const observed = await api('recovery-observe', { id })
    const acknowledgement = checked('我已确认当前位置，放弃本条自动恢复')
    const choice = await choose('请在访达核对原文件', add(el('div'), el('p', root.path),
      el('p', `原位置 ${observed.source} · 内容或属性已变化，原大小 ${observed.originalSize} B，当前 ${observed.currentSize} B`),
      el('p', `目标 ${observed.target} · 不存在`), acknowledgement.label),
      [['cancel','取消'], ['continue','继续']])
    if (choice !== 'continue' || !acknowledgement.control.checked) return
    if (!confirm('仅结束本条核实？结果仍未证实，不计成功。该目录需要重新扫描。')) return
    await api('recovery-close', { id, token: observed.token, checked: true, confirmed: true })
    await render()
  })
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
    metrics(['状态', pretty(batch.status)], ['成功', batch.successCount], ['失败', batch.failedCount], ['已选', batch.selectedCount ?? '—'], ['未选择', batch.unselectedCount ?? '—'], ['保留', batch.blockedCount ?? '—'],
      ['已选但未执行', batch.selectedCount == null || batch.unselectedCount == null || batch.blockedCount == null
        ? '—' : batch.skippedCount - batch.unselectedCount - batch.blockedCount], ['待核实', batch.recoveryCount]),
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
    table(['原位置', '目标', '结果', '详情', '处理状态', ...(recovering ? ['原位置现在', '目标现在'] : [])], batch.entries.map((entry) =>
      [entry.operation.source, entry.operation.target, pretty(entry.state), entry.code ?? date(entry.finishedAt), resolutionAction(entry, batch),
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
  const batches = await api('recovery', { offset: state.offset, limit: pageSize + 1, processed: state.processed })
  return add(el('div'), section('中断与待核实批次',
    toolbar(button('待处理', () => { state.processed = false; return page(0) }),
      button('已处理', () => { state.processed = true; return page(0) })),
    batches.length ? table(['日期', '目录', '状态', '成功 / 未执行 / 待核实', ''], batches.slice(0, pageSize).map((batch) =>
      [date(batch.startedAt), batch.rootPath, `${pretty(batch.status)} · ${batch.items} 项${batch.interrupted ? '（曾中断）' : ''}`,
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
  if (root) depth.dataset.rootSettings = exclude.dataset.rootSettings = '1'
  const privacy = select([['0', 'L0 完全离线'], ['1', 'L1 基础元数据'],
    ['2', 'L2 文件名及相对路径'], ['3', 'L3 标题及内容片段']], String(root?.aiPrivacy ?? 0))
  const share = checked('允许 DSH 模型查看文件元数据', root?.shareMetadata, Number(privacy.value) < 2)
  privacy.addEventListener('change', () => {
    share.control.disabled = Number(privacy.value) < 2
    if (share.control.disabled) share.control.checked = false
  })
  const write = checked('允许人工审批后整理', root?.allowWrite, !state.writable)
  return section(root ? '目录权限' : '添加目录',
    section('扫描范围', toolbar(field('绝对路径', path, true), field('最大扫描深度', depth), field('排除规则（逗号分隔）', exclude, true))),
    capability ? section('目录能力',
      metrics(['可读取', capability.readable ? '是' : '否'], ['可生成预览', capability.canPreview ? '是' : '否'],
        ['可安全执行', capability.canExecute ? '是' : '否']),
      el('p', capabilityMessage(capability)),
      el('p', [`${capability.platform} / ${capability.arch}`, capability.volume?.filesystem,
        capability.volume && (capability.volume.local ? capability.volume.removable ? '可移除本地卷' : '本地卷' : '网络卷'),
        capability.volume?.caseSensitive !== null && capability.volume && (capability.volume.caseSensitive ? '区分大小写' : '不区分大小写')]
        .filter(Boolean).join(' · '), 'muted')) : null,
    section('整理写入', write.label),
    section('DSH 对话可见范围', share.label, el('p', '名称和相对路径等元数据可随工具结果进入对话模型。', 'muted')),
    section('Web AI 建议', field('允许发送的 AI 数据级别', privacy), el('p', 'L3 不发送路径字段，正文仍可能含敏感信息。', 'muted')),
    el('p', 'DSH 模型访问需达到 L2 并单独开启。AI 建议逐文件确认发送。已发送的数据无法由插件撤回。', 'muted'),
    toolbar(button(root ? '保存目录设置' : '授权目录', async () => {
      if (!depth.value || !depth.checkValidity()) throw new Error('请输入最大深度，0 表示仅扫描根层。')
      const values = { maxDepth: +depth.value, exclude: exclude.value.split(',').map((part) => part.trim()).filter(Boolean),
        shareMetadata: !share.control.disabled && share.control.checked, allowWrite: write.control.checked, aiPrivacy: Number(privacy.value) }
      const delta = Object.fromEntries(Object.entries(values).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(root?.[key])))
      if (root && Object.keys(delta).length) {
        const impact = await api('root-impact', { rootId: root.id })
        const affected = 'maxDepth' in delta || 'exclude' in delta ? impact.scans : impact.running
        if (!confirm(`将失效 ${affected} 次扫描和 ${impact.plans} 个预览，停止 ${impact.running} 次扫描、${impact.ai} 个 AI 请求和 ${impact.duplicates ?? 0} 个查重任务。确认保存？`)) return
      }
      let result
      try {
        result = root ? await api('root-update', { rootId: root.id, expectedRevision: root.revision, ...delta }) :
          await api('root-add', { path: path.value, ...values })
      } catch (error) {
        if (error.code !== 'SFB_ROOT_STALE') throw error
        const latest = (await api('roots')).roots.find((entry) => entry.id === root.id)
        if (!latest) throw error
        const choice = await choose(error.message, table(['设置', '当前生效', '本次草稿'],
          Object.keys(values).map((key, index) => [['深度','排除项','DSH 共享','整理写入','AI 上限'][index],
            JSON.stringify(latest[key]), JSON.stringify(values[key])])),
          [['reload', '加载最新设置'], ['apply', '仅套用深度和排除项']])
        await refreshRoots()
        await render()
        if (choice === 'apply') {
          const fields = panel.querySelectorAll('[data-root-settings]')
          for (const control of fields) control.value = control.type === 'number' ? values.maxDepth : values.exclude.join(', ')
          notify('已套用扫描设置，请重新核对并保存。')
        }
        return
      }
      state.root = result.id
      if (root?.revision !== result.revision) state.plan = null
      if (!root || 'maxDepth' in delta || 'exclude' in delta) state.scan = state.search = null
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

async function capacityView() {
  const rootId = state.root
  const scans = await api('capacity', { rootId })
  return section('扫描索引容量', el('p', '估算值为索引记录字节数，不含 SQLite 索引开销。清理不会删除磁盘文件、隐私记录或操作证据。'),
    table(['扫描日期','状态','条目','估算占用','操作'], scans.map((scan) => [
      date(scan.started_at), pretty(scan.status), scan.entries, bytes(scan.bytes),
      scan.referenced ? '预览、批次或恢复正在引用' : button('清理此索引', async () => {
        if (!confirm(`确认清理 ${date(scan.started_at)} 的 ${scan.entries} 条索引？旧搜索和查重结果将失效。`)) return
        await api('index-clean', { rootId, scanId: scan.id, generation: scan.generation, confirmed: true })
        if (scan.id === state.scan) state.scan = state.search = null
        await render()
      }, 'danger', ['running','pending'].includes(scan.status)),
    ])))
}

async function settingsView() {
  const { rules, rulesRevision } = await api('rules')
  const saveRules = async ({ rules: next }) => {
    try { return await api('rules-save', { rules: next, expectedRevision: rulesRevision }) }
    catch (error) {
      if (error.code === 'SFB_RULES_STALE') {
        const current = await api('rules')
        ruleForm.append(section(error.message, el('p', '当前规则'), el('pre', JSON.stringify(current.rules, null, 2)),
          el('p', '本次草稿'), el('pre', JSON.stringify(next, null, 2)), button('加载最新规则', render)))
      }
      throw error
    }
  }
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
        await saveRules({ rules: [...rules.filter((item) => item.id !== updated.id), updated] })
        await render()
      }, 'primary')))
  }
  return add(el('div'), root && !root.needsReauthorization && button('扫描索引容量', () => view('capacity')), rootForm(), root ? rootForm(root, capability) : null, section('默认保护',
    el('p', state.excluded.join('、'), 'muted'), el('p', `操作历史默认保留 ${state.retention} 天；待核实记录继续保留。`, 'muted')),
  section('分类规则', button('新增规则', () => openRule()), table(['规则', '优先级', '状态', '操作'], rules.map((rule) =>
    [rule.name, rule.priority, rule.enabled === false ? '停用' : '启用', toolbar(button('编辑', () => openRule(rule)),
      button(rule.enabled === false ? '启用' : '停用', async () => {
        await saveRules({ rules: rules.map((entry) => entry.id === rule.id ? { ...entry, enabled: entry.enabled === false } : entry) })
        await render()
      }),
      button('删除规则', async () => {
        if (!confirm(`删除规则「${rule.name}」？`)) return
        await saveRules({ rules: rules.filter((entry) => entry.id !== rule.id) })
        await render()
      }, 'danger'))]))), ruleForm)
}

function datetimeInput(value) {
  if (value == null) return ''
  const time = new Date(value)
  return new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

let renderId = 0
let poll
function schedule() {
  clearTimeout(poll)
  poll = setTimeout(() => render().catch(showError), 1000)
}

async function render(search) {
  clearTimeout(poll)
  const id = ++renderId
  const titles = { capacity: '索引容量', overview: '概览', scan: '扫描与分类', duplicates: '重复文件', plan: '整理预览',
    history: '操作历史', settings: '目录与规则', recovery: '异常恢复' }
  for (const option of document.querySelectorAll('nav button')) {
    if (option.dataset.view === state.view) option.setAttribute('aria-current', 'page')
    else option.removeAttribute('aria-current')
  }
  panel.setAttribute('aria-busy', 'true')
  try {
    const body = currentRoot()?.needsReauthorization && !['settings','recovery','history'].includes(state.view) ? await overview() :
      state.view === 'capacity' ? await capacityView() : state.view === 'recovery' ? await recoveryView() : state.view === 'settings' ? await settingsView()
      : state.view === 'history' ? await history() :
      !state.root || state.view === 'overview' ? await overview() :
      state.view === 'scan' ? await scans(false, search) : state.view === 'duplicates' ? await scans(true) : await planView()
    if (id === renderId) panel.replaceChildren(el('h2', titles[state.view]), body)
  } finally {
    if (id === renderId) panel.setAttribute('aria-busy', 'false')
  }
}

for (const option of document.querySelectorAll('nav button')) {
  option.addEventListener('click', () => view(option.dataset.view).catch(showError))
}
rootPicker.addEventListener('change', async () => {
  const next = rootPicker.value
  rootPicker.value = state.root ?? ''
  try {
    if (!await leave()) return
    state.root = next || null
    rootPicker.value = next
    state.scan = state.plan = state.batch = state.fileDuplicates = state.search = null
    await page(0)
  } catch (error) { showError(error) }
})
async function syncAccess() {
  if (state.database?.degraded || !state.root || panel.getAttribute('aria-busy') === 'true') return
  const id = state.root
  const { roots } = await api('roots')
  if (id !== state.root) return
  const latest = roots.find((root) => root.id === id)
  if (latest?.revision === currentRoot()?.revision) return
  if (latest && state.view === 'settings') return // Keep the conflict and draft for review.
  draft = state.reviewed = state.plan = state.scan = state.search = null
  duplicateJobs.clear()
  for (const request of requests) request.abort()
  document.querySelectorAll('dialog[open]').forEach((dialog) => dialog.close())
  panel.replaceChildren()
  await refreshRoots()
  await view('overview')
  notify(latest ? '目录权限已更新，请重新核对。' : '原目录权限已撤销。')
}
let checkingAccess = false
async function checkAccess() {
  if (checkingAccess || document.hidden || !state.root) return
  checkingAccess = true
  try { await syncAccess() } catch (error) {
    if (error.code === 'SFB_FORBIDDEN') {
      clearInterval(accessTimer)
      clearTimeout(poll)
      window.removeEventListener('focus', checkAccess)
      error.hint = '请刷新页面，重新登录 DSH 后再核对操作。'
    }
    showError(error)
  } finally { checkingAccess = false }
}
window.addEventListener('focus', checkAccess)
const accessTimer = setInterval(checkAccess, 5000)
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
