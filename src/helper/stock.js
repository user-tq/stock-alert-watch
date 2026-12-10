/**
 * 手环 Lite 核心逻辑：
 * - 仅本地录入规则，不连接手机、不读 Gist、不依赖 BlueXlink
 * - 仅使用 fetch / storage / vibrator
 * - 行情可达时按目标价与方向判断，交易时段内触发一次震动
 */
import fetch from '@blueos.network.fetch'
import storage from '@blueos.storage.storage'
import vibrator from '@blueos.hardware.vibrator.vibrator'

const KEY_CONFIG = 'stock_alert_band_lite_config_v1'
const KEY_QUOTES = 'stock_alert_band_lite_quotes_v1'
const KEY_RECORDS = 'stock_alert_band_lite_records_v1'
const MAX_RECORDS = 30
const POLL_DELAY_MS = 60 * 1000

const DEFAULT_CONFIG = {
  alerts: [],
  recordContent: true,
  tradingOnly: true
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

function normalizeConfig(config) {
  const merged = Object.assign({}, DEFAULT_CONFIG, config || {})
  const seen = {}
  const alerts = []
  const source = Array.isArray(merged.alerts) ? merged.alerts : []
  source.forEach((item) => {
    const raw = item && typeof item === 'object' ? item : {}
    const symbol = normalizeSymbol(raw.symbol || raw.code)
    if (!symbol || seen[symbol]) return
    const target = Number(raw.target) || 0
    if (target <= 0) return
    seen[symbol] = true
    alerts.push({
      symbol: symbol,
      target: target,
      direction: raw.direction === 'above' ? 'above' : 'below',
      enabled: raw.enabled !== false,
      triggered: raw.triggered === true,
      note: raw.note ? String(raw.note) : ''
    })
  })
  merged.alerts = alerts
  merged.recordContent = merged.recordContent !== false
  merged.tradingOnly = merged.tradingOnly !== false
  return merged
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

function saveConfig(config) {
  try {
    storage.set({ key: KEY_CONFIG, value: JSON.stringify(normalizeConfig(config)) })
  } catch (e) {
    console.log('saveConfig fail', e && e.message)
  }
}

function getAlerts() {
  return getConfig().alerts
}

function saveAlert(input, editingIndex) {
  const data = input || {}
  const symbol = normalizeSymbol(data.symbol)
  if (!symbol) throw new Error('股票代码无法识别')
  const target = Number(data.target)
  if (!target || target <= 0) throw new Error('目标价需大于 0')

  const item = {
    symbol: symbol,
    target: target,
    direction: data.direction === 'above' ? 'above' : 'below',
    enabled: true,
    triggered: false,
    note: data.note ? String(data.note).trim() : ''
  }

  const config = getConfig()
  const next = config.alerts.slice()
  const index = Number(editingIndex)
  if (!isNaN(index) && index >= 0 && index < next.length) {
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
  saveConfig(config)
  return config
}

function removeAlert(index) {
  const config = getConfig()
  const i = Number(index)
  if (isNaN(i) || i < 0 || i >= config.alerts.length) return config
  config.alerts.splice(i, 1)
  saveConfig(config)
  return config
}

function rearmAlert(index) {
  const config = getConfig()
  const i = Number(index)
  if (isNaN(i) || i < 0 || i >= config.alerts.length) return config
  config.alerts[i].enabled = true
  config.alerts[i].triggered = false
  saveConfig(config)
  return config
}

function clearAlerts() {
  const config = getConfig()
  config.alerts = []
  saveConfig(config)
  saveQuotes([])
  return config
}

function getRuleCount() {
  try {
    return getConfig().alerts.length
  } catch (e) {
    return 0
  }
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
  saveRecords(records.slice(0, MAX_RECORDS))
  return records
}

function normalizeQuote(quote, fallbackSymbol) {
  const item = quote && typeof quote === 'object' ? quote : {}
  const symbol = String(item.symbol || fallbackSymbol || '')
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
    triggered: item.triggered === true,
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

function extractBody(res) {
  if (!res) return ''
  if (res.data !== undefined && res.data !== null) {
    if (typeof res.data === 'string') return res.data
    if (res.data.data !== undefined) return String(res.data.data)
    return JSON.stringify(res.data)
  }
  return String(res)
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
      header: header || {}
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

function requestTextRetry(url, header, retries) {
  return requestText(url, header).catch((err) => {
    if (retries > 0) return requestTextRetry(url, header, retries - 1)
    throw err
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

function fetchQuote(symbol) {
  return requestTextRetry('https://qt.gtimg.cn/q=' + symbol, undefined, 1)
    .then((body) => parseTencent(body, symbol))
    .catch(() => null)
    .then((quote) => {
      if (quote) return quote
      return requestTextRetry(
        'https://hq.sinajs.cn/list=' + symbol,
        { Referer: 'https://finance.sina.com.cn' },
        1
      )
        .then((body) => parseSina(body, symbol))
        .catch(() => null)
    })
    .then((quote) => normalizeQuote(quote || { symbol: symbol, error: true }, symbol))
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

function buildScheduleDelay() {
  return POLL_DELAY_MS
}

function targetTriggered(quote, alert) {
  if (!quote || !quote.price || quote.price <= 0) return false
  if (!alert || alert.enabled === false || alert.triggered) return false
  const target = Number(alert.target) || 0
  if (target <= 0) return false
  if (alert.direction === 'above') return quote.price >= target
  return quote.price <= target
}

function poll() {
  const config = getConfig()
  const alerts = config.alerts
  if (!alerts.length) {
    saveQuotes([])
    return Promise.resolve([])
  }

  const symbols = []
  alerts.forEach((alert) => {
    if (symbols.indexOf(alert.symbol) < 0) symbols.push(alert.symbol)
  })
  const outsideTrading = config.tradingOnly && !isTradingSession(Date.now())

  return Promise.all(symbols.map(fetchQuote)).then((quotes) => {
    const map = {}
    quotes.forEach((quote) => {
      quote.pct = Number(quote.pct) || 0
      quote.nonTrading = outsideTrading
      quote.triggered = false
      quote.note = ''
      quote.targetLine = ''
      map[quote.symbol] = quote
    })

    alerts.forEach((alert) => {
      const quote = map[alert.symbol]
      if (!quote) return
      quote.note = alert.note || ''
      quote.targetLine =
        (alert.direction === 'above' ? '≥ ' : '≤ ') + alert.target
      quote.triggered = alert.triggered === true
    })

    const triggered = []
    if (!outsideTrading) {
      alerts.forEach((alert) => {
        const quote = map[alert.symbol]
        if (targetTriggered(quote, alert)) {
          if (triggered.indexOf(quote) < 0) triggered.push(quote)
          alert.enabled = false
          alert.triggered = true
          quote.triggered = true
          if (!quote.note && alert.note) quote.note = alert.note
        }
      })
    }

    saveQuotes(quotes)
    if (triggered.length) {
      saveConfig(config)
      vibrate()
      if (config.recordContent !== false) {
        triggered.forEach((quote) => addRecord(quote, quote.note))
      }
    }
    return quotes
  })
}

function diagnoseNetwork() {
  return requestText('https://qt.gtimg.cn/q=sh603259')
    .then((body) => ['qt.gtimg:OK ' + (body ? body.length : 0) + 'B'])
    .catch((err) => [
      'qt.gtimg:FAIL ' + (err && err.message ? err.message.slice(0, 60) : 'unknown')
    ])
}

function networkCheck() {
  return diagnoseNetwork().then((lines) => lines.join(' | '))
}

export default {
  getConfig,
  saveConfig,
  getAlerts,
  saveAlert,
  removeAlert,
  rearmAlert,
  clearAlerts,
  getRuleCount,
  getQuotes,
  saveQuotes,
  getRecords,
  clearRecords,
  fetchQuote,
  poll,
  isTradingSession,
  buildScheduleDelay,
  normalizeSymbol,
  networkCheck,
  diagnoseNetwork,
  testAlert: vibrate
}
