const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const FiveServer = require('../lib').default

// Issue #173: a link inside the root (an NTFS junction on Windows, a symlink elsewhere)
// that points to a folder outside the root lets a client read files outside the root.
// "../" requests are already blocked with a 403 (see pathTraversal.test.js), but
// /<link>/<file> resolves through the link and returns the outside file with a 200.

jest.setTimeout(30_000)

const PORT = 40320

const SECRET_TXT = 'OUTSIDE_ROOT_TXT_SECRET'
const SECRET_HTML = 'OUTSIDE_ROOT_HTML_SECRET'
const SECRET_FILE_LINK = 'OUTSIDE_ROOT_FILE_LINK_SECRET'

// Sends the path exactly as written.
const rawGet = requestPath => {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: requestPath, method: 'GET', agent: false }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', chunk => (body += chunk))
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

// The fixture is built at load time so the file-link test can be skipped where file symlinks
// need extra privileges (Windows without Developer Mode). Directory links use the "junction"
// type, which matches the report on Windows and is ignored (plain symlink) on other platforms.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'five-server-e2e-symlink-'))
const root = path.join(tmp, 'webroot')
const outside = path.join(tmp, 'outside')

fs.mkdirSync(path.join(root, 'inside'), { recursive: true })
fs.mkdirSync(outside)

fs.writeFileSync(path.join(root, 'index.html'), '<html><head></head><body>ROOT_INDEX</body></html>')
fs.writeFileSync(path.join(root, 'inside', 'notes.txt'), 'INSIDE_NOTES')

fs.writeFileSync(path.join(outside, 'secret.txt'), SECRET_TXT)
fs.writeFileSync(path.join(outside, 'secret.html'), `<html><head></head><body>${SECRET_HTML}</body></html>`)
fs.writeFileSync(path.join(tmp, 'secret-file.txt'), SECRET_FILE_LINK)

// link inside the root -> folder outside the root
fs.symlinkSync(outside, path.join(root, 'link'), 'junction')
// link inside the root -> folder inside the root (must keep working)
fs.symlinkSync(path.join(root, 'inside'), path.join(root, 'inside-link'), 'junction')

let fileLinkCreated = true
try {
  fs.symlinkSync(path.join(tmp, 'secret-file.txt'), path.join(root, 'file-link.txt'), 'file')
} catch (err) {
  if (err.code !== 'EPERM') throw err
  fileLinkCreated = false
}

let fiveServer

beforeAll(async () => {
  fiveServer = new FiveServer()
  await fiveServer.start({ root, port: PORT, open: false })
})

afterAll(async () => {
  await fiveServer.shutdown()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('links inside the root that point outside of it (issue #173)', () => {
  it('still serves a file through a link that points to a folder inside the root', async () => {
    const res = await rawGet('/inside-link/notes.txt')
    expect(res.status).toBe(200)
    expect(res.body).toContain('INSIDE_NOTES')
  })

  it('does not serve a text file through a directory link', async () => {
    const res = await rawGet('/link/secret.txt')
    expect(res.status).not.toBe(200)
    expect(res.body).not.toContain(SECRET_TXT)
  })

  it('does not serve an html file through a directory link', async () => {
    const res = await rawGet('/link/secret.html')
    expect(res.status).not.toBe(200)
    expect(res.body).not.toContain(SECRET_HTML)
  })

  it('does not preview a text file through a directory link', async () => {
    const res = await rawGet('/link/secret.txt.preview')
    expect(res.status).not.toBe(200)
    expect(res.body).not.toContain(SECRET_TXT)
  })

  it('does not list the contents of a linked folder outside the root', async () => {
    const res = await rawGet('/link/')
    expect(res.body).not.toContain('secret.txt')
    expect(res.body).not.toContain('secret.html')
  })

  const itFileLink = fileLinkCreated ? it : it.skip
  itFileLink('does not serve a file link that points outside the root', async () => {
    const res = await rawGet('/file-link.txt')
    expect(res.status).not.toBe(200)
    expect(res.body).not.toContain(SECRET_FILE_LINK)
  })
})
