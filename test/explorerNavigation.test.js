const request = require('supertest')
const puppeteer = require('puppeteer')
const path = require('path')
const fs = require('fs')
const os = require('os')
const FiveServer = require('../lib').default

// Issue #174: navigating through folders in the explorer sent the browser to
// "http://subfolder/file" instead of "http://localhost:5500/subfolder/file".
//
// These tests run a real server and check that every link on the explorer, preview and 404 pages
// resolves to the same origin, and that clicking through folders in a browser ends up on the file.

jest.setTimeout(30_000)

// <root>/            (no index.html, so "/" shows the explorer)
//   subfolder/
//     file.html
//     notes.md
//     nested/
//       page.html
//   my folder/
//     hello world.html
const createFixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'five-server-174-nav-'))
  fs.mkdirSync(path.join(root, 'subfolder', 'nested'), { recursive: true })
  fs.mkdirSync(path.join(root, 'my folder'))
  const html = title => `<!DOCTYPE html><html><head><title>${title}</title></head><body>${title}</body></html>`
  fs.writeFileSync(path.join(root, 'subfolder', 'file.html'), html('file'))
  fs.writeFileSync(path.join(root, 'subfolder', 'notes.md'), '# notes')
  fs.writeFileSync(path.join(root, 'subfolder', 'nested', 'page.html'), html('page'))
  fs.writeFileSync(path.join(root, 'my folder', 'hello world.html'), html('hello world'))
  return root
}

const getHrefs = body =>
  [...body.matchAll(/<a href="([^"]*)"/g)].map(m => m[1]).filter(href => !href.startsWith('https://github.com'))

describe('explorer navigation stays on the server (issue #174)', () => {
  const fiveServer = new FiveServer()
  let root
  let origin

  beforeAll(async () => {
    root = createFixture()
    await fiveServer.start({ root, port: 0, open: false, logLevel: 0 })
    origin = `http://localhost:${fiveServer.httpServer.address().port}`
  })

  afterAll(async () => {
    await fiveServer.shutdown()
    fs.rmSync(root, { recursive: true, force: true })
  })

  const get = url => request(fiveServer.httpServer).get(url).set('Host', new URL(origin).host)

  it('every link reachable from the root explorer stays on the same origin and resolves', async () => {
    const visited = new Set()
    const queue = ['/']
    const offOrigin = []
    const broken = []

    while (queue.length > 0) {
      const pathname = queue.shift()
      if (visited.has(pathname)) continue
      visited.add(pathname)

      const res = await get(pathname).redirects(2)
      if (res.status !== 200) {
        broken.push({ pathname, status: res.status })
        continue
      }
      if (!/text\/html/.test(res.headers['content-type'])) continue

      for (const href of getHrefs(res.text)) {
        const url = new URL(href, `${origin}${pathname}`)
        if (url.origin !== origin) {
          offOrigin.push({ page: pathname, href, resolvesTo: url.href })
          continue
        }
        // only crawl explorer pages (directories); still request file links once
        if (!visited.has(url.pathname)) queue.push(url.pathname)
      }
    }

    expect(offOrigin).toEqual([])
    expect(broken).toEqual([])
    // sanity check that the crawl reached the nested files
    expect([...visited]).toEqual(
      expect.arrayContaining([
        '/subfolder/',
        '/subfolder/nested/',
        '/subfolder/file.html',
        '/subfolder/nested/page.html',
        '/subfolder/notes.md.preview',
        '/my%20folder/hello%20world.html'
      ])
    )
  })

  it.each(['/subfolder/missing.html', '/subfolder/nested/missing/'])(
    'the breadcrumb of the 404 page for %s stays on the same origin',
    async pathname => {
      const res = await get(pathname)
      expect(res.status).toBe(404)
      for (const href of getHrefs(res.text)) {
        expect({ href, origin: new URL(href, `${origin}${pathname}`).origin }).toEqual({ href, origin })
      }
    }
  )

  it('the breadcrumb of the preview page stays on the same origin', async () => {
    const pathname = '/subfolder/notes.md.preview'
    const res = await get(pathname)
    expect(res.status).toBe(200)
    const hrefs = getHrefs(res.text)
    expect(hrefs.length).toBeGreaterThan(0)
    for (const href of hrefs) {
      expect({ href, origin: new URL(href, `${origin}${pathname}`).origin }).toEqual({ href, origin })
    }
  })

  describe('in a browser', () => {
    let browser
    let page

    beforeAll(async () => {
      browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] })
      page = await browser.newPage()
    })

    afterAll(async () => {
      await browser.close()
    })

    const click = async title => {
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
        page.click(`#files a[title="${title}"]`)
      ])
    }

    it('clicking "subfolder" then "file.html" opens /subfolder/file.html', async () => {
      await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' })
      await click('subfolder')
      expect(page.url()).toBe(`${origin}/subfolder/`)
      await click('file.html')
      expect(page.url()).toBe(`${origin}/subfolder/file.html`)
      expect(await page.title()).toBe('file')
    })

    it('clicking "subfolder", "nested" then "page.html" opens /subfolder/nested/page.html', async () => {
      await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' })
      await click('subfolder')
      await click('nested')
      expect(page.url()).toBe(`${origin}/subfolder/nested/`)
      await click('page.html')
      expect(page.url()).toBe(`${origin}/subfolder/nested/page.html`)
      expect(await page.title()).toBe('page')
    })

    it('clicking ".." in a nested folder goes back to the parent folder', async () => {
      await page.goto(`${origin}/subfolder/nested/`, { waitUntil: 'domcontentloaded' })
      await click('..')
      expect(page.url()).toBe(`${origin}/subfolder/`)
    })

    it('clicking a folder with a space in its name opens its file', async () => {
      await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' })
      await click('my folder')
      expect(page.url()).toBe(`${origin}/my%20folder/`)
      await click('hello world.html')
      expect(page.url()).toBe(`${origin}/my%20folder/hello%20world.html`)
    })
  })
})
