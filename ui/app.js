const panel = document.querySelector('#panel')
const rootPicker = document.querySelector('#root')
const notice = document.querySelector('#notice')
const problem = document.querySelector('#problem')
const nonce = document.querySelector('meta[name=sfb-nonce]').content
const pageSize = 25
const state = { view: 'overview', roots: [], root: null, scan: null, plan: null, batch: null, offset: 0, searchSort: 'path_asc', historyScope: 'all', historyKind: '' }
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

function segmented(items) {
  const group = el('div', '', 'segmented')
  group.setAttribute('role', 'group')
  for (const [label, active, task] of items) {
    const control = button(label, task)
    control.setAttribute('aria-pressed', String(Boolean(active)))
    group.append(control)
  }
  return group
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
const bytes = (n) => n < 1024 ? `${n} B` : n < 1_048_576 ? `${(n / 1024).toFixed(1)} KiB` :
  n < 1_073_741_824 ? `${(n / 1_048_576).toFixed(1)} MiB` : `${(n / 1_073_741_824).toFixed(1)} GiB`
const currentRoot = () => state.roots.find((root) => root.id === state.root)
const paging = (total) => toolbar(
  button('上一页', () => page(Math.max(0, state.offset - pageSize)), '', !state.offset),
  el('span', total ? `第 ${state.offset + 1}–${Math.min(state.offset + pageSize, total)} 项，共 ${total} 项` : '没有记录', 'muted'),
  button('下一页', () => page(state.offset + pageSize), '', state.offset + pageSize >= total),
)

let draft
const requests = new Set()
function choose(title, content, actions, focus = document.activeElement) {
  const dialog = el('dialog')
  const heading = el('h3', title)
  heading.id = 'dialog-' + crypto.randomUUID()
  dialog.setAttribute('aria-labelledby', heading.id)
  const controls = toolbar()
  return new Promise((resolve) => {
    for (const [key, name, style = ''] of actions) {
      const option = button(name, () => dialog.close(key), style)
      option.autofocus = !controls.childElementCount
      controls.append(option)
    }
    add(dialog, heading, content, controls)
    document.body.append(dialog)
    dialog.onclose = () => {
      dialog.remove()
      resolve(dialog.returnValue)
      requestAnimationFrame(() => { if (document.activeElement === document.body) focus?.focus() })
    }
    dialog.showModal()
  })
}

async function confirmDialog(title, message, confirmLabel, style = 'primary', cancelLabel = '取消', focus = document.activeElement) {
  const answer = await choose(title, el('p', message), [['cancel', cancelLabel], ['ok', confirmLabel, style]], focus)
  return answer === 'ok'
}

async function settleDraft() {
  const current = draft
  if (current?.dirty.size) {
    const answer = await choose('本页有未保存的修改', el('p', `已修改 ${current.dirty.size} 项，离开前如何处理？`),
      [['stay', '继续编辑'], ['save', '保存后离开'], ['discard', '放弃更改']])
    if (current !== draft || !answer || answer === 'stay') return false
    if (answer === 'save') await current.save()
    return current === draft
  }
  return true
}

async function leave() {
  if (!await settleDraft()) return false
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
  if (state.view === 'scan' && name !== 'scan') state.pendingFilters = null
  state.planView = 'all'
  state.view = name
  state.offset = 0
  if (name === 'history') state.batch = value ?? null
  if (name === 'recovery') state.recoveryBatch = value ?? null
  if (name === 'plan' && value !== undefined) state.plan = value || null
  if (name === 'scan' && value) selectScan(value)
  return render()
}

async function refreshRoots() {
  const result = await api('roots')
  state.roots = result.roots
  state.writable = result.writable
  state.excluded = result.excludedNames
  state.retention = result.retention
  state.maxDepth = result.maxDepth ?? 6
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
  ), add(el('div', '', 'overview-grid'),
    add(el('div', '', 'overview-main'),
      section('工作目录', el('p', currentRoot()?.path), el('p', capabilityMessage(capability)), toolbar(
        button('扫描文件', startScan, 'primary'), button('目录与规则', () => view('settings')),
      )),
      section('最近预览', ...(result.plans.length ? result.plans.map((plan) => add(el('div', '', 'ledger-row'),
        add(el('div', '', 'ledger-info'),
          el('strong', `${plan.operationCount} 项`),
          el('span', date(plan.createdAt), 'ledger-meta')),
        plan.batchId ? button('查看执行结果', () => view('history', plan.batchId)) : button('查看预览', () => view('plan', plan.id)),
      )) : [el('p', '暂无整理预览。', 'muted')])),
    ),
    add(el('div', '', 'overview-aside'),
      section('最近整理', ...(result.history.length ? result.history.map((batch) => add(el('div', '', 'ledger-row'),
        add(el('div', '', 'ledger-info'),
          el('strong', batch.kind === 'undo' ? '撤销' : '整理', batch.kind === 'undo' ? 'ledger-kind ledger-kind--undo' : 'ledger-kind'),
          el('span', `${date(batch.startedAt)} · ${pretty(batch.status)} · ${batch.successCount} 成功 / ${batch.failedCount} 失败 / ${batch.skippedCount} 跳过`, 'ledger-meta')),
        button('查看结果', () => view('history', batch.id)),
      )) : [el('p', '暂无执行记录。', 'muted')])),
    ),
  ))
}

function selectScan(id) {
  state.scan = id
  state.search = state.pendingFilters = null
  state.searchSort = 'path_asc'
}

function currentRequest() {
  const id = renderId, root = state.root
  return () => id === renderId && root === state.root
}

async function startScan() {
  const active = currentRequest()
  const scan = await api('scan', { rootId: state.root })
  if (active()) await view('scan', scan.id)
}

async function sourceScan(scans, id, rootId) {
  try {
    const scan = scans.find((entry) => entry.id === id) ?? await api('scan-status', { scanId: id, limit: 0 })
    if (scan.id === id && scan.rootId === rootId && !scan.invalidated) return scan
  } catch (error) {
    if (error.code !== 'SFB_SCAN_NOT_FOUND') throw error
  }
}

const duplicateJobs = new Map()
async function scans(forDuplicates = false, search = state.search) {
  const request = renderId
  const rootId = state.root
  const info = await api('overview', { rootId: state.root })
  if (request !== renderId) return el('div')
  const eligible = forDuplicates ? info.scans.filter((scan) => ['completed', 'partial'].includes(scan.status)) : info.scans
  if (state.scan && !eligible.some((scan) => scan.id === state.scan)) {
    const prior = await sourceScan(info.scans, state.scan, rootId)
    if (request !== renderId || rootId !== state.root) return el('div')
    if (prior && (!forDuplicates || ['completed', 'partial'].includes(prior.status))) eligible.unshift(prior)
    else {
      const choices = select([['', '请选择扫描'], ...eligible.map((scan) => [scan.id, date(scan.startedAt)])], '')
      choices.addEventListener('change', () => {
        if (choices.value) { selectScan(choices.value); page(0).catch(showError) }
      })
      return section('请重新选择扫描', el('p', '原扫描已失效或尚不可用，未自动切换到其他扫描。'),
        toolbar(field('扫描任务', choices), button('重新扫描', startScan)))
    }
  }
  const current = latest(eligible, state.scan)
  if (!current) return section(null, el('p', '此目录暂无扫描结果。'), button('扫描文件', startScan, 'primary'))
  state.scan = current.id
  const picker = select(eligible.map((scan) => [scan.id, `${date(scan.startedAt)} · ${pretty(scan.status)}`]), current.id)
  picker.addEventListener('change', () => {
    selectScan(picker.value)
    page(0).catch(showError)
  })
  const content = el('div')
  content.append(toolbar(field('扫描任务', picker), button('重新扫描', startScan)))
  if (forDuplicates) {
    const key = rootId + '/' + current.id
    const existing = duplicateJobs.get(key)
    const minimum = input('number', existing?.minSize ?? 0)
    minimum.min = '0'
    minimum.setAttribute('aria-label', '最小字节数')
    let dupStartSeq = 0
    let minPills = []
    const startWith = async (minSize) => {
      if (!Number.isFinite(minSize) || minSize < 0) throw new Error('最小字节数必须大于或等于 0。')
      const seq = ++dupStartSeq
      minimum.value = String(minSize)
      start.disabled = true
      for (const pill of minPills) pill.disabled = true
      try {
        const result = await api('duplicates-start', { scanId: current.id, minSize })
        if (seq !== dupStartSeq || request !== renderId || current.id !== state.scan || rootId !== state.root) return
        duplicateJobs.set(key, { ...result, minSize })
        await page(0)
      } finally {
        if (seq === dupStartSeq && request === renderId) {
          start.disabled = false
          for (const pill of minPills) pill.disabled = false
        }
      }
    }
    const start = button('检测重复文件', () => startWith(+minimum.value), 'primary')
    minPills = [
      ['全部', 0],
      ['≥ 1 MiB', 1_048_576],
      ['≥ 10 MiB', 10_485_760],
      ['≥ 100 MiB', 104_857_600],
    ].map(([label, bytesVal]) => {
      const pill = button(label, () => startWith(bytesVal))
      pill.setAttribute('aria-pressed', String((existing?.minSize ?? 0) === bytesVal))
      return pill
    })
    const minGroup = add(el('div', '', 'segmented'), ...minPills)
    minGroup.setAttribute('role', 'group')
    const header = section('完全重复的文件',
      toolbar(field('最小字节数', minimum), start),
      toolbar(el('small', '快速门槛', 'muted'), minGroup),
      el('p', '理论冗余，不代表实际可释放空间。硬链接只计一次。隔离仅移动副本至 _待核对重复/，不会删除文件。', 'muted'))
    content.append(header)
    if (!existing) return content
    const { jobId } = existing
    try {
      const job = await api('duplicates-status', { jobId })
      if (request !== renderId || current.id !== state.scan || job.scanId !== current.id) return content
      const statusText = (info) => `${pretty(info.status)} · ${info.candidates ? '已核验 ' + info.verified + ' / ' + info.candidates + ' 个候选文件' : '按大小分组'}`
      const progressText = el('p', statusText(job))
      progressText.setAttribute('role', 'status')
      header.append(progressText)
      if (['queued', 'running'].includes(job.status)) {
        start.disabled = true
        for (const pill of minPills) pill.disabled = true
        const bar = el('progress', '', 'task-progress')
        if (job.candidates > 0) {
          bar.max = job.candidates
          bar.value = job.verified
        }
        header.append(bar, button('停止查重', async () => {
          await api('duplicates-cancel', { jobId })
          if (request === renderId) await render()
        }))
        scheduleTask(request, async () => {
          const next = await api('duplicates-status', { jobId })
          if (request !== renderId || current.id !== state.scan || next.scanId !== current.id) return false
          progressText.textContent = statusText(next)
          if (next.candidates > 0) {
            bar.max = next.candidates
            bar.value = next.verified
          } else {
            bar.removeAttribute('value')
          }
          if (!['queued', 'running'].includes(next.status)) {
            await render()
            return false
          }
          return true
        })
      }
      if (job.status === 'cancelled') header.append(el('p', '本次检测已取消，可重新检测。'))
      if (job.status === 'failed') header.append(el('p', '检测失败，请核对目录权限后重新检测。', 'error'))
      if (!['completed', 'partial'].includes(job.status)) return content
      const results = await api('duplicates-page', { jobId, offset: state.offset, limit: pageSize })
      if (request !== renderId || rootId !== state.root) return content
      header.append(metrics(['重复组', results.groupCount], ['涉及路径', results.totalPaths],
        ['理论冗余', bytes(results.totalRedundantBytes)], ['校验失败', results.failed]))
      const quarantine = async (groupId) => {
        const plan = await api('duplicates-quarantine', groupId ? { jobId, groupId } : { jobId })
        if (request === renderId) await view('plan', plan.id)
      }
      header.append(toolbar(
        button('导出查重 JSON', async () => {
          const report = await api('duplicates-report', { jobId })
          const link = el('a')
          link.href = report.url
          link.click()
        }),
        results.groupCount > 0 ? button('预览隔离全部副本', () => quarantine(), 'primary') : null,
      ))
      if (results.scanPartial || results.failed) {
        header.append(el('p', `${results.scanPartial ? '扫描不完整。' : ''}仅统计已核验的文件，请重新扫描后再检测。`, 'error'))
      } else if (!results.groupCount) header.append(el('p', '此次检测未发现重复文件。'))
      for (const group of results.groups) {
        const paths = el('div')
        const draw = (items, offset) => {
          const load = async (pathOffset) => {
            const result = await api('duplicates-page', { jobId, groupId: group.id, pathOffset })
            if (request === renderId) draw(result.groups[0].paths, pathOffset)
          }
          paths.replaceChildren(add(el('ul', '', 'dup-paths'), ...items.map((path) =>
            add(el('li', '', path === group.suggestedKeep ? 'dup-path-row dup-path-row--keep' : 'dup-path-row'),
              el('span', path),
              button('复制路径', () => copyText(path), 'pill')))))
          if (group.count > pageSize) paths.append(toolbar(
            button('上一页路径', () => load(offset - pageSize), '', !offset),
            button('下一页路径', () => load(offset + pageSize), '', offset + pageSize >= group.count)))
        }
        draw(group.paths, 0)
        content.append(add(el('section', '', 'dup-group'),
          el('h3', `${group.count} 个文件 · 理论冗余 ${bytes(group.redundantBytes)}`),
          toolbar(el('p', `建议保留 ${group.suggestedKeep}`, 'muted'),
            button('预览隔离副本', () => quarantine(group.id))), paths))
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
  if (request !== renderId || rootId !== state.root || scan.rootId !== rootId) return content
  const scanMetrics = metrics(['状态', pretty(scan.status)], ['文件', scan.files], ['子目录', scan.directories], ['跳过', scan.skipped], ['失败', scan.failed])
  content.append(scanMetrics)
  if (scan.warnings.length) content.append(section('扫描问题', add(el('ul'), ...scan.warnings.map((warning) =>
    el('li', `${warning.path || '根目录'} · ${warning.code}`)))))
  if (['pending', 'running'].includes(scan.status)) {
    const bar = el('progress', '', 'task-progress')
    content.append(bar, button('取消扫描', async () => { await api('scan-cancel', { scanId: scan.id }); await render() }))
    const values = scanMetrics.querySelectorAll('strong')
    scheduleTask(request, async () => {
      const next = await api('scan-status', { scanId: scan.id, limit: 0 })
      if (request !== renderId || rootId !== state.root || next.rootId !== rootId) return false
      const items = [pretty(next.status), next.files, next.directories, next.skipped, next.failed]
      items.forEach((value, index) => { if (values[index]) values[index].textContent = String(value) })
      if (!['pending', 'running'].includes(next.status)) {
        await render()
        return false
      }
      return true
    })
    return content
  }
  if (['completed', 'partial'].includes(scan.status)) {
    return searchPanel(content, scan, search)
  }
  content.append(table(['相对路径', '分类', '分类依据', '大小', '修改时间'], scan.entries.map((file) =>
    [file.relativePath, file.classification?.category ?? '目录', file.classification?.reason, bytes(file.size), date(file.modifiedAt)])))
  content.append(paging(scan.files + scan.directories))
  return content
}

const filterLabels = { name: '文件名', extension: '扩展名', directory: '目录', category: '分类',
  minSize: '最小大小', maxSize: '最大大小', after: '修改日期自', before: '修改日期至' }

const sizeUnits = [
  ['1', 'B'],
  ['1024', 'KiB'],
  ['1048576', 'MiB'],
  ['1073741824', 'GiB'],
]

function splitSizeBytes(raw) {
  if (raw == null || raw === '') return { amount: '', unit: '1048576' }
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return { amount: String(raw), unit: '1' }
  if (n === 0) return { amount: '0', unit: '1' }
  for (const [factor] of [...sizeUnits].reverse()) {
    const f = Number(factor)
    if (f > 1 && n % f === 0) return { amount: String(n / f), unit: factor }
  }
  return { amount: String(n), unit: '1' }
}

function formatSizeFilter(raw) {
  const { amount, unit } = splitSizeBytes(raw)
  const label = sizeUnits.find(([f]) => f === unit)?.[1] ?? 'B'
  return `${amount} ${label}`
}

function formatChipValue(key, value) {
  if (key === 'minSize' || key === 'maxSize') return formatSizeFilter(value)
  return value
}

function sizeField(label, initialBytes) {
  const initial = splitSizeBytes(initialBytes)
  const amount = input('number', initial.amount)
  amount.min = '0'
  amount.step = 'any'
  amount.setAttribute('aria-label', label)
  const unit = select(sizeUnits, initial.unit)
  unit.setAttribute('aria-label', `${label}单位`)
  const wrap = add(el('div', '', 'field'), el('span', label), add(el('div', '', 'size-group'), amount, unit))
  const getBytes = () => {
    if (amount.value === '') return ''
    const n = Number(amount.value) * Number(unit.value)
    return Number.isFinite(n) && n >= 0 ? String(Math.round(n)) : amount.value
  }
  const isValid = () => amount.value === '' || (amount.validity.valid && Number.isFinite(Number(amount.value)) && Number(amount.value) >= 0)
  return { wrap, amount, unit, getBytes, isValid }
}

function dateDaysAgo(days) {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  d.setDate(d.getDate() - days)
  return datetimeInput(d.getTime()).slice(0, 10)
}

const searchSortOptions = [
  ['path_asc', '路径 A → Z'],
  ['size_desc', '大小从大到小'],
  ['size_asc', '大小从小到大'],
  ['mtime_desc', '最近修改优先'],
  ['mtime_asc', '最早修改优先'],
]

function filterQuery(values) {
  const { after, before, ...query } = values
  for (const key of ['minSize', 'maxSize']) {
    if (query[key] != null && query[key] !== '') query[key] = Number(query[key])
  }
  if (after) query.modifiedAfter = new Date(after + 'T00:00:00').getTime()
  if (before) {
    const next = new Date(before + 'T00:00:00')
    next.setDate(next.getDate() + 1)
    query.modifiedBefore = next.getTime() - 1
  }
  return query
}

function restoreFilters(plan) {
  const values = {}
  let loss = Boolean(plan.options?.filters || plan.options?.category)
  for (const [key, value] of Object.entries(plan.scope.filters)) {
    if (key === 'modifiedAfter' || key === 'modifiedBefore') {
      const field = key === 'modifiedAfter' ? 'after' : 'before'
      const day = Number.isFinite(new Date(value).getTime()) ? datetimeInput(value).slice(0, 10) : ''
      if (day && filterQuery({ [field]: day })[key] === value) values[field] = day
      else loss = true
    } else if (Object.hasOwn(filterLabels, key)) values[key] = String(value)
    else loss = true
  }
  const extension = plan.options?.extension?.replace(/^\./u, '').toLowerCase()
  if (extension) {
    if (values.extension && values.extension.replace(/^\./u, '').toLowerCase() !== extension) loss = true
    else values.extension = extension
  }
  return { values, loss }
}

async function searchPanel(content, scan, search) {
  const active = currentRequest()
  const pending = search == null && state.pendingFilters?.id === scan.id ? state.pendingFilters : null
  const applied = search ?? {}
  const initial = pending?.values ?? applied
  const counts = scan.counts ?? {}
  const topExtensions = scan.topExtensions ?? []
  const directories = scan.directories ?? []
  const categories = new Set(Object.keys(counts))
  if (initial.category) categories.add(initial.category)
  const dirInput = input('text', initial.directory, '例如 工作/文档')
  let dirList = null
  if (directories.length) {
    const listId = 'sfb-dirs-' + scan.id
    dirInput.setAttribute('list', listId)
    dirList = add(el('datalist'), ...directories.map((dir) => {
      const option = el('option')
      option.value = dir
      return option
    }))
    dirList.id = listId
  }
  const minSizeField = sizeField('最小大小', initial.minSize)
  const maxSizeField = sizeField('最大大小', initial.maxSize)
  const controls = {
    name: input('text', initial.name, '文件名关键字'),
    extension: input('text', initial.extension, '例如 pdf'),
    directory: dirInput,
    category: select([['', '不限'], ...Array.from(categories, (key) => [key, key])], initial.category),
    minSize: minSizeField.amount,
    maxSize: maxSizeField.amount,
    after: input('date', initial.after),
    before: input('date', initial.before),
  }
  const values = () => {
    const out = {}
    for (const [key, control] of Object.entries(controls)) {
      if (key === 'minSize') { const v = minSizeField.getBytes(); if (v !== '') out.minSize = v }
      else if (key === 'maxSize') { const v = maxSizeField.getBytes(); if (v !== '') out.maxSize = v }
      else if (control.value !== '') out[key] = control.value
    }
    return out
  }
  const submit = el('button', '查找', 'primary')
  submit.type = 'submit'
  const form = add(el('form', '', 'toolbar filter-form'),
    field(filterLabels.name, controls.name),
    field(filterLabels.extension, controls.extension),
    field(filterLabels.directory, controls.directory),
    field(filterLabels.category, controls.category),
    minSizeField.wrap,
    maxSizeField.wrap,
    field(filterLabels.after, controls.after),
    field(filterLabels.before, controls.before),
    submit,
    button('清除筛选', () => render({})),
    dirList,
  )
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    if (event.isTrusted) render(values()).catch(showError)
  })
  if (scan.status === 'partial') content.append(el('p', `仅含已读取文件 · 失败 ${scan.failed} · ${scan.limited ? '达到扫描上限' : '未截断'}`, 'error'))
  if (pending) {
    content.append(el('p', pending.loss ? '含不可直接还原的条件，请重新确认范围并查找。' : '已带入原范围，请核对条件后查找。', pending.loss ? 'error' : 'muted'), form)
    return content
  }
  const offset = search === state.search ? state.offset : 0
  const result = await api('search', { scanId: scan.id, ...filterQuery(applied), sort: state.searchSort, offset, limit: pageSize })
  if (!active()) return content
  state.offset = offset
  state.search = search
  state.pendingFilters = null
  const filtered = result.scope.kind === 'filtered'
  const shortcuts = []
  const quick = (label, keys, next) => {
    const pressed = keys.every((key) => applied[key] === next[key])
    const control = button(label, () => {
      const query = { ...applied }
      for (const key of keys) delete query[key]
      return render(pressed ? query : { ...query, ...next })
    }, 'pill')
    control.setAttribute('aria-pressed', String(pressed))
    shortcuts.push(control)
    return control
  }
  const chips = Object.entries(applied).map(([key, value]) => {
    const text = formatChipValue(key, value)
    const control = button(`${filterLabels[key]} ${text} ×`, () => {
      const query = { ...applied }
      delete query[key]
      return render(query)
    }, 'chip')
    control.setAttribute('aria-label', `移除${filterLabels[key]} ${text}`)
    shortcuts.push(control)
    return control
  })
  const thirtyDaysAgo = dateDaysAgo(30)
  const sortPicker = select(searchSortOptions, state.searchSort)
  sortPicker.setAttribute('aria-label', '排序方式')
  sortPicker.addEventListener('change', () => {
    state.searchSort = sortPicker.value
    state.offset = 0
    render(applied).catch(showError)
  })
  const generate = async (all) => {
    const valid = currentRequest()
    if (all && !await confirmDialog('扩大预览范围', `将范围从 ${result.total} 个匹配文件扩大到本次扫描的全部 ${scan.files} 个文件？`, `改用全部 ${scan.files} 个文件`, 'primary')) return
    const scope = all ? (await api('search', { scanId: scan.id, limit: 0 })).scope : result.scope
    if (!valid() || !await confirmCoverage(scan)) return
    const plan = await api('plan', { scanId: scan.id, scope, confirmPartial: scan.status === 'partial' })
    if (valid()) await view('plan', plan.id)
  }
  const preview = button(filtered ? `只预览匹配的 ${result.total} 个文件` : `预览本次扫描的 ${scan.files} 个文件`,
    () => generate(false), 'primary', !result.total)
  const expand = button(`改用全部 ${scan.files} 个文件`, () => generate(true), '', !scan.files)
  const hint = el('span', '', 'muted')
  hint.setAttribute('role', 'status')
  const checkDirty = () => {
    const current = values()
    const dirty = Object.keys(controls).some((key) => current[key] !== applied[key] || !controls[key].validity.valid) ||
      !minSizeField.isValid() || !maxSizeField.isValid()
    preview.disabled = dirty || !result.total
    expand.disabled = dirty || !scan.files
    for (const control of shortcuts) control.disabled = dirty
    hint.textContent = dirty ? '请先应用筛选' : ''
  }
  form.addEventListener('input', checkDirty)
  form.addEventListener('change', checkDirty)
  const facetSection = section('扫描时分类',
    toolbar(
      ...Object.entries(counts).map(([category, count]) => quick(`${category} · ${count}`, ['category'], { category })),
      quick('大文件 ≥ 10 MiB', ['minSize', 'maxSize'], { minSize: '10485760' }),
      quick('大文件 ≥ 100 MiB', ['minSize', 'maxSize'], { minSize: '104857600' }),
      quick('空文件', ['minSize', 'maxSize'], { maxSize: '0' }),
      quick('30 天前', ['after', 'before'], { before: thirtyDaysAgo }),
    ),
    topExtensions.length ? toolbar(
      el('small', '常见类型', 'muted'),
      ...topExtensions.map(({ extension, count }) => quick(`.${extension} · ${count}`, ['extension'], { extension })),
    ) : null,
  )
  content.append(
    facetSection,
    form,
    toolbar(
      el('strong', `匹配 ${result.total} / ${scan.files}`),
      ...chips,
      hint,
      add(el('label', '', 'sort-picker'), el('span', '排序'), sortPicker),
    ),
    toolbar(preview, filtered && expand),
  )
  if (!result.total) {
    content.append(!scan.files ? section('本次扫描未读取到文件', button('重新扫描文件', startScan)) :
      section('没有符合条件的文件', el('p', '请调整条件或使用上方的「清除筛选」。')))
  } else {
    content.append(table(['相对路径', '分类', '分类依据', '大小', '修改时间'], result.files.map((file) =>
      [file.relativePath, file.classification?.category, file.classification?.reason, bytes(file.size), date(file.modifiedAt)])), paging(result.total))
  }
  return content
}

async function confirmCoverage(scan) {
  return scan.status !== 'partial' || await confirmDialog('部分扫描确认', '本次扫描不完整，是否只预览已读取的文件？', '继续预览已读取文件', 'primary')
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

function sourceLabel(plan, scan) {
  if (plan.undoBatchId) return `恢复原批次 · ${plan.undoBatchId}`
  if (plan.retryBatchId) return `原批次 ${plan.retryBatchId} · 已核实未执行`
  if (plan.duplicateQuarantine) {
    return [date(scan?.startedAt), '重复文件隔离预览 · _待核对重复/'].filter(Boolean).join(' · ')
  }
  const scope = plan.scope
  if (!scope) return '未记录范围，请重新查找'
  const { values, loss } = restoreFilters(plan)
  const conditions = Object.entries(values).map(([k, v]) => `${filterLabels[k]} ${formatChipValue(k, v)}`)
  if (loss) conditions.push('含不可直接还原的条件')
  const origin = scope.channel === 'model' ? '模型预览' : scope.kind === 'filtered' ? '搜索匹配' : '本次扫描'
  return [date(scan?.startedAt), `${origin} ${scope.count} / ${scan?.files ?? '—'}`, ...conditions].join(' · ')
}

const conflictLabels = {
  SFB_TARGET_EXISTS: ['目标已存在', '可修改目标名或取消勾选'],
  SFB_HARDLINK_READ_ONLY: ['硬链接只读', '硬链接暂不支持移动，已保留'],
  SFB_RULE_CONFLICT: ['规则冲突', '同优先级规则动作不一致，请调整优先级'],
  SFB_FILE_CHANGED: ['源文件已变', '请重新扫描后再生成预览'],
  SFB_PARENT_CHANGED: ['父目录变化', '请核对目标父目录名称或大小写'],
  SFB_INVALID_TARGET: ['名称过长', '请缩短目标路径或模板固定文本'],
  SFB_PATH_ESCAPE: ['路径受限', '目标位于排除范围或目录外'],
  SFB_CAPTURE_DATE_UNAVAILABLE: ['无拍摄日期', '可切换日期来源或取消勾选'],
  SFB_DOCUMENT_DATE_UNAVAILABLE: ['无文档日期', '可切换日期来源或取消勾选'],
  SFB_TITLE_UNAVAILABLE: ['未提取标题', '请移除 {title} 变量或手动命名'],
}

function operationBadge(item) {
  if (item.conflict) {
    const [label] = conflictLabels[item.conflict] ?? ['需核对']
    const badge = el('span', label, 'badge badge--conflict')
    badge.title = item.conflict
    return badge
  }
  const style = item.type === 'MOVE' ? 'badge--move' : item.type === 'RENAME' ? 'badge--rename' : 'badge--skip'
  return el('span', pretty(item.type), `badge ${style}`)
}

function samplePreviewText(sampleSource, mode, dirTemplate, nameTemplate) {
  const raw = sampleSource || '合同.pdf'
  const slash = raw.lastIndexOf('/')
  const origDir = slash < 0 ? '' : raw.slice(0, slash)
  const fileName = slash < 0 ? raw : raw.slice(slash + 1)
  const dot = fileName.lastIndexOf('.')
  const base = dot > 0 ? fileName.slice(0, dot) : fileName
  const ext = dot > 0 ? fileName.slice(dot + 1) : ''
  const today = dateDaysAgo(0)
  const vars = {
    name: base, ext, date: today, year: today.slice(0, 4), month: today.slice(5, 7),
    category: '文档', seq: '001', title: base,
  }
  const fill = (tpl) => tpl.replace(/\{([a-z]+)\}/gu, (m, k) => vars[k] ?? m)
  let dir = dirTemplate ? fill(dirTemplate) : (mode === 'rename' ? origDir : '文档')
  let outName = fileName
  if (nameTemplate) {
    outName = fill(nameTemplate)
    if (!nameTemplate.includes('{ext}') && ext && !outName.toLowerCase().endsWith('.' + ext.toLowerCase())) outName += '.' + ext
  }
  return `示例：${raw} → ${dir ? dir + '/' : ''}${outName}（仅供参考，冲突与标题截断以生成结果为准）`
}

function insertAtCursor(fieldEl, token) {
  const start = fieldEl.selectionStart ?? fieldEl.value.length
  const end = fieldEl.selectionEnd ?? fieldEl.value.length
  fieldEl.value = fieldEl.value.slice(0, start) + token + fieldEl.value.slice(end)
  fieldEl.focus()
  const next = start + token.length
  fieldEl.setSelectionRange(next, next)
  fieldEl.dispatchEvent(new Event('input', { bubbles: true }))
}

function impact(plan, scan) {
  const action = plan.undoBatchId ? '恢复' : '整理'
  return add(el('div', '', 'impact'),
    el('strong', `将${action} ${plan.operationCount} 项，共 ${bytes(plan.totalBytes)}`),
    el('p', sourceLabel(plan, scan)),
    metrics(['列出文件', plan.total], ['移动', plan.moves], ['重命名', plan.renames],
      ['未选择', plan.unselectedCount], ['保留', plan.blockedCount], ['其中冲突', plan.conflicts]),
    ...(plan.warnings ?? []).map((text) => el('p', text, 'error')),
    el('p', `当前列表 ${plan.filteredTotal} 项，本页显示 ${plan.operations.length} 项。确认将处理全部已选项。`, 'muted'))
}

async function reselect(plan) {
  const active = currentRequest()
  if (!await leave() || !active()) return
  selectScan(plan.scanId)
  if (plan.scope?.channel === 'local') state.pendingFilters = { id: plan.scanId, ...restoreFilters(plan) }
  state.view = 'scan'
  state.offset = 0
  await render()
}

function generator(scan, plan, sampleSource) {
  const options = plan?.options ?? {}
  const modes = select([['category', '按分类整理'], ['rename', '在原目录重命名'], ['combined', '分类并重命名']], options.mode)
  const dates = select([['modified', '文件修改时间（UTC）'], ['capture', '图片拍摄日期'], ['document', '文档标题日期']], options.dateSource)
  const destination = input('text', options.relativeDirectory, '例如 文档/合同/{year}')
  const subtype = input('text', options.subcategory, '例如 合同')
  const content = checked('提取文档标题辅助分类', options.classificationMode === 'content')
  const template = input('text', options.renameTemplate, '{date}_{seq}')
  const extension = input('text', options.extension ?? plan?.scope.filters.extension, '全部类型')
  extension.readOnly = Boolean(plan)
  const sample = el('p', '', 'sample-preview muted')
  const updateSample = () => {
    sample.textContent = samplePreviewText(sampleSource, modes.value, destination.value.trim(), template.value.trim())
  }
  for (const c of [modes, destination, template]) {
    c.addEventListener('input', updateSample)
    c.addEventListener('change', updateSample)
  }
  updateSample()
  const preset = (label, next) => button(label, () => {
    modes.value = next.mode
    destination.value = next.relativeDirectory ?? ''
    template.value = next.renameTemplate ?? ''
    updateSample()
  }, 'pill')
  const varRow = (label, targetEl, tokens) => add(el('div', '', 'var-chips'),
    el('small', label, 'muted'),
    ...tokens.map((tok) => button(tok, () => insertAtCursor(targetEl, tok), 'var-chip')))
  const guide = add(el('details', '', 'template-guide'),
    el('summary', '模板变量与示例'),
    varRow('重命名变量', template, ['{name}', '{ext}', '{date}', '{year}', '{month}', '{category}', '{seq}', '{title}']),
    varRow('目录变量', destination, ['{category}', '{year}', '{month}', '{date}']),
  )
  const generate = async () => {
    const active = currentRequest()
    const dirtyBefore = draft?.dirty.size
    if (!await confirmCoverage(scan) || !await settleDraft() || !active()) return
    const saved = dirtyBefore && !draft.dirty.size
    const controller = new AbortController()
    requests.add(controller)
    const editor = template.closest('.plan-editor')
    editor.inert = true
    let next
    try {
      const scope = plan?.scope ?? (await api('search', { scanId: scan.id, extension: extension.value, limit: 0 }, controller.signal)).scope
      if (!active() || controller.signal.aborted) return
      next = await api('plan', { scope, confirmPartial: scan.status === 'partial',
        scanId: scan.id, mode: modes.value, renameTemplate: template.value || undefined,
        extension: plan ? options.extension : extension.value || undefined,
        dateSource: dates.value, classificationMode: content.control.checked ? 'content' : 'rules',
        relativeDirectory: destination.value || undefined, subcategory: subtype.value || undefined,
      }, controller.signal)
    } catch (error) {
      if (controller.signal.aborted || !active()) return
      // A successful edit has a new digest even if generating the next preview failed.
      if (saved) await render()
      throw error
    } finally {
      editor.inert = false
      requests.delete(controller)
    }
    if (!active() || controller.signal.aborted) return
    draft = null
    await view('plan', next.id)
  }
  return section(plan ? '基于当前预览调整' : '新建预览',
    el('p', plan ? `沿用原范围 · ${sourceLabel(plan, scan)}` : `${date(scan.startedAt)} · ${pretty(scan.status)} · ${scan.files} 个文件`),
    plan && el('p', '新预览不会沿用手动调整、勾选和审批。修改筛选条件请重新选择范围。', 'muted'),
    add(el('div', '', 'preset-row'),
      el('small', '快捷预设', 'muted'),
      preset('按类型归档', { mode: 'category', relativeDirectory: '', renameTemplate: '' }),
      preset('按年月归档', { mode: 'category', relativeDirectory: '{category}/{year}/{month}', renameTemplate: '' }),
      preset('日期序号重命名', { mode: 'rename', relativeDirectory: '', renameTemplate: '{date}_{seq}' })),
    toolbar(field('整理方式', modes), field('模板', template), field('仅处理扩展名', extension),
      field('目标目录模板', destination), field('仅处理子分类', subtype), field('模板日期来源', dates), content.label),
    sample,
    guide,
    toolbar(button(plan ? '按原范围生成' : '生成', generate, 'primary'),
      plan && button('重新选择范围', () => reselect(plan))))
}

async function planView() {
  const active = currentRequest()
  const rootId = state.root
  const { plans, scans } = await api('overview', { rootId })
  const container = el('div', '', 'plan-editor')
  if (!active()) return container
  const picked = select([['', '新建预览'], ...plans.map((item) => [item.id, `${date(item.createdAt)} · ${item.operationCount} 项`])], state.plan)
  picked.addEventListener('change', () => {
    const next = picked.value
    picked.value = state.plan ?? ''
    view('plan', next).catch(showError)
  })
  container.append(toolbar(field('已有预览', picked)))
  const find = button('重新查找', () => view('scan'))
  if (!state.plan) {
    const scan = state.scan ? await sourceScan(scans, state.scan, rootId) : scans.find((s) => ['completed', 'partial'].includes(s.status))
    container.append(scan && ['completed', 'partial'].includes(scan.status) ? generator(scan) :
      section('请选择已完成的扫描', find))
    return container
  }
  let plan
  try {
    plan = await api('plan-detail', { planId: state.plan, view: state.planView, limit: pageSize, offset: state.offset })
  } catch (error) {
    if (!['SFB_PLAN_EXPIRED', 'SFB_PLAN_NOT_FOUND'].includes(error.code)) throw error
    container.append(section(null, el('p', error.message, 'error'), find))
    if (error.code !== 'SFB_PLAN_EXPIRED' || state.reviewed?.id !== state.plan || state.reviewed.rootId !== rootId) return container
    const previous = state.reviewed
    const origin = await sourceScan(scans, previous.scanId, rootId)
    if (active() && ['completed', 'partial'].includes(origin?.status)) container.append(generator(origin, previous))
    return container
  }
  if (!active()) return container
  const root = currentRoot()
  if (!root || plan.rootId !== rootId) return section('目录已变化', el('p', '请切换至原目录并重新核对预览。'))
  if (!plans.some((item) => item.id === plan.id)) picked.add(new Option(date(plan.createdAt), plan.id, true, true))
  if (plan.batchId) {
    container.append(section(null, el('p', '此预览已有执行记录。'), button('查看结果', () => view('history', plan.batchId))))
    return container
  }
  const scope = plan.scope
  const scan = scope && await sourceScan(scans, plan.scanId, rootId)
  if (!active()) return container
  const capability = await api('root-capability', { rootId })
  if (!active() || plan.id !== state.plan) return container
  state.reviewed = null
  if (scope && !plan.undoBatchId && !plan.retryBatchId && !plan.duplicateQuarantine) {
    if (!scan || !['completed', 'partial'].includes(scan.status)) {
      container.append(section('原扫描已失效', el('p', '请重新选择扫描后查找。'), button('重新查找', () => reselect(plan))))
      return container
    }
    if (scope.channel === 'local') {
      if (plan.options?.filters || plan.options?.category) {
        container.append(section('此预览含附加限制，请重新核对范围。', button('重新选择范围', () => reselect(plan))))
      } else {
        state.reviewed = { id: plan.id, rootId, scanId: plan.scanId, scope, options: plan.options }
        container.append(generator(scan, plan, plan.operations[0]?.source))
      }
    }
  }
  const dirty = new Map()
  const unsaved = el('p', '', 'error')
  unsaved.setAttribute('role', 'status')
  const edits = []
  const rows = plan.operations.map((item) => {
    const check = checked('', item.selected, item.conflict === 'SFB_HARDLINK_READ_ONLY')
    check.control.setAttribute('aria-label', `选择 ${item.source}`)
    const target = input('text', item.target ?? '', '填写相对目标路径')
    target.setAttribute('aria-label', `${item.source} 的目标位置`)
    target.readOnly = Boolean(plan.undoBatchId || plan.duplicateQuarantine) || check.control.disabled
    let privateName = false
    const resetRow = button('还原', () => {
      check.control.checked = item.selected
      target.value = item.target ?? ''
      privateName = false
      change()
    }, 'row-reset')
    resetRow.hidden = true
    resetRow.setAttribute('aria-label', `还原 ${item.source}`)
    const change = () => {
      const selected = check.control.checked
      const changedTarget = target.value !== (item.target ?? '')
      if (!changedTarget && selected === item.selected) dirty.delete(item.id)
      else dirty.set(item.id, { id: item.id, selected, target: changedTarget ? target.value : undefined, privateName })
      resetRow.hidden = !dirty.has(item.id)
      unsaved.textContent = dirty.size ? `本页有 ${dirty.size} 项未保存，保存后更新统计。` : ''
    }
    check.control.addEventListener('change', change)
    target.addEventListener('input', change)
    edits.push({ item, check: check.control, change })
    const level = state.roots.find((root) => root.id === plan.rootId)?.aiPrivacy ?? 0
    let activeAI
    const progress = el('span', '', 'muted')
    progress.setAttribute('role', 'status')
    const cancelAI = button('取消 AI 建议', () => activeAI?.abort())
    cancelAI.hidden = true
    const ai = state.ai && level > 0 && !plan.undoBatchId && !plan.duplicateQuarantine && button('AI 建议', async () => {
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
    const advice = item.conflict ? conflictLabels[item.conflict]?.[1] : null
    const reasonCell = add(el('div'),
      item.reason ? el('span', item.reason) : null,
      advice ? el('small', ` · ${advice}`, 'muted') : null,
      item.conflict ? el('small', ` (${item.conflict})`, 'muted conflict-code') : null,
    )
    return [check.control, item.source, el('span', bytes(item.size), 'size-cell'),
      add(el('div'), add(el('div', '', 'target-row'), target, resetRow), ai, ai && progress, ai && cancelAI),
      add(el('div', '', 'status-cell'), operationBadge(item), reasonCell)]
  })
  const save = async () => {
    if (!dirty.size) return plan
    try {
      const result = await api('plan-edit', { planId: plan.id, digest: plan.digest, edits: [...dirty.values()], view: state.planView, offset: state.offset })
      dirty.clear()
      unsaved.textContent = ''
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
    if (!active() || state.plan !== plan.id) throw new Error('请切换到原目录并重新核对。')
    if (dirty.size) { await save(); await render(); notify('预览已更新，请核对后再次确认。'); return }
    const action = plan.undoBatchId ? '恢复' : '整理'
    const answer = await choose(`核对${action}范围`, add(el('div'),
      el('p', `工作目录 · ${root.path}`), impact(plan, scan), el('p', '请确认已核对预览中的全部目标位置。')),
      [['cancel', '取消'], ['approve', `确认${action} ${plan.operationCount} 项`]], approval)
    if (answer !== 'approve' || !active() || dirty.size || state.plan !== plan.id) return
    const args = { planId: plan.id, digest: plan.digest }
    const grant = await api('approve', args)
    if (!active() || dirty.size || state.plan !== plan.id) return
    const payload = { ...args, token: grant.token }
    let batch
    try { batch = await api('execute', payload) } catch (error) {
      if (error.code && error.code !== 'SFB_BUSY') throw error
      batch = await api('receipt', payload)
      if (!batch) throw error
    }
    if (active()) await view('history', batch.id)
  }
  const changeView = async (view, offset = 0) => {
    if (!await leave()) return
    state.planView = view
    state.offset = offset
    await render()
  }
  const approval = button(plan.undoBatchId ? '确认撤销' : '确认执行', approve, 'primary', !plan.operationCount || plan.expiresAt <= Date.now())
  const ttlBadge = el('span', '', 'ttl-status')
  const updateTtl = () => {
    const remaining = plan.expiresAt - Date.now()
    const timeText = new Date(plan.expiresAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    if (remaining <= 0) {
      ttlBadge.textContent = '预览已过期，请重新生成'
      ttlBadge.className = 'ttl-status ttl-status--warn'
      approval.disabled = true
      clearInterval(ttlTimer)
      ttlTimer = undefined
      return
    }
    const mins = Math.max(1, Math.ceil(remaining / 60_000))
    ttlBadge.textContent = `预览有效至 ${timeText}（剩 ${mins} 分）`
    ttlBadge.className = remaining <= 120_000 ? 'ttl-status ttl-status--warn' : 'ttl-status'
  }
  updateTtl()
  ttlTimer = setInterval(updateTtl, 15_000)
  container.append(section(plan.undoBatchId ? '撤销预览' : '操作预览',
    ttlBadge,
    impact(plan, scan), unsaved,
    toolbar(segmented([
      ['全部', state.planView === 'all', () => changeView('all')],
      ['只看冲突', state.planView === 'conflicts', () => changeView('conflicts')],
      ['只看已选', state.planView === 'selected', () => changeView('selected')],
    ]), button('下一处冲突', () => changeView('conflicts', plan.nextConflictOffset), '', plan.nextConflictOffset == null)),
    capability.canExecute ? null : el('p', capabilityMessage(capability), 'muted'),
    toolbar(
      button('全选可用项', async () => {
        const current = await save()
        await api('plan-select', { planId: plan.id, digest: current.digest, selected: true })
        await render()
      }),
      button('取消全选', async () => {
        const current = await save()
        await api('plan-select', { planId: plan.id, digest: current.digest, selected: false })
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
        if (dirty.size && !await confirmDialog('放弃修改并取消整理', '确认放弃本页未保存修改并丢弃当前预览？', '放弃并丢弃', 'danger')) return
        await api('plan-discard', { planId: plan.id, digest: plan.digest })
        draft = null
        state.plan = null
        await render()
      }),
      capability.canExecute && (scope || plan.undoBatchId || plan.retryBatchId)
        ? approval : el('span', '只能预览'),
    ),
    table(['选择', '原路径', '大小', '目标路径', '状态与依据'], rows),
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
    if (!await confirmDialog('放弃此项', '放弃此项后不会自动重试，原文件和操作记录将保留。', '放弃此项', 'danger')) return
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
    if (!await confirmDialog('结束人工核实', '仅结束本条核实？结果仍未证实，不计成功。该目录需要重新扫描。', '确认结案', 'danger')) return
    await api('recovery-close', { id, token: observed.token, checked: true, confirmed: true })
    await render()
  })
}

async function history(recovering = false) {
  const request = renderId
  const batchId = recovering ? state.recoveryBatch : state.batch
  if (!batchId) {
    const scope = state.historyScope === 'current' && state.root ? 'current' : 'all'
    const rootId = scope === 'current' ? state.root : undefined
    const kind = state.historyKind || undefined
    const batches = await api('history', { offset: state.offset, limit: pageSize + 1, rootId, kind })
    return section(null,
      toolbar(
        segmented([
          ['全部目录', scope === 'all', () => { state.historyScope = 'all'; return page(0) }],
          ['当前目录', scope === 'current', () => { if (!state.root) return; state.historyScope = 'current'; return page(0) }],
        ]),
        segmented([
          ['全部类型', !state.historyKind, () => { state.historyKind = ''; return page(0) }],
          ['整理', state.historyKind === 'organize', () => { state.historyKind = 'organize'; return page(0) }],
          ['撤销', state.historyKind === 'undo', () => { state.historyKind = 'undo'; return page(0) }],
        ]),
        button('清理过期记录', async () => {
          notify(`已清理 ${(await api('cleanup')).deleted} 条记录。`)
          await render()
        }),
      ),
      batches.length ? table(['日期', '类型', '目录', '状态', '成功 / 失败 / 跳过', ''], batches.slice(0, pageSize).map((batch) =>
        [date(batch.startedAt), batch.kind === 'undo' ? '撤销' : '整理', batch.rootPath,
          pretty(batch.status), `${batch.successCount} / ${batch.failedCount} / ${batch.skippedCount}`,
          button('查看明细', () => view('history', batch.id))])) : el('p', '暂无操作记录。', 'muted'),
      toolbar(button('上一页', () => page(state.offset - pageSize), '', !state.offset),
        button('下一页', () => page(state.offset + pageSize), '', batches.length <= pageSize)))
  }
  const batch = await api(recovering ? 'recovery-detail' : 'batch', { batchId, offset: state.offset, limit: pageSize })
  if (request !== renderId) return el('div')
  const batchMetrics = metrics(['状态', pretty(batch.status)], ['成功', batch.successCount], ['失败', batch.failedCount], ['已选', batch.selectedCount ?? '—'], ['未选择', batch.unselectedCount ?? '—'], ['保留', batch.blockedCount ?? '—'],
    ['已选但未执行', batch.selectedCount == null || batch.unselectedCount == null || batch.blockedCount == null
      ? '—' : batch.skippedCount - batch.unselectedCount - batch.blockedCount], ['待核实', batch.recoveryCount])
  const progressBar = batch.status === 'running' ? el('progress', '', 'task-progress') : null
  if (progressBar) {
    progressBar.max = Math.max(1, batch.operationCount)
    progressBar.value = batch.successCount + batch.failedCount + batch.skippedCount
    const values = batchMetrics.querySelectorAll('strong')
    scheduleTask(request, async () => {
      const next = await api(recovering ? 'recovery-detail' : 'batch', { batchId, offset: state.offset, limit: pageSize })
      if (request !== renderId) return false
      const done = next.successCount + next.failedCount + next.skippedCount
      progressBar.max = Math.max(1, next.operationCount)
      progressBar.value = done
      const skippedSelected = next.selectedCount == null || next.unselectedCount == null || next.blockedCount == null
        ? '—' : next.skippedCount - next.unselectedCount - next.blockedCount
      const items = [pretty(next.status), next.successCount, next.failedCount, next.selectedCount ?? '—',
        next.unselectedCount ?? '—', next.blockedCount ?? '—', skippedSelected, next.recoveryCount]
      items.forEach((value, index) => { if (values[index]) values[index].textContent = String(value) })
      if (next.status !== 'running') {
        await render()
        return false
      }
      return true
    })
  }
  return section(batch.kind === 'undo' ? '撤销结果' : '整理结果', el('p', batch.rootPath),
    batchMetrics, progressBar,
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
        if (!await confirmDialog('恢复数据库备份', `确认恢复 ${date(backup.createdAt)} 的数据库备份？恢复后请重启 DSH，核对文件和历史记录。`, '恢复备份', 'danger')) return
        await api('database-restore', { name: backup.name })
        state.restoreReady = true
        await render()
      }, '', state.restoreReady) : null),
    ])) : el('p', '没有可选备份。', 'muted'),
    state.restoreReady ? el('p', '已恢复数据库，请重启 DSH。', 'error') : null)
  if (database.degraded) return backups
  const batches = await api('recovery', { offset: state.offset, limit: pageSize + 1, processed: state.processed })
  return add(el('div'), section('中断与待核实批次',
    toolbar(segmented([
      ['待处理', !state.processed, () => { state.processed = false; return page(0) }],
      ['已处理', Boolean(state.processed), () => { state.processed = true; return page(0) }],
    ])),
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
      if (!await confirmDialog('确认只读权限', `重新授予对 ${root.path} 的只读访问权限？`, '确认授权', 'primary')) return
      await api('root-reauthorize', { rootId: root.id })
      await refreshRoots()
      await render()
    }, 'primary'), button('撤销授权', async () => {
      if (!await confirmDialog('撤销目录授权', '撤销此目录的访问授权和索引？', '撤销授权', 'danger')) return
      await api('root-revoke', { rootId: root.id })
      await refreshRoots()
      await render()
    }, 'danger')))
  const path = input('text', root?.path, '/…/业务资料')
  path.disabled = Boolean(root)
  const maxDepthLimit = state.maxDepth ?? 6
  const depth = input('number', root?.maxDepth ?? maxDepthLimit)
  depth.min = '0'
  depth.max = String(maxDepthLimit)
  depth.step = '1'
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
  const sub = (title, ...items) => add(el('div', '', 'subsection'), el('h3', title), ...items)
  return section(root ? '目录权限' : '添加目录',
    sub('扫描范围', toolbar(field('绝对路径', path, true), field('最大扫描深度', depth), field('排除规则（逗号分隔）', exclude, true))),
    capability ? sub('目录能力',
      metrics(['可读取', capability.readable ? '是' : '否'], ['可生成预览', capability.canPreview ? '是' : '否'],
        ['可安全执行', capability.canExecute ? '是' : '否']),
      el('p', capabilityMessage(capability)),
      el('p', [`${capability.platform} / ${capability.arch}`, capability.volume?.filesystem,
        capability.volume && (capability.volume.local ? capability.volume.removable ? '可移除本地卷' : '本地卷' : '网络卷'),
        capability.volume?.caseSensitive !== null && capability.volume && (capability.volume.caseSensitive ? '区分大小写' : '不区分大小写')]
        .filter(Boolean).join(' · '), 'muted')) : null,
    sub('整理写入', write.label),
    sub('DSH 对话可见范围', share.label, el('p', '名称和相对路径等元数据可随工具结果进入对话模型。', 'muted')),
    sub('Web AI 建议', field('允许发送的 AI 数据级别', privacy), el('p', 'L3 不发送路径字段，正文仍可能含敏感信息。', 'muted')),
    el('p', 'DSH 模型访问需达到 L2 并单独开启。AI 建议逐文件确认发送。已发送的数据无法由插件撤回。', 'muted'),
    toolbar(button(root ? '保存目录设置' : '授权目录', async () => {
      if (depth.value === '' || !depth.checkValidity()) throw new Error(`请输入 0–${maxDepthLimit} 之间的整数最大深度，0 表示仅扫描根层。`)
      const values = { maxDepth: +depth.value, exclude: exclude.value.split(',').map((part) => part.trim()).filter(Boolean),
        shareMetadata: !share.control.disabled && share.control.checked, allowWrite: write.control.checked, aiPrivacy: Number(privacy.value) }
      const delta = Object.fromEntries(Object.entries(values).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(root?.[key])))
      if (root && Object.keys(delta).length) {
        const impact = await api('root-impact', { rootId: root.id })
        const affected = 'maxDepth' in delta || 'exclude' in delta ? impact.scans : impact.running
        if (!await confirmDialog('保存目录设置', `将失效 ${affected} 次扫描和 ${impact.plans} 个预览，停止 ${impact.running} 次扫描、${impact.ai} 个 AI 请求和 ${impact.duplicates ?? 0} 个查重任务。确认保存？`, '确认保存', 'primary')) return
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
      if (!root || 'maxDepth' in delta || 'exclude' in delta) selectScan(null)
      await refreshRoots()
      await render()
      notify(root ? '目录设置已保存。' : '目录已授权。')
    }, 'primary'), root ? button('撤销授权', async () => {
      if (!await confirmDialog('撤销目录授权', '撤销此目录的访问授权？操作历史会按保留期继续保存。', '撤销授权', 'danger')) return
      await api('root-revoke', { rootId: root.id })
      selectScan(null)
      state.plan = null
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
        if (!await confirmDialog('清理扫描索引', `确认清理 ${date(scan.started_at)} 的 ${scan.entries} 条索引？旧搜索和查重结果将失效。`, '清理索引', 'danger')) return
        await api('index-clean', { rootId, scanId: scan.id, generation: scan.generation, confirmed: true })
        if (scan.id === state.scan) selectScan(null)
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
  const rulePresets = [
    ['安装包归档', { name: '安装包归档', priority: 10, enabled: true, when: { extensions: ['dmg', 'pkg', 'zip'] }, action: { category: '安装包', directory: '安装包' } }],
    ['发票归档', { name: '发票归档', priority: 20, enabled: true, when: { extensions: ['pdf'], keywords: ['发票', 'invoice'] }, action: { category: '文档', directory: '财务/发票' } }],
    ['合同归档', { name: '合同归档', priority: 20, enabled: true, when: { extensions: ['pdf', 'docx'], keywords: ['合同', '协议'] }, action: { category: '文档', directory: '工作/合同' } }],
    ['截图归档', { name: '截图归档', priority: 10, enabled: true, when: { extensions: ['png'], keywords: ['截屏', 'screenshot'] }, action: { category: '图片', directory: '图片/截图' } }],
  ]
  const openRule = (rule) => {
    const name = input('text', rule?.name)
    const priority = input('number', rule?.priority ?? 0)
    const enabled = checked('启用规则', rule?.enabled !== false)
    const skip = checked('保留文件原位', rule?.action.skip)
    const makeWhen = (items) => items.map(([key, label, initial]) => [key, label, input(key.endsWith('Size') ? 'number' : 'text', initial)])
    const basicWhen = makeWhen([
      ['extensions', '扩展名（逗号分隔）', rule?.when.extensions?.join(', ')],
      ['keywords', '包含关键词', rule?.when.keywords?.join(', ')],
      ['minSize', '最小字节数', rule?.when.minSize],
      ['maxSize', '最大字节数', rule?.when.maxSize],
    ])
    const advancedWhen = makeWhen([
      ['under', '来源相对目录', rule?.when.under],
      ['nameGlob', '文件名通配式', rule?.when.nameGlob],
      ['mimeType', 'MIME 类型', rule?.when.mimeType],
      ['excludeKeywords', '排除关键词', rule?.when.excludeKeywords?.join(', ')],
    ])
    const whenFields = [...basicWhen, ...advancedWhen]
    const start = input('datetime-local', datetimeInput(rule?.when.modifiedAfter))
    const end = input('datetime-local', datetimeInput(rule?.when.modifiedBefore))
    const matchCategory = select(categories, rule?.when.category)
    const toCategory = select(categories, rule?.action.category)
    const directory = input('text', rule?.action.directory, '文档/PDF')
    const rename = input('text', rule?.action.rename, '{name}_{seq}')
    const trial = el('div', '', 'rule-trial')
    trial.setAttribute('role', 'status')
    let trialSeq = 0
    const clearTrial = () => { trialSeq++; trial.replaceChildren() }
    for (const c of [name, priority, enabled.control, skip.control, start, end, matchCategory, toCategory, directory, rename, ...whenFields.map(([, , control]) => control)]) {
      c.addEventListener('input', clearTrial)
      c.addEventListener('change', clearTrial)
    }
    const buildRule = () => {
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
      return { id: rule?.id ?? crypto.randomUUID(), name: name.value, priority: +priority.value,
        enabled: enabled.control.checked, when, action }
    }
    const advancedDetails = add(el('details', '', 'template-guide'),
      el('summary', '高级匹配条件'),
      toolbar(...advancedWhen.map(([, label, control]) => field(label, control))))
    if (advancedWhen.some(([, , control]) => control.value !== '')) advancedDetails.open = true
    const presetBar = !rule?.id ? add(el('div', '', 'preset-row'),
      el('small', '快速模板', 'muted'),
      ...rulePresets.map(([label, preset]) => button(label, () => openRule(preset), 'pill'))) : null
    ruleForm.replaceChildren(section(rule?.id ? '编辑规则' : '新增规则',
      presetBar,
      toolbar(field('规则名称', name, true), field('优先级', priority), enabled.label),
      toolbar(...basicWhen.map(([, label, control]) => field(label, control)), field('源分类', matchCategory),
        field('修改时间自', start), field('修改时间至', end)),
      advancedDetails,
      toolbar(field('目标目录', directory, true), field('命名模板', rename), field('设置分类', toCategory), skip.label),
      toolbar(
        button('保存规则', async () => {
          const updated = buildRule()
          await saveRules({ rules: [...rules.filter((item) => item.id !== updated.id), updated] })
          await render()
        }, 'primary'),
        button('试算命中', async () => {
          const seq = ++trialSeq
          const res = await api('rules-preview', { rootId: state.root, rule: buildRule() })
          if (seq !== trialSeq) return
          if (!res.hasScan) {
            trial.replaceChildren(el('p', '当前目录尚无已完成的扫描，请先扫描后再试算。', 'muted'))
            return
          }
          const lines = [
            el('strong', `预计命中 ${res.matchedCount} / ${res.totalFiles} 个文件`),
            el('p', `基于扫描 ${date(res.scanStartedAt)}${res.scanPartial ? '（部分扫描，仅含已读取文件）' : ''}`, res.scanPartial ? 'error' : 'muted'),
          ]
          if (res.conflicts.length) {
            lines.push(el('p', `同优先级生效冲突：${res.conflicts.map((c) => `${c.ruleName}（${c.count} 项）`).join('、')}`, 'error'))
          }
          if (res.samples.length) {
            lines.push(add(el('ul'), ...res.samples.map((item) => el('li', item))))
          }
          trial.replaceChildren(...lines)
        }, '', !state.root),
        button('取消', () => { ruleForm.replaceChildren() }),
      ),
      trial))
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
        if (!await confirmDialog('删除规则', `删除规则「${rule.name}」？`, '删除规则', 'danger')) return
        await saveRules({ rules: rules.filter((entry) => entry.id !== rule.id) })
        await render()
      }, 'danger'))]))), ruleForm)
}

function datetimeInput(value) {
  if (value == null) return ''
  const time = new Date(value)
  return new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      notify('已复制路径')
      return
    } catch {
      // Fall back to execCommand below.
    }
  }
  const box = el('textarea')
  box.value = text
  box.setAttribute('readonly', '')
  box.style.position = 'fixed'
  box.style.opacity = '0'
  document.body.append(box)
  try {
    box.select()
    const ok = document.execCommand('copy')
    if (!ok) throw new Error('浏览器未允许复制')
    notify('已复制路径')
  } catch {
    notify('复制失败，请手动选中路径复制')
  } finally {
    box.remove()
  }
}

let renderId = 0
let poll
let ttlTimer
function schedule() {
  clearTimeout(poll)
  poll = setTimeout(() => render().catch(showError), 1000)
}
function scheduleTask(id, tick) {
  if (id !== renderId) return
  clearTimeout(poll)
  let failures = 0
  const run = async () => {
    if (id !== renderId) return
    try {
      const keepGoing = await tick()
      failures = 0
      if (keepGoing && id === renderId) poll = setTimeout(run, 1000)
    } catch (error) {
      if (id !== renderId) return
      if (++failures < 3) {
        poll = setTimeout(run, 2000)
        return
      }
      showError(error)
    }
  }
  poll = setTimeout(run, 1000)
}

async function render(search) {
  clearTimeout(poll)
  clearInterval(ttlTimer)
  ttlTimer = undefined
  const id = ++renderId
  const titles = { capacity: '索引容量', overview: '概览', scan: '扫描与分类', duplicates: '重复文件', plan: '整理预览',
    history: '操作历史', settings: '目录与规则', recovery: '异常恢复' }
  for (const option of document.querySelectorAll('nav button')) {
    if (option.dataset.view === state.view) option.setAttribute('aria-current', 'page')
    else option.removeAttribute('aria-current')
  }
  panel.setAttribute('aria-busy', 'true')
  panel.inert = true
  try {
    const body = currentRoot()?.needsReauthorization && !['settings','recovery','history'].includes(state.view) ? await overview() :
      state.view === 'capacity' ? await capacityView() : state.view === 'recovery' ? await recoveryView() : state.view === 'settings' ? await settingsView()
      : state.view === 'history' ? await history() :
      !state.root || state.view === 'overview' ? await overview() :
      state.view === 'scan' ? await scans(false, search) : state.view === 'duplicates' ? await scans(true) : await planView()
    if (id === renderId) panel.replaceChildren(el('h2', titles[state.view]), body)
  } catch (error) {
    if (id === renderId) throw error
  } finally {
    if (id === renderId) {
      panel.inert = false
      panel.setAttribute('aria-busy', 'false')
    }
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
    selectScan(null)
    state.plan = state.batch = state.reviewed = null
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
  selectScan(null)
  draft = state.reviewed = state.plan = null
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
