/**
 * 股价提醒器核心逻辑（iQOO WATCH GT 稳定版）：
 * - 仅静态 import：fetch / storage / vibrator
 * - 不使用 schedule、notification、BlueXlink，避免 GT 启动崩溃
 * - 支持自定义 JSON 行情接口，规避手表网络域名白名单
 */
import fetch from '@blueos.network.fetch'
import storage from '@blueos.storage.storage'
import vibrator from '@blueos.hardware.vibrator.vibrator'

const KEY_CONFIG = 'stock_alert_config_v1'
const KEY_QUOTES = 'stock_alert_quotes_v1'
const KEY_RECORDS = 'stock_alert_records_v1'
const MAX_RECORDS = 30
const GIST_FILE = 'stock-watch.json'
const BAR_INTERVAL_MS = 5 * 60 * 1000
const BAR_CLOSE_DELAY_MS = 2 * 1000
const AUTO_SYNC_INTERVAL_MS = 30 * 60 * 1000
const GIST_API_URL = 'https://api.github.com/gists/72f556de6b35028a028cb5f7b4450fd5'
const GIST_SOURCE_URL =
  'https://gist.githubusercontent.com/user-tq/72f556de6b35028a028cb5f7b4450fd5/raw/stock-watch.json'
const GIST_RAW_URL =
  'https://ghproxy.net/https://gist.githubusercontent.com/user-tq/72f556de6b35028a028cb5f7b4450fd5/raw/stock-watch.json'
const GIST_PROXY_URL_2 =
  'https://gh-proxy.com/https://gist.githubusercontent.com/user-tq/72f556de6b35028a028cb5f7b4450fd5/raw/stock-watch.json'
const GIST_PROXY_URL_3 =
  'https://ghfast.top/https://gist.githubusercontent.com/user-tq/72f556de6b35028a028cb5f7b4450fd5/raw/stock-watch.json'
const GITHUB_API_HEADERS = {
  'User-Agent': 'StockAlertWatch/1.5.1',
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28'
}
const SYNC_SOURCES = [
  { name: 'gist-api', url: GIST_API_URL, header: GITHUB_API_HEADERS },
  { name: 'ghproxy', url: GIST_RAW_URL, header: {} },
  { name: 'gh-proxy', url: GIST_PROXY_URL_2, header: {} },
  { name: 'ghfast', url: GIST_PROXY_URL_3, header: {} },
  { name: 'gist-raw', url: GIST_SOURCE_URL, header: {} }
]

const DEFAULT_CONFIG = {
  symbols: ['600000'],
  threshold: 2,
  syncUrl: GIST_API_URL,
  syncSource: '',
  priceUrl: '',
  notes: {},
  recordContent: true,
  handoff: false,
  mode: 'local',
  fiveMinCloseOnly: false,
  tradingSession: 'A_SHARE',
  alerts: [],
  lastSyncAt: 0
}

function getConfig() {
  try {
    const raw = storage.getSync({ key: KEY_CONFIG })
    if (!raw) return normalizeConfig(DEFAULT_CONFIG)
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    return normalizeConfig(parsed || {})
  } catch (e) {
    return normalizeConfig(DEFAULT_CONFIG)
  }
}

function normalizeConfig(config) {
  const merged = Object.assign({}, DEFAULT_CONFIG, config || {})
  merged.syncUrl = normalizeSyncUrl(merged.syncUrl)
  if (!Array.isArray(merged.symbols)) merged.symbols = DEFAULT_CONFIG.symbols.slice()
  if (!merged.notes || typeof merged.notes !== 'object') merged.notes = {}
  else merged.notes = Object.assign({}, merged.notes)
  merged.recordContent = merged.recordContent !== false
  merged.handoff = merged.handoff === true
  merged.fiveMinCloseOnly =
    merged.fiveMinCloseOnly === true || merged.mode === 'five_min_close_only'
  merged.lastSyncAt = Number(merged.lastSyncAt) || 0
  if (merged.mode !== 'five_min_close_only' && merged.mode !== 'realtime') {
    merged.mode = merged.handoff ? (merged.fiveMinCloseOnly ? 'five_min_close_only' : 'realtime') : 'local'
  }
  if (!Array.isArray(merged.alerts)) merged.alerts = []
  else {
    merged.alerts = merged.alerts
      .map((item, index) => {
        const code = toStockCode((item && (item.symbol || item.code)) || '')
        return {
          id: item && item.id ? String(item.id) : (code || 'alert') + '_' + index,
          symbol: code,
          code: item && item.code ? toStockCode(item.code) : code,
          name: item && item.name ? String(item.name) : '',
          target: Number(item && item.target) || 0,
          direction: item && item.direction === 'above' ? 'above' : 'below',
          enabled: !item || item.enabled !== false,
          note: item && item.note ? String(item.note) : ''
        }
      })
      .filter((item) => item.symbol && item.target > 0)
  }
  const validSymbols = Array.isArray(merged.symbols)
    ? merged.symbols.map(toStockCode).filter(Boolean)
    : []
  const uniqueSymbols = []
  validSymbols.forEach((code) => {
    if (uniqueSymbols.indexOf(code) < 0) uniqueSymbols.push(code)
  })
  merged.symbols = uniqueSymbols.length
    ? uniqueSymbols
    : merged.alerts.map((item) => item.symbol).filter(Boolean)
  return merged
}

function saveConfig(config) {
  try {
    storage.set({ key: KEY_CONFIG, value: JSON.stringify(normalizeConfig(config)) })
  } catch (e) {
    console.log('saveConfig fail', e && e.message)
  }
}

function persistConfig(config) {
  const normalized = normalizeConfig(config)
  return new Promise(function (resolve, reject) {
    try {
      storage.set({
        key: KEY_CONFIG,
        value: JSON.stringify(normalized),
        success: function () {
          resolve(normalized)
        },
        fail: function (data, code) {
          reject(new Error('配置写入失败 ' + code + ' ' + (data || '')))
        }
      })
    } catch (e) {
      reject(e)
    }
  })
}

function pad2(value) {
  return value < 10 ? '0' + value : String(value)
}

function formatRecordTime(date) {
  return (
    pad2(date.getMonth() + 1) +
    '-' +
    pad2(date.getDate()) +
    ' ' +
    pad2(date.getHours()) +
    ':' +
    pad2(date.getMinutes())
  )
}

function getRecords() {
  try {
    const raw = storage.getSync({ key: KEY_RECORDS })
    if (!raw) return []
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    return Array.isArray(parsed) ? parsed : []
  } catch (e) {
    return []
  }
}

function saveRecords(records) {
  try {
    storage.set({ key: KEY_RECORDS, value: JSON.stringify(records) })
  } catch (e) {
    console.log('saveRecords fail', e && e.message)
  }
}

function clearRecords() {
  saveRecords([])
}

function addRecord(quote, note) {
  const content = note ? String(note).trim() : ''
  const text =
    formatRecordTime(new Date()) +
    ' ' +
    quote.symbol +
    ' ' +
    quote.price +
    ' ' +
    quote.pct +
    '%' +
    (content ? ' · ' + content : '')
  const records = getRecords()
  records.unshift({ text: text, symbol: quote.symbol, note: content, at: Date.now() })
  const kept = records.slice(0, MAX_RECORDS)
  saveRecords(kept)
  return kept
}

function setNote(symbol, note) {
  const config = getConfig()
  if (!symbol) return config
  config.notes = config.notes || {}
  const content = note ? String(note).trim() : ''
  if (content) config.notes[symbol] = content
  else delete config.notes[symbol]
  saveConfig(config)
  return config
}

function millisUntilNextBarClose(nowMillis) {
  const floor = Math.floor(nowMillis / BAR_INTERVAL_MS) * BAR_INTERVAL_MS
  const next = floor + BAR_INTERVAL_MS + BAR_CLOSE_DELAY_MS
  let delay = next - nowMillis
  if (delay <= 0) delay = BAR_INTERVAL_MS
  return delay
}

function isTradingSession(nowMillis) {
  const t = new Date(nowMillis + 8 * 60 * 60 * 1000)
  const day = t.getUTCDay()
  if (day === 0 || day === 6) return false
  const minutes = t.getUTCHours() * 60 + t.getUTCMinutes()
  return (
    (minutes >= 9 * 60 + 30 && minutes <= 11 * 60 + 30) ||
    (minutes >= 13 * 60 && minutes <= 15 * 60)
  )
}

function buildScheduleDelay(config) {
  if (config.handoff && config.alerts && config.alerts.length) {
    if (config.fiveMinCloseOnly) return millisUntilNextBarClose(Date.now())
    return 30 * 1000
  }
  return 5 * 60 * 1000
}

function shouldAutoSync(config) {
  if (!config.syncUrl) return false
  if (!config.handoff) return true
  if (!Array.isArray(config.alerts) || !config.alerts.some((item) => item && item.symbol)) {
    return true
  }
  return Date.now() - (config.lastSyncAt || 0) >= AUTO_SYNC_INTERVAL_MS
}

function markSynced() {
  const config = getConfig()
  config.lastSyncAt = Date.now()
  saveConfig(config)
  return config
}

function targetTriggered(quote, alert) {
  if (!quote || !quote.price || quote.price <= 0) return false
  if (!alert || alert.enabled === false || !alert.target) return false
  if (alert.direction === 'above') return quote.price >= alert.target
  return quote.price <= alert.target
}

function normalizeQuote(quote, fallbackSymbol) {
  const item = quote && typeof quote === 'object' ? quote : {}
  const rawSymbol = String(item.symbol || fallbackSymbol || '')
  const symbol = toStockCode(rawSymbol) || rawSymbol
  const price = Number(item.price) || 0
  const prev = Number(item.prev) || price
  let pct = Number(item.pct)
  if (!isFinite(pct)) pct = prev > 0 ? ((price - prev) / prev) * 100 : 0
  return {
    symbol: symbol,
    name: item.name || symbol,
    price: price,
    prev: prev,
    pct: isFinite(pct) ? pct : 0,
    note: item.note ? String(item.note) : '',
    targetLine: item.targetLine ? String(item.targetLine) : '',
    nonTrading: item.nonTrading === true,
    error: item.error === true
  }
}

function getQuotes() {
  try {
    const raw = storage.getSync({ key: KEY_QUOTES })
    if (!raw) return []
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (!Array.isArray(parsed)) return []
    return parsed.map((q) => normalizeQuote(q))
  } catch (e) {
    return []
  }
}

function saveQuotes(quotes) {
  try {
    const list = Array.isArray(quotes) ? quotes.map((q) => normalizeQuote(q)) : []
    storage.set({ key: KEY_QUOTES, value: JSON.stringify(list) })
  } catch (e) {
    console.log('saveQuotes fail', e && e.message)
  }
}

function getQuotesMap() {
  const map = {}
  getQuotes().forEach((q) => {
    map[q.symbol] = q
  })
  return map
}

function normalizeSymbol(text) {
  if (!text) return ''
  const s = String(text)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
  if (/^(sh|sz|bj|hk)\d{4,6}$/.test(s)) return s
  if (/^\d{6}$/.test(s)) {
    if (s.charAt(0) === '6') return 'sh' + s
    if (s.charAt(0) === '0' || s.charAt(0) === '3') return 'sz' + s
    if (s.charAt(0) === '8' || s.charAt(0) === '4') return 'bj' + s
  }
  if (/^\d{5}$/.test(s)) return 'hk' + s
  return ''
}

function toStockCode(text) {
  if (!text) return ''
  const s = String(text)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
  const matched = s.match(/^(?:sh|sz|bj|hk)?(\d{4,6})$/)
  return matched ? matched[1] : ''
}

function toMarketSymbol(code) {
  const s = toStockCode(code)
  if (!s) return ''
  if (s.length === 5) return 'hk' + s
  if (s.charAt(0) === '6') return 'sh' + s
  if (s.charAt(0) === '0' || s.charAt(0) === '3') return 'sz' + s
  if (s.charAt(0) === '8' || s.charAt(0) === '4') return 'bj' + s
  return 'sh' + s
}

function extractSymbols(text) {
  if (!text) return []
  const parts = String(text).split(/[\s,，;；、\n\r]+/)
  const result = []
  parts.forEach((part) => {
    const code = toStockCode(part)
    if (code && result.indexOf(code) < 0) result.push(code)
  })
  return result.slice(0, 10)
}

function extractBody(res) {
  if (!res) return ''
  if (res.data !== undefined && res.data !== null) {
    if (typeof res.data === 'string') return res.data
    if (res.data.data !== undefined) return String(res.data.data)
    return JSON.stringify(res.data)
  }
  return String(res)
}

function requestHeaders(url) {
  if (/^https:\/\/api\.github\.com(?:\/|$)/i.test(String(url || ''))) {
    return GITHUB_API_HEADERS
  }
  return {}
}

function httpError(res, body) {
  const code = Number(res && res.code)
  if (!code || code < 400) return null
  const text = String(body || '').replace(/\s+/g, ' ').slice(0, 120)
  return new Error('HTTP ' + code + (text ? '：' + text : ''))
}

function requestText(url, header) {
  return new Promise((resolve, reject) => {
    const options = {
      url: url,
      method: 'GET',
      responseType: 'text',
      header: header || requestHeaders(url)
    }
    let settled = false
    function done(ok, value) {
      if (settled) return
      settled = true
      ok ? resolve(value) : reject(value)
    }
    function handleResponse(res) {
      const body = extractBody(res)
      const err = httpError(res, body)
      if (err) done(false, err)
      else done(true, body)
    }
    options.success = handleResponse
    options.fail = function (data, code) {
      done(false, new Error('fetch fail, code = ' + code + ', data = ' + data))
    }
    try {
      const ret = fetch.fetch(options)
      if (ret && typeof ret.then === 'function') {
        ret.then(handleResponse).catch((err) => done(false, err))
      }
    } catch (err) {
      done(false, err)
    }
  })
}

function parseQuotedLines(body) {
  const match = String(body || '').match(/="([^"]*)"/)
  return match ? match[1].split('~') : null
}

function parseTencent(body, symbol) {
  if (String(body || '').indexOf('v_' + symbol) < 0) return null
  const parts = parseQuotedLines(body)
  if (!parts || parts.length < 5) return null
  const price = Number(parts[3])
  if (!price || price <= 0) return null
  const prev = Number(parts[4]) || price
  let pct = parts.length > 32 && parts[32] ? Number(parts[32]) : 0
  if (!isFinite(pct)) pct = ((price - prev) / prev) * 100
  return {
    symbol: symbol,
    name: parts[1] || symbol,
    price: price,
    prev: prev,
    pct: isFinite(pct) ? pct : 0
  }
}

function parseSina(body, symbol) {
  if (String(body || '').indexOf('hq_str_' + symbol) < 0) return null
  const match = String(body).match(/="([^"]*)"/)
  if (!match) return null
  const parts = match[1].split(',')
  const price = Number(parts[3])
  if (!price || price <= 0) return null
  const prev = Number(parts[2]) || price
  const pct = ((price - prev) / prev) * 100
  return {
    symbol: symbol,
    name: parts[0] || symbol,
    price: price,
    prev: prev,
    pct: isFinite(pct) ? pct : 0
  }
}

function fetchCustomQuote(symbol, template) {
  if (!template) return Promise.resolve(null)
  const encoded = encodeURIComponent(symbol)
  const url = String(template)
    .replace(/\{\{symbol\}\}/g, encoded)
    .replace(/CODE/g, encoded)
  return requestText(url)
    .then((body) => {
      try {
        const data = JSON.parse(body)
        const price = Number(data.price)
        if (price > 0) {
          const prev = Number(data.prev) || price
          let pct = Number(data.pct)
          if (!isFinite(pct)) pct = ((price - prev) / prev) * 100
          return {
            symbol: symbol,
            name: data.name || symbol,
            price: price,
            prev: prev,
            pct: isFinite(pct) ? pct : 0
          }
        }
      } catch (e) {}
      return null
    })
    .catch(() => null)
}

function fetchQuote(symbol) {
  const config = getConfig()
  const code = toStockCode(symbol)
  if (!code) {
    return Promise.resolve(normalizeQuote({ symbol: symbol || '', error: true }, symbol || ''))
  }
  const marketSymbol = toMarketSymbol(code)
  return fetchCustomQuote(marketSymbol, config.priceUrl)
    .then((quote) => {
      if (quote) return quote
      return requestTextRetry('https://qt.gtimg.cn/q=' + marketSymbol, undefined, 1)
        .then((body) => parseTencent(body, marketSymbol))
        .catch(() => null)
    })
    .then((quote) => {
      if (quote) return quote
      return requestTextRetry(
        'https://hq.sinajs.cn/list=' + marketSymbol,
        { Referer: 'https://finance.sina.com.cn' },
        1
      )
        .then((body) => parseSina(body, marketSymbol))
        .catch(() => null)
    })
    .then((quote) => {
      const normalized = normalizeQuote(quote || { symbol: marketSymbol, error: true }, code)
      normalized.symbol = code
      return normalized
    })
}

function vibrate() {
  try {
    vibrator.vibrate({ mode: 'long' })
  } catch (e) {
    try {
      vibrator.vibrate({ mode: 'short' })
    } catch (ignore) {}
  }
}

function poll() {
  const config = getConfig()
  if (config.handoff && config.alerts && config.alerts.length) {
    return pollAlerts(config)
  }
  return pollPercent(config)
}

function pollPercent(config) {
  const previous = getQuotesMap()
  const symbols = config.symbols || []
  if (!symbols.length) return Promise.resolve([])

  return Promise.all(symbols.map(fetchQuote)).then((quotes) => {
    const threshold = Math.abs(Number(config.threshold) || 2)
    const triggered = []
    quotes.forEach((quote) => {
      const before = previous[quote.symbol]
      const pct = Math.abs(Number(quote.pct) || 0)
      const wasBelow = !before || Math.abs(Number(before.pct) || 0) < threshold
      quote.pct = Number(quote.pct) || 0
      quote.note = (config.notes || {})[quote.symbol] || ''
      quote.targetLine = ''
      if (!quote.error && pct >= threshold && wasBelow) triggered.push(quote)
    })
    saveQuotes(quotes)
    if (triggered.length) {
      vibrate()
      if (config.recordContent !== false) {
        triggered.forEach((quote) => addRecord(quote, quote.note))
      }
    }
    return quotes
  })
}

function pollAlerts(config) {
  const outsideTrading = config.fiveMinCloseOnly && !isTradingSession(Date.now())
  const alerts = (config.alerts || []).filter((item) => item.enabled && item.symbol)
  if (!alerts.length) return Promise.resolve(getQuotes())

  const symbols = []
  alerts.forEach((alert) => {
    if (symbols.indexOf(alert.symbol) < 0) symbols.push(alert.symbol)
  })

  return Promise.all(symbols.map(fetchQuote)).then((quotes) => {
    const map = {}
    quotes.forEach((quote) => {
      quote.pct = Number(quote.pct) || 0
      quote.note = (config.notes || {})[quote.symbol] || ''
      quote.nonTrading = outsideTrading
      map[quote.symbol] = quote
    })

    alerts.forEach((alert) => {
      if (map[alert.symbol]) {
        map[alert.symbol].targetLine =
          (alert.direction === 'above' ? '≥ ' : '≤ ') + alert.target
      }
    })

    const triggered = []
    if (!outsideTrading) {
      alerts.forEach((alert) => {
        const quote = map[alert.symbol]
        if (targetTriggered(quote, alert)) {
          if (triggered.indexOf(quote) < 0) triggered.push(quote)
          if (!quote.note && alert.note) quote.note = alert.note
          alert.enabled = false
        }
      })
    }

    saveQuotes(quotes)
    if (triggered.length) {
      // 本地先取消勾选，避免同一条目连续震动；手机兜底会回写最终状态。
      saveConfig(config)
      vibrate()
      if (config.recordContent !== false) {
        triggered.forEach((quote) => addRecord(quote, quote.note))
      }
    }
    return quotes
  })
}

function syncFromText(text) {
  const symbols = extractSymbols(text)
  const percentMatch = String(text || '').match(/(\d+(?:\.\d+)?)\s*%/)
  const config = getConfig()
  if (symbols.length) config.symbols = symbols
  if (percentMatch) config.threshold = Number(percentMatch[1])
  saveConfig(config)
  return config
}

function requestTextRetry(url, header, retries) {
  return requestText(url, header).catch((err) => {
    if (retries > 0) return requestTextRetry(url, header, retries - 1)
    throw err
  })
}

function normalizeSyncUrl(url) {
  const value = String(url || '').trim()
  if (
    !value ||
    value === GIST_API_URL ||
    value === GIST_SOURCE_URL ||
    value === GIST_RAW_URL ||
    value === GIST_PROXY_URL_2 ||
    value === GIST_PROXY_URL_3 ||
    /^https:\/\/api\.github\.com\/gists\/72f556de6b35028a028cb5f7b4450fd5(?:\/|$)/i.test(
      value
    ) ||
    /^https:\/\/gist\.githubusercontent\.com\/user-tq\/72f556de6b35028a028cb5f7b4450fd5\/raw(?:\/|$)/i.test(
      value
    )
  ) {
    return GIST_API_URL
  }
  return value
}

function withCacheBust(url) {
  const value = String(url || '')
  const sep = value.indexOf('?') >= 0 ? '&' : '?'
  return value + sep + 't=' + Date.now()
}

function extractGistContent(data) {
  if (!data || !data.files || typeof data.files !== 'object') return null
  const file = data.files[GIST_FILE] || data.files[Object.keys(data.files)[0]]
  if (!file || typeof file !== 'object') return null
  if (typeof file.content === 'string') return file.content
  if (file.json && typeof file.json.content === 'string') return file.json.content
  const keys = Object.keys(file)
  for (let i = 0; i < keys.length; i++) {
    const nested = file[keys[i]]
    if (nested && typeof nested.content === 'string') return nested.content
  }
  return null
}

function applySyncData(data) {
  const config = getConfig()
  if (data.symbols) {
    config.symbols = extractSymbols(
      Array.isArray(data.symbols) ? data.symbols.join(' ') : String(data.symbols)
    )
  }
  if (data.threshold) config.threshold = Number(data.threshold)
  if (data.syncUrl) config.syncUrl = normalizeSyncUrl(data.syncUrl)
  if (data.priceUrl) config.priceUrl = data.priceUrl
  if (data.handoff !== undefined) config.handoff = data.handoff === true
  if (data.mode) config.mode = String(data.mode)
  if (data.fiveMinCloseOnly !== undefined) {
    config.fiveMinCloseOnly = data.fiveMinCloseOnly === true
  }
  if (data.tradingSession) config.tradingSession = String(data.tradingSession)
  if (Array.isArray(data.alerts)) {
    config.alerts = data.alerts
      .map((item, index) => {
        const code = toStockCode((item && (item.symbol || item.code)) || '')
        return {
          id: item && item.id ? String(item.id) : (code || 'alert') + '_' + index,
          symbol: code,
          code: item && item.code ? toStockCode(item.code) : code,
          name: item && item.name ? String(item.name) : '',
          target: Number(item && item.target) || 0,
          direction: item && item.direction === 'above' ? 'above' : 'below',
          enabled: !item || item.enabled !== false,
          note: item && item.note ? String(item.note) : ''
        }
      })
      .filter((item) => item.symbol && item.target > 0)
    if (!data.symbols && config.alerts.length) {
      config.symbols = config.alerts.map((item) => item.symbol)
    }
  }
  if (data.notes && typeof data.notes === 'object') {
    const notes = {}
    Object.keys(data.notes).forEach((key) => {
      const code = toStockCode(key)
      if (code) notes[code] = String(data.notes[key])
    })
    config.notes = notes
  } else if (config.alerts.length) {
    const notes = {}
    config.alerts.forEach((item) => {
      if (item.note) notes[item.symbol] = item.note
    })
    config.notes = notes
  }
  if (data.recordContent !== undefined) config.recordContent = data.recordContent !== false
  if (config.symbols.length === 0) config.symbols = DEFAULT_CONFIG.symbols.slice()
  if (config.handoff || config.alerts.length) config.lastSyncAt = Date.now()
  return config
}

function parseSyncBody(body) {
  let data = null
  try {
    data = JSON.parse(body)
  } catch (e) {
    data = null
  }
  if (data && data.message && !data.files && !data.alerts && !data.symbols) {
    throw new Error('GitHub: ' + data.message)
  }
  if (data && data.files && typeof data.files === 'object') {
    const content = extractGistContent(data)
    if (!content) throw new Error('Gist 文件无内容')
    try {
      data = JSON.parse(content)
    } catch (e) {
      throw new Error('Gist JSON 解析失败')
    }
  }
  if (!data) {
    const text = String(body || '').replace(/\s+/g, ' ').slice(0, 160)
    if (/forbidden|user-agent|rate limit|not found/i.test(text)) {
      throw new Error('GitHub 返回异常：' + text)
    }
    return { config: syncFromText(body), hasAlerts: false }
  }
  return { config: applySyncData(data), hasAlerts: Array.isArray(data.alerts) }
}

function getSyncSources(url) {
  const sources = SYNC_SOURCES.slice()
  const custom = String(url || '').trim()
  if (custom && sources.every((item) => item.url !== custom)) {
    sources.unshift({ name: 'custom', url: custom, header: {} })
  }
  return sources
}

function syncFromUrl(url) {
  const sources = getSyncSources(url)
  let lastError = null
  function tryNext(index) {
    if (index >= sources.length) {
      return Promise.reject(lastError || new Error('所有同步源均不可用'))
    }
    const source = sources[index]
    return requestTextRetry(withCacheBust(source.url), source.header, 0)
      .then((body) => {
        const result = parseSyncBody(body)
        if (!result.hasAlerts || !result.config.alerts.length) {
          throw new Error(source.name + ': 未解析到监控规则')
        }
        result.config.syncSource = source.name
        result.config.syncUrl = GIST_API_URL
        saveConfig(result.config)
        return result.config
      })
      .catch((err) => {
        const msg = err && err.message ? err.message : 'unknown'
        lastError = new Error(source.name + ': ' + msg.slice(0, 80))
        return tryNext(index + 1)
      })
  }
  return tryNext(0)
}

function getRuleCount() {
  try {
    return getConfig().alerts.filter((item) => item && item.symbol).length
  } catch (e) {
    return 0
  }
}

function diagnoseNetwork() {
  const targets = [
    { name: 'gist-api', url: GIST_API_URL, header: GITHUB_API_HEADERS },
    { name: 'ghproxy', url: GIST_RAW_URL, header: {} },
    { name: 'gh-proxy', url: GIST_PROXY_URL_2, header: {} },
    { name: 'ghfast', url: GIST_PROXY_URL_3, header: {} },
    { name: 'qt.gtimg', url: 'https://qt.gtimg.cn/q=sh603259', header: {} }
  ]
  return targets.reduce((chain, target) => {
    return chain.then((lines) =>
      requestText(target.url, target.header)
        .then((body) => {
          const size = body && body.length ? body.length : 0
          lines.push(target.name + ':OK ' + size + 'B')
          return lines
        })
        .catch((err) => {
          const msg = err && err.message ? err.message : 'unknown'
          lines.push(target.name + ':FAIL ' + msg.slice(0, 60))
          return lines
        })
    )
  }, Promise.resolve([]))
}

function networkCheck() {
  return diagnoseNetwork().then((lines) => lines.join(' | '))
}

function startBlueXlink() {
  return false
}

function getAlerts() {
  return getConfig().alerts
}

function saveAlert(input, editingIndex) {
  const data = input || {}
  const symbol = toStockCode(data.symbol)
  if (!symbol) throw new Error('股票代码无法识别')
  const target = Number(data.target)
  if (!target || target <= 0) throw new Error('目标价需大于 0')

  const config = getConfig()
  const index = Number(editingIndex)
  const old =
    !isNaN(index) && index >= 0 && index < config.alerts.length
      ? config.alerts[index]
      : null
  const note = data.note ? String(data.note).trim() : ''
  const item = {
    id: (old && old.id) || symbol,
    symbol: symbol,
    code: symbol,
    name: old && old.name ? old.name : '',
    target: target,
    direction: data.direction === 'above' ? 'above' : 'below',
    enabled: true,
    note: note
  }

  const next = config.alerts.slice()
  if (old) {
    next[index] = item
  } else {
    let found = -1
    for (let i = 0; i < next.length; i++) {
      if (next[i].symbol === symbol) {
        found = i
        break
      }
    }
    if (found >= 0) next[found] = item
    else next.push(item)
  }

  config.alerts = next
  if (!Array.isArray(config.symbols)) config.symbols = []
  if (config.symbols.indexOf(symbol) < 0) config.symbols.push(symbol)
  if (!config.notes || typeof config.notes !== 'object') config.notes = {}
  config.notes[symbol] = note
  config.handoff = true

  return persistConfig(config).then(function () {
    return config
  })
}

function removeAlert(index) {
  const config = getConfig()
  const i = Number(index)
  if (isNaN(i) || i < 0 || i >= config.alerts.length) {
    return Promise.resolve(config)
  }
  const removed = config.alerts[i]
  config.alerts.splice(i, 1)
  if (config.notes && removed) delete config.notes[removed.symbol]
  if (Array.isArray(config.symbols)) {
    config.symbols = config.symbols.filter(function (symbol) {
      return config.alerts.some(function (alert) {
        return alert.symbol === symbol
      })
    })
  }
  return persistConfig(config).then(function () {
    return config
  })
}

function rearmAlert(index) {
  const config = getConfig()
  const i = Number(index)
  if (isNaN(i) || i < 0 || i >= config.alerts.length) {
    return Promise.resolve(config)
  }
  config.alerts[i].enabled = true
  return persistConfig(config).then(function () {
    return config
  })
}

export default {
  getConfig,
  saveConfig,
  getAlerts,
  saveAlert,
  removeAlert,
  rearmAlert,
  getQuotes,
  saveQuotes,
  getRecords,
  clearRecords,
  setNote,
  millisUntilNextBarClose,
  isTradingSession,
  buildScheduleDelay,
  shouldAutoSync,
  markSynced,
  normalizeSymbol,
  extractSymbols,
  fetchQuote,
  poll,
  syncFromText,
  syncFromUrl,
  networkCheck,
  diagnoseNetwork,
  getRuleCount,
  startBlueXlink,
  testAlert: vibrate
}
