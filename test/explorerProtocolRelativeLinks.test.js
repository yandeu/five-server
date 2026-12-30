const path = require('path')
const fs = require('fs')
const os = require('os')

// Issue #174: clicking a folder in the explorer sent the browser to "http://subfolder/file"
// instead of "http://localhost:5500/subfolder/file".
//
// An href that starts with "//" is a protocol-relative URL, so the browser treats the first
// path segment as the host name. five-server 0.6.1 (bundled by the VS Code extension 0.5.1)
// built listing links with the platform path.normalize. On Windows that turns "//subfolder/file.html"
// into "\\subfolder\file.html\" (UNC prefix), which became "//subfolder/file.html/".
//
// These tests render explorer pages with both posix and (simulated) Windows path semantics and
// check that every link stays on the same origin and points to the expected path.

const stylesheet = path.join(__dirname, '../public/serve-explorer/style.css')
const template = path.join(__dirname, '../public/serve-explorer/explorer.html')

const ORIGIN = 'http://localhost:5500'

const loadExplorer = platform => {
  let mod
  jest.isolateModules(() => {
    if (platform === 'win32') {
      jest.doMock('path', () => {
        const actual = jest.requireActual('path')
        return { ...actual, normalize: actual.win32.normalize, sep: '\\' }
      })
    }
    mod = require('../lib/middleware/explorer')
    jest.dontMock('path')
  })
  return mod
}

const renderListing = (explorer, { dirPath, files, baseURL, directory, showUp }) =>
  new Promise((resolve, reject) => {
    const res = {
      setHeader: () => {},
      end: body => resolve(body)
    }
    explorer.html(
      {},
      res,
      [...files],
      err => reject(err || new Error('explorer called next')),
      directory,
      baseURL,
      showUp,
      true,
      dirPath,
      'tiles',
      template,
      stylesheet
    )
  })

/** all hrefs of the rendered page, without the external footer link */
const getHrefs = body =>
  [...body.matchAll(/<a href="([^"]*)"/g)].map(m => m[1]).filter(href => !href.startsWith('https://github.com'))

/** hrefs of the file list only */
const getFileListHrefs = body => [...body.matchAll(/<li><a href="([^"]*)"/g)].map(m => m[1])

/** hrefs of the breadcrumb ({linked-path}) inside <h1> */
const getBreadcrumbHrefs = body => {
  const h1 = body.match(/<h1>([\s\S]*?)<\/h1>/)[1]
  return [...h1.matchAll(/<a href="([^"]*)"/g)].map(m => m[1])
}

const expectSameOriginWithoutDoubleSlash = (hrefs, pageUrl) => {
  for (const href of hrefs) {
    // a leading "//" is resolved as protocol-relative ("//subfolder/file" -> "http://subfolder/file")
    expect({ href, protocolRelative: href.startsWith('//') }).toEqual({ href, protocolRelative: false })

    const url = new URL(href, pageUrl)
    expect({ href, origin: url.origin }).toEqual({ href, origin: ORIGIN })
    expect({ href, doubleSlash: url.pathname.includes('//') }).toEqual({ href, doubleSlash: false })
  }
}

describe.each(['posix', 'win32'])(
  'explorer links stay on the same origin (issue #174, %s path semantics)',
  platform => {
    let fixtureDir
    let explorer
    let htmlPath

    beforeAll(() => {
      ;({ default: explorer, htmlPath } = loadExplorer(platform))

      // <root>/
      //   subfolder/
      //     file.html
      //     notes.md
      //     nested/
      //       page.html
      //   my folder/
      //     hello world.html
      fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'five-server-174-'))
      fs.mkdirSync(path.join(fixtureDir, 'subfolder', 'nested'), { recursive: true })
      fs.mkdirSync(path.join(fixtureDir, 'my folder'))
      fs.writeFileSync(path.join(fixtureDir, 'subfolder', 'file.html'), 'x')
      fs.writeFileSync(path.join(fixtureDir, 'subfolder', 'notes.md'), 'x')
      fs.writeFileSync(path.join(fixtureDir, 'subfolder', 'nested', 'page.html'), 'x')
      fs.writeFileSync(path.join(fixtureDir, 'my folder', 'hello world.html'), 'x')
    })

    afterAll(() => {
      fs.rmSync(fixtureDir, { recursive: true, force: true })
    })

    describe('default baseURL "/"', () => {
      const baseURL = '/'

      it('links the folders of the root listing', async () => {
        const body = await renderListing(explorer, {
          dirPath: fixtureDir,
          files: ['my folder', 'subfolder'],
          baseURL,
          directory: '/',
          showUp: false
        })
        expect(getFileListHrefs(body)).toEqual(['/my%20folder/', '/subfolder/'])
        expectSameOriginWithoutDoubleSlash(getHrefs(body), `${ORIGIN}/`)
      })

      it('links the files of a subfolder listing', async () => {
        const body = await renderListing(explorer, {
          dirPath: path.join(fixtureDir, 'subfolder'),
          files: ['file.html', 'nested', 'notes.md'],
          baseURL,
          directory: '/subfolder/',
          showUp: true
        })
        expect(getFileListHrefs(body)).toEqual([
          '/',
          '/subfolder/nested/',
          '/subfolder/file.html',
          '/subfolder/notes.md.preview'
        ])
        expect(getBreadcrumbHrefs(body)).toEqual(['/', '/subfolder'])
        expectSameOriginWithoutDoubleSlash(getHrefs(body), `${ORIGIN}/subfolder/`)
      })

      it('links the files of a nested subfolder listing', async () => {
        const body = await renderListing(explorer, {
          dirPath: path.join(fixtureDir, 'subfolder', 'nested'),
          files: ['page.html'],
          baseURL,
          directory: '/subfolder/nested/',
          showUp: true
        })
        expect(getFileListHrefs(body)).toEqual(['/subfolder/', '/subfolder/nested/page.html'])
        expect(getBreadcrumbHrefs(body)).toEqual(['/', '/subfolder', '/subfolder/nested'])
        expectSameOriginWithoutDoubleSlash(getHrefs(body), `${ORIGIN}/subfolder/nested/`)
      })

      it('links the files of a folder with a space in its name', async () => {
        const body = await renderListing(explorer, {
          dirPath: path.join(fixtureDir, 'my folder'),
          files: ['hello world.html'],
          baseURL,
          directory: '/my folder/',
          showUp: true
        })
        expect(getFileListHrefs(body)).toEqual(['/', '/my%20folder/hello%20world.html'])
        expectSameOriginWithoutDoubleSlash(getHrefs(body), `${ORIGIN}/my%20folder/`)
      })

      it('does not produce protocol-relative links when the request path starts with "//"', async () => {
        // e.g. the user typed http://localhost:5500//subfolder/
        const body = await renderListing(explorer, {
          dirPath: path.join(fixtureDir, 'subfolder'),
          files: ['file.html'],
          baseURL,
          directory: '//subfolder/',
          showUp: true
        })
        expectSameOriginWithoutDoubleSlash(getHrefs(body), `${ORIGIN}//subfolder/`)
      })
    })

    describe('custom baseURL "/proxy/5500/" (e.g. code-server)', () => {
      const baseURL = '/proxy/5500/'

      it('links the files of a subfolder listing', async () => {
        const body = await renderListing(explorer, {
          dirPath: path.join(fixtureDir, 'subfolder'),
          files: ['file.html', 'nested', 'notes.md'],
          baseURL,
          directory: '/subfolder/',
          showUp: true
        })
        expect(getFileListHrefs(body)).toEqual([
          '/proxy/5500/',
          '/proxy/5500/subfolder/nested/',
          '/proxy/5500/subfolder/file.html',
          '/proxy/5500/subfolder/notes.md.preview'
        ])
        expectSameOriginWithoutDoubleSlash(getFileListHrefs(body), `${ORIGIN}/proxy/5500/subfolder/`)
      })

      it('links the breadcrumb of a nested subfolder listing', async () => {
        const body = await renderListing(explorer, {
          dirPath: path.join(fixtureDir, 'subfolder', 'nested'),
          files: ['page.html'],
          baseURL,
          directory: '/subfolder/nested/',
          showUp: true
        })
        expect(getBreadcrumbHrefs(body)).toEqual([
          '/proxy/5500/',
          '/proxy/5500/subfolder',
          '/proxy/5500/subfolder/nested'
        ])
        expectSameOriginWithoutDoubleSlash(getHrefs(body), `${ORIGIN}/proxy/5500/subfolder/nested/`)
      })
    })

    // htmlPath() also renders the breadcrumb of the 404, 403 and preview pages
    describe('htmlPath()', () => {
      const hrefsOf = html => [...html.matchAll(/<a href="([^"]*)"/g)].map(m => m[1])

      it.each([
        ['/subfolder/', '/', ['/subfolder']],
        ['/subfolder/nested/', '/', ['/subfolder', '/subfolder/nested']],
        ['/subfolder/notes.md', '/', ['/subfolder', '/subfolder/notes.md']],
        ['/my folder/hello world.html', '/', ['/my%20folder', '/my%20folder/hello%20world.html']],
        ['//subfolder/', '/', ['/subfolder']],
        ['/subfolder/nested/', '/proxy/5500/', ['/proxy/5500/subfolder', '/proxy/5500/subfolder/nested']],
        ['/subfolder/notes.md', '/proxy/5500/', ['/proxy/5500/subfolder', '/proxy/5500/subfolder/notes.md']]
      ])('htmlPath(%j, %j) links to %j', (dir, baseURL, expected) => {
        const pageUrl = `${ORIGIN}${encodeURI(dir)}`
        const hrefs = hrefsOf(htmlPath(dir, baseURL))
        // compare what the browser navigates to (it percent-encodes spaces itself)
        expect(hrefs.map(href => new URL(href, pageUrl).pathname)).toEqual(expected)
        expectSameOriginWithoutDoubleSlash(hrefs, pageUrl)
      })
    })
  }
)
