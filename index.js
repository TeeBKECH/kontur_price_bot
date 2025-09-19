import axios from 'axios'
import { wrapper } from 'axios-cookiejar-support'
import { CookieJar } from 'tough-cookie'
import dotenv from 'dotenv'
import { chromium } from 'playwright'
import crypto from 'node:crypto'

// Подключаем возможность использовать переменные из ENV файлов
dotenv.config()

// ========== axios + cookie-jar ==========
const jar = new CookieJar()
const http = wrapper(
  axios.create({
    jar,
    withCredentials: true,
    maxRedirects: 10,
    headers: {
      'User-Agent': 'KonturPriceBot/1.0 (+nodejs)',
      Accept: 'application/json, text/plain, */*',
    },
  }),
)

// ========== helpers ==========
function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex')
}

// Функция для логирования имеющихся кук
async function dumpCookies(tag) {
  const a = await jar.getCookies(process.env.API_AUTH_URL)
  const h = await jar.getCookies(process.env.API_BASE_URL)
  console.log(
    `[${tag}] auth cookies:`,
    a.map((c) => c.key),
  )
  console.log(
    `[${tag}] hotel cookies:`,
    h.map((c) => c.key),
  )
}

async function importCookiesToJar(cookies) {
  // Переносим куки из Playwright в tough-cookie (для обоих доменов)
  for (const c of cookies) {
    // Пропускаем недопустимые имена/значения
    if (!c.name || typeof c.value === 'undefined') continue
    const domain = c.domain.startsWith('.') ? c.domain.slice(1) : c.domain
    const url = `https://${domain}`
    const parts = [`${c.name}=${c.value}`, `Domain=${c.domain}`, `Path=${c.path || '/'}`]
    if (c.secure) parts.push('Secure')
    if (c.httpOnly) parts.push('HttpOnly')
    const cookieStr = parts.join('; ')
    await jar.setCookie(cookieStr, url)
  }
}

async function getCookie(domain, name) {
  const cookies = await jar.getCookies(domain)
  const c = cookies.find((x) => x.key === name)
  return c?.value || null
}

// ========== Шаг А. Полный логин и получение HotelSession в Playwright ==========
async function loginAndGetHotelSessionViaPlaywright({ login, password, remember = true }) {
  const browser = await chromium.launch({ headless: true })
  const ctx = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 800 },
  })
  const page = await ctx.newPage()

  // 1) Открываем страницу логина — JS поставит fingerprint (_mfp/_kfpxv5) и другие служебные куки
  await page.goto(process.env.API_LOGIN_URL, { waitUntil: 'networkidle' })

  // 2) Забираем AntiForgery и fingerprint из КУК auth-домена
  const authCookies = await ctx.cookies(process.env.API_AUTH_URL)
  const byName = Object.fromEntries(authCookies.map((c) => [c.name, c.value]))

  const antiForgery = byName['AntiForgery']
  const fingerprint = byName['_mfp'] || byName['_kfpxv5']

  if (!antiForgery) {
    await browser.close()
    throw new Error('Playwright: не нашли AntiForgery на auth')
  }
  if (!fingerprint) {
    await browser.close()
    throw new Error('Playwright: не нашли _mfp/_kfpxv5 (fingerprint) на auth')
  }

  // 3) Делаем логин POST’ом из браузерного контекста
  const loginRes = await page.request.post(
    `${process.env.API_AUTH_URL}/api/authentication/password/auth-by-password?customize=hotel`,
    {
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': antiForgery,
        'X-Kontur-Fingerprint': fingerprint,
        'X-Requested-With': 'XMLHttpRequest',
        Origin: process.env.API_AUTH_URL,
        Referer: process.env.API_LOGIN_URL,
        Accept: 'application/json, text/plain, */*',
      },
      data: { login, password, remember },
    },
  )
  if (!loginRes.ok()) {
    const txt = await loginRes.text()
    await browser.close()
    throw new Error(`Playwright login failed ${loginRes.status()}: ${txt}`)
  }

  // 4) Переходим на корень hotel — именно здесь должен появиться HotelSession
  await page.goto(process.env.API_BASE_URL + '/', { waitUntil: 'networkidle' })

  // (опционально) безопасно перейти на /prices/rates, если хотите повторить браузерный поток
  const refererPath = process.env.PRICES_REFERER_PATH || '/'
  if (refererPath !== '/') {
    await page.goto(process.env.API_BASE_URL + refererPath, { waitUntil: 'networkidle' })
  }

  // 5) Проверяем, что HotelSession появился
  const hotelCookies = await ctx.cookies(process.env.API_BASE_URL)
  const hotelByName = Object.fromEntries(hotelCookies.map((c) => [c.name, c.value]))
  if (!hotelByName['HotelSession']) {
    await browser.close()
    throw new Error('Playwright: не появился HotelSession на hotel.kontur.ru')
  }

  // 6) Возвращаем все куки (auth + hotel) для переноса в axios
  const allCookies = await ctx.cookies()
  await browser.close()
  return allCookies
}

// ========== Шаг B. Заголовки для PATCH (как в твоём успешном запросе) ==========
function buildHotelPatchHeadersMinimal() {
  return {
    Origin: process.env.API_BASE_URL,
    Referer: process.env.API_BASE_URL + (process.env.PRICES_REFERER_PATH || '/'),
    'Content-Type': 'application/json',
    Accept: '*/*',
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    // опционально — можно добавить для похожести:
    'x-kontur-trace-id': randomHex(16),
    'x-kontur-parent-span-id': randomHex(8),
  }
}

// ========== Вызовы API ==========
// Это основная функция для изменения (РАБОТАЕТ НОРМАЛЬНО)
//* process.env.HOTEL_ID - тут скорее всего ID не отеля а тарифа - их нужно все получить
async function updatePricesBulk(payload) {
  const headers = buildHotelPatchHeadersMinimal()
  const url = `${process.env.API_BASE_URL}/api/v1/timetable-prices/daily/${process.env.HOTEL_ID}/prices`
  const res = await http.patch(url, payload, { headers, validateStatus: (s) => s < 500 })
  if (res.status >= 400) {
    throw new Error(`BULK PATCH HTTP ${res.status}: ${JSON.stringify(res.data ?? '')}`)
  }
  // 204 No Content → res.data будет undefined
  return res.data
}

// Это вторая функция для изменения одной ячейки (НЕ РАБОТАЕТ)
async function patchPriceSingle({ hotelId, categoryId, dateISO, occupancy, body }) {
  const headers = buildHotelPatchHeadersMinimal()
  const url =
    `${process.env.API_BASE_URL}/api/v1/timetable-prices/daily/` +
    `${hotelId}/categories/${categoryId}/dates/${encodeURIComponent(
      dateISO,
    )}/occupancies/${occupancy}/price`
  const res = await http.patch(url, body, { headers, validateStatus: (s) => s < 500 })
  if (res.status >= 400) {
    throw new Error(`PATCH ${dateISO} HTTP ${res.status}: ${JSON.stringify(res.data ?? '')}`)
  }
  return res.data
}

// ========== MAIN ==========
async function main() {
  const login = process.env.KONTUR_LOGIN
  const password = process.env.KONTUR_PASSWORD
  const remember = /^(1|true|yes|on)$/i.test(process.env.REMEMBER ?? 'true')
  if (!login || !password) throw new Error('Нужно выставить KONTUR_LOGIN и KONTUR_PASSWORD')

  // A) Полностью оформляем сессию в Playwright (логин + HotelSession)
  const cookies = await loginAndGetHotelSessionViaPlaywright({ login, password, remember })

  // B) Переносим куки из браузера в axios (tough-cookie)
  await importCookiesToJar(cookies)
  await dumpCookies('after-playwright')

  // C) BULK PATCH — payload как в твоём Network
  // в payload у нас будет объект с указанием всех изменяемых данных для конкретного тарифа
  //! ВАЖНО: Если цена для категории номера не указывается, то все равно она должна быть в массиве
  const payload = {
    updates: [
      {
        roomCategoryId: 'a9544ef9-b76b-4fcd-afca-d43f055b5859',
        adultPricesUpdate: {
          occupancies: null,
          additionalPlace: null,
        },
      },
      {
        roomCategoryId: 'ba1fdb75-50db-42b5-97ff-d57ce5f72bd1',
        adultPricesUpdate: {
          occupancies: [
            {
              occupancyIndex: 0,
              priceModificationType: 'Set',
              price: {
                roubles: 333,
                copecks: 11,
              },
              priceType: 'Currency',
            },
          ],
          additionalPlace: null,
        },
      },
      {
        roomCategoryId: '1a517942-7352-425f-ba67-b5e0c6c7e95e',
        adultPricesUpdate: {
          occupancies: null,
          additionalPlace: null,
        },
      },
      {
        roomCategoryId: '9a4a94f5-f959-4c1d-8844-f078ca43f674',
        adultPricesUpdate: {
          occupancies: null,
          additionalPlace: null,
        },
      },
      {
        roomCategoryId: '70f221bc-8d25-4622-ad20-d1a8c7d8922e',
        adultPricesUpdate: {
          occupancies: null,
          additionalPlace: null,
        },
      },
    ],
    dateFrom: '2025-09-08T00:00',
    dateTo: '2025-09-08T00:00',
    daysOfWeek: ['Monday'],
  }

  try {
    // Делаем основной запрос на изменение
    const bulkResult = await updatePricesBulk(payload)
    console.log('BULK result (204 => undefined):', bulkResult)
  } catch (e) {
    // Если у нас ошибка при выполнении основного запроса мы пытаемся использовать дополнительную функцию (Но она пока не работает) поэтому просто выводим лог с ошибкой
    console.error('BULK failed:', e.message)
    // Фоллбэк: одиночный PATCH, если у bulk другой ACL/валидация
    // const hotelId = process.env.HOTEL_ID
    // const categoryId = 'ba1fdb75-50db-42b5-97ff-d57ce5f72bd1'
    // const dateISO = '2025-09-08T00:00'
    // const occupancy = 0
    // const singleBody = { price: 6500 } // 1-в-1 как в DevTools для single PATCH
    // const single = await patchPriceSingle({
    //   hotelId,
    //   categoryId,
    //   dateISO,
    //   occupancy,
    //   body: singleBody,
    // })
    // console.log('SINGLE result:', single)
  }

  console.log('Готово!')
}

// Запускаем
main().catch((err) => {
  console.error(err)
  process.exit(1)
})
