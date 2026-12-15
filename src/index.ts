/* eslint-disable sort-imports */

/**
 * @copyright
 * Copyright (c) 2012 Tapio Vierros (https://github.com/tapio)
 * Copyright (c) 2021 Yannick Deubel (https://github.com/yandeu)
 *
 * @license {@link https://github.com/yandeu/five-server/blob/main/LICENSE LICENSE}
 *
 * @description
 * forked from live-server@1.2.1 (https://github.com/tapio/live-server)
 * previously licensed under MIT (https://github.com/tapio/live-server#license)
 */

import chokidar, { FSWatcher } from 'chokidar'
import { donate, getConfigFile, removeLeadingSlash } from './misc'
import http from 'http'
import https from 'https'
import os from 'os'
import path from 'path'

import express from 'express'

import WebSocket, { WebSocketServer } from 'ws'

// some imports
import { Colors, colors } from './colors'
import { ProxyMiddlewareOptions } from './middleware/proxy'
import { Certificate, LiveServerParams } from './types'
import { getCertificate } from './utils/getCertificate'
import { localhostResolvesTo127 } from './utils/localhost'
import { allowedHostnames, isHostAllowed, isWebSocketAllowed } from './utils/hostCheck'
import { openBrowser } from './openBrowser'

// execute php
import { ExecPHP } from './utils/execPHP'
import { INJECTED_CODE, STATUS_CODE } from './public'
import { message } from './msg'
const PHP = new ExecPHP()

// for hot body injections
import WorkerPool from './workers/workerPool'
import type { Report } from 'html-validate'

// middleware
import explorer, { htmlPath } from './middleware/explorer' // const serveIndex = require('serve-index')
import { findIndex } from './middleware/findIndex'
import { denyLinksOutsideRoot } from './middleware/denyLinksOutsideRoot'
import { injectCode } from './middleware/injectCode'
import { fallbackFile } from './middleware/fallbackFile'
import { preview } from './middleware/preview'
import { ignoreExtension } from './middleware/ignoreExtension'
import { dotfileBlock, dotfileMessage } from './utils/dotfiles'
import escapeHtml from './dependencies/escape-html'
import { favicon } from './middleware/favicon'
import { notFound } from './middleware/notFound'
import type { Socket } from 'net'

export { LiveServerParams }

// extend WebSocket interface
interface ExtendedWebSocket extends WebSocket {
  // sendWithDelay: (data: any, cb?: ((err?: Error | undefined) => void) | undefined) => void
  file: string
  ip: string
  color: Colors
}
interface ExtendedWebSocketServer extends WebSocketServer {
  broadcastWithDelay: (wss: ExtendedWebSocket[], data: any) => void
}

/** Origins on this machine or the private network (RFC 1918), any port, http or https. */
const LOCAL_ORIGIN =
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(:\d+)?$/

/** Origins on this machine only (loopback). */
const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/

export default class LiveServer {
  public httpServer!: http.Server
  public watcher!: FSWatcher
  public logLevel = 1
  public injectBody = false

  /** Absolute path of workspace or process.cwd() */
  private cwd: string = ''

  /** inject stript to any file */
  public servePreview = true

  private _parseBody: WorkerPool | undefined
  private _parseBody_IsValidHtml = true
  private _parseBody_updateBody(
    fileName: string,
    text: string,
    shouldHighlight: boolean = false,
    cursorPosition: { line: number; character: number } = { line: 0, character: 0 }
  ): void {
    this._parseBody?.postMessage(
      JSON.stringify({
        fileName,
        text,
        shouldHighlight,
        cursorPosition
      })
    )
  }

  public get parseBody() {
    if (this._parseBody) return { workers: this._parseBody, updateBody: this._parseBody_updateBody.bind(this) }

    this._parseBody = new WorkerPool('./parseBody.js', {
      worker: 2,
      rateLimit: 50,
      logLevel: this.logLevel,
      init: { phpExecPath: PHP.path, phpIniPath: PHP.ini, cwd: this.cwd }
    })

    this._parseBody.on('message', d => {
      const data = JSON.parse(d)

      if (data.ignore) return
      if (data.time) console.log('TIME', data.time)

      const { body, report, fileName } = data as {
        report: Report
        body: string
        fileName: string
      }

      if (report.valid) {
        this.updateBody(fileName, body)

        if (!this._parseBody_IsValidHtml) {
          this._parseBody_IsValidHtml = true
          this?.sendMessage(fileName, 'HIDE_MESSAGES')
        }
      } else {
        this._parseBody_IsValidHtml = false
        if (report.results.length > 0 && report.results[0].messages.length > 0) {
          const errors = report.results[0].messages.map(m => `${m.message}\n  at line: ${m.line}`)

          this.sendMessage(fileName, errors)
        }
      }
    })

    return { workers: this._parseBody, updateBody: this._parseBody_updateBody.bind(this) }
  }

  private colors: Colors[] = ['magenta', 'cyan', 'blue', 'green', 'yellow', 'red']
  private colorIndex = -1
  private newColor = () => {
    this.colorIndex++
    return this.colors[this.colorIndex % this.colors.length]
  }

  /** WebSocket Server */
  private wss!: ExtendedWebSocketServer
  /** WebSocket Clients Array */
  public wsc: ExtendedWebSocket[] = []

  // http sockets
  public sockets: Set<Socket> = new Set()
  public ipColors: Map<string, Colors> = new Map()

  private _openURL!: string
  private _protocol!: 'http' | 'https'

  public get openURL() {
    return this._openURL
  }

  public get protocol() {
    return this._protocol
  }

  public get isRunning() {
    return !!this.httpServer?.listening
  }

  /** Start five-server */
  public async start(options: LiveServerParams = {}): Promise<void> {
    if (!options._cli) {
      const opts = getConfigFile(options.configFile, options.workspace)
      options = { ...opts, ...options }
    }

    const {
      browser = 'default',
      cors = true,
      dotFiles = false,
      file,
      htpasswd = null,
      https: _https = null,
      injectBody = false,
      injectCss = true,
      logLevel = 1,
      middleware = [],
      mount = {},
      php,
      phpIni,
      port = 5500,
      proxy = {},
      remoteLogs = false,
      baseURL = '/',
      wait = 100,
      withExtension = 'unset',
      workspace
    } = options

    PHP.path = php
    PHP.ini = phpIni

    this.logLevel = message.logLevel = logLevel

    // 127.0.0.1 = this computer only. 0.0.0.0 = all network interfaces.
    const host = options.host || '127.0.0.1'

    this.injectBody = injectBody

    let _watch = options.watch
    if (_watch === true) _watch = ['.']

    if (_watch === false) _watch = false
    else if (_watch && !Array.isArray(_watch)) _watch = [_watch]

    if (typeof _watch === 'undefined') _watch = ['.']

    // tmp
    const _tmp = options.root || process.cwd()
    /** CWD (absolute path) */
    this.cwd = workspace ? workspace : process.cwd()
    /** root (absolute path) */
    const root = workspace ? path.join(workspace, options.root ? options.root : '') : path.resolve(_tmp)
    /** file, dir, glob, or array => passed to chokidar.watch() (relative path to CWD) */
    const watch = _watch

    // console.log('cwd', cwd)
    // console.log('root', root)
    // console.log('watch', watch)

    /** the path(s) to be opened in the browser */
    let openPath = options.open
    if (typeof openPath === 'string') openPath = removeLeadingSlash(openPath)
    else if (Array.isArray(openPath)) openPath.map(o => removeLeadingSlash(o))
    else if (openPath === undefined || openPath === true) openPath = ''
    else if (openPath === null || openPath === false) openPath = null
    // replace \ by /
    if (typeof openPath === 'string') openPath = openPath.replace(/\\/gm, '/')
    else if (Array.isArray(openPath)) {
      openPath.map(p => p.replace(/\\/gm, '/'))
    }

    if (options.noBrowser) openPath = null // Backwards compatibility

    // if server is already running, just open a new browser window
    if (this.isRunning) {
      const printOpenNewMessage = (openPath: string) => {
        const path = colors(openPath, 'bold')
        const url = colors(`${this.openURL}/${path}`, 'cyan')
        message.log(`Opening new window at ${url}`)
      }

      if (openPath === null) {
        message.log(`Can't open new window for path "null"`)
        return
      }

      if (Array.isArray(openPath)) {
        openPath.forEach(p => {
          printOpenNewMessage(p)
        })
      } else {
        printOpenNewMessage(openPath)
      }

      this.launchBrowser(this.openURL, openPath, browser)
      return
    }

    /**
     * deprecation notice
     */
    // Use http-auth if configured
    if (htpasswd !== null) message.error('Sorry htpasswd does not work yet.', null, false)

    // Custom https module
    if (options.httpsModule) message.error('Sorry "httpsModule" has been removed.', null, false)

    // SPA middleware
    if (options.spa) message.error('Sorry SPA middleware has been removed.', null, false)

    /**
     * STEP: 1/4
     * Set up "express" server (https://www.npmjs.com/package/express)
     */

    // express.js
    const app = express()

    // change x-powered-by
    app.use((req, res, next) => {
      res.setHeader('X-Powered-By', 'Five Server')
      next()
    })

    // enable CORS
    // cors: true = this machine (and the private network if the server is reachable from it),
    // false = off, '*' = any origin, array = custom origins
    if (cors !== false) {
      const loopbackOnly = host === '127.0.0.1' || host === 'localhost' || host === '::1'
      const trusted = loopbackOnly ? LOOPBACK_ORIGIN : LOCAL_ORIGIN
      const origin = cors === true ? trusted : cors
      app.use(require('cors')({ origin, credentials: true }))
    }

    // reject requests whose Host header is not an allowed name
    const allowedHosts = allowedHostnames(host)
    app.use((req, res, next) => {
      if (isHostAllowed(req.headers.host, allowedHosts)) return next()
      res.status(403).type('text').send('403 Invalid Host header\n')
    })

    // serve fiveserver files
    app.use((req, res, next) => {
      if (req.url === '/fiveserver.js') return res.type('.js').send(INJECTED_CODE)
      if (req.url === '/fiveserver/status') return res.json({ status: 'online' })

      next()
    })

    // fiveserver /public
    app.use('/fiveserver', express.static(path.join(__dirname, '../public')))

    /*
      // logger has been removed from the core
      // if you want a logger, add a custom middleware to fiveserver.config.js
    
      const morgan = require('morgan')

      module.exports = {
        middleware: [morgan('dev')]
      }

      module.exports = {
        middleware: [morgan('dev', { skip: (req, res) => res.statusCode < 400 })]
      }
    */

    // middleware
    middleware.map(function (mw) {
      if (typeof mw === 'string') {
        const ext = path.extname(mw).toLocaleLowerCase()
        if (ext !== '.js') {
          mw = require(path.join(__dirname, 'middleware', `${mw}.js`)).default
        } else {
          mw = require(mw)
        }
        if (typeof mw !== 'function') message.error(`middleware ${mw} does not return a function`, null, false)
      }
      app.use(mw)
    })

    // dotfiles: hidden unless dotFiles is true, .git is always hidden
    app.use((req, res, next) => {
      const blocked = dotfileBlock(req.path, dotFiles)
      if (!blocked) return next()

      // .preview and .fullscreen requests show a message page instead (see preview middleware)
      if (this.servePreview && /\.(preview|fullscreen)$/.test(req.path)) return next()

      const message = dotfileMessage(blocked)
      if (req.accepts(['html', 'text']) === 'html') {
        const html = STATUS_CODE.replace('{linked-path}', htmlPath(req.path, baseURL))
          .replace('{status}', '403')
          .replace('{message}', escapeHtml(message))
        return res.status(403).type('html').send(html)
      }

      return res.status(403).type('text').send(`403 ${message}\n`)
    })

    // mount
    for (const [ROUTE, TARGET] of Object.entries(mount)) {
      const mountPath = path.resolve(process.cwd(), TARGET)
      let R = ROUTE

      // automatically watch mount paths
      if (!options.watch && watch !== false) watch.push(mountPath)

      // make sure ROUTE has a leading slash
      if (R.indexOf('/') !== 0) R = `/${R}`

      // don't follow links that point outside of the mount path
      app.use(R, denyLinksOutsideRoot(mountPath))

      // inject code to html and php files
      app.use(R, injectCode(mountPath, baseURL, PHP, injectBody || false))

      // serve static files via express.static()
      app.use(R, express.static(mountPath, { dotfiles: dotFiles ? 'allow' : 'ignore' }))

      // log the mapping folder
      if (this.logLevel >= 1) message.log(`Mapping "${R}" to "${TARGET}"`)
    }

    // proxy
    for (const [ROUTE, TARGET] of Object.entries(proxy)) {
      const url = new URL(TARGET)

      const proxyOpts: ProxyMiddlewareOptions = {
        hash: url.hash,
        host: url.host,
        hostname: url.hostname,
        href: url.href,
        origin: url.origin,
        password: url.password,
        path: url.pathname + url.search,
        pathname: url.pathname,
        port: url.port,
        preserveHost: true,
        protocol: url.protocol,
        search: url.search,
        searchParams: url.searchParams,
        username: url.username,
        via: true
      }

      const { proxyMiddleware } = require('./middleware/proxy')
      app.use(ROUTE, proxyMiddleware(proxyOpts, baseURL, injectBody || false))
      if (this.logLevel >= 1) message.log(`Mapping "${ROUTE}" to "${TARGET}"`)
    }

    // don't follow links that point outside of the root
    app.use(denyLinksOutsideRoot(root))

    // find index file and modify req.url
    app.use(findIndex(root, withExtension, ['html', 'php']))

    const injectHandler = injectCode(root, baseURL, PHP, injectBody || false)

    // inject five-server script
    app.use(injectHandler)

    // serve static files (ignore php files) (don't serve index files)
    app.use(ignoreExtension(['php'], express.static(root, { index: false, dotfiles: dotFiles ? 'allow' : 'ignore' })))

    // inject to fallback "file"
    app.use(fallbackFile(injectHandler, file))

    // inject to any (converts and file to a .html file (if possible))
    // (makes that nice preview page)
    app.use(preview(root, baseURL, this.servePreview, dotFiles))

    // explorer middleware (previously serve-index)
    app.use(explorer(root, { icons: true, hidden: false, dotFiles, baseURL: baseURL }))

    // no one want to see a 404 favicon error
    app.use(favicon)

    // serve 403/404 page
    app.use(notFound(root, baseURL))

    // create http server
    if (_https !== null && _https !== false) {
      let httpsConfig = _https as Certificate

      if (typeof _https === 'string') {
        httpsConfig = require(path.resolve(process.cwd(), _https))
      }

      if (_https === true) {
        const fakeCert = await getCertificate(path.join(workspace ? workspace : path.resolve(), '.cache'))
        httpsConfig = { key: fakeCert, cert: fakeCert }
      }

      this.httpServer = https.createServer(httpsConfig, app as any)
      this._protocol = 'https'
    } else {
      this.httpServer = http.createServer(app as any)
      this._protocol = 'http'
    }

    // start and listen at port
    await this.listen(port, host)

    const address = this.httpServer.address() as any
    //const serveHost = address.address === '0.0.0.0' ? '127.0.0.1' : address.address

    // Loopback and wildcard binds open "localhost" only if the OS resolves it to 127.0.0.1.
    // Otherwise they open 127.0.0.1. Any other host is opened as given.
    const isLoopbackBind = host === '0.0.0.0' || host === '127.0.0.1'
    const useLocalhost = isLoopbackBind && (await localhostResolvesTo127())
    const openHost = isLoopbackBind ? (useLocalhost ? 'localhost' : '127.0.0.1') : host

    //const serveURL = `${this._protocol}://${serveHost}:${address.port}`
    this._openURL = `${this._protocol}://${openHost}:${address.port}`

    message.log('')
    message.log(`  Five Server ${colors('running at:', 'green')}`)
    // message.log(colors(`  (v${VERSION} http://npmjs.com/five-server)`, 'gray'))
    message.log('')

    //let serveURLs: any = [serveURL]
    if (this.logLevel >= 1) {
      const printURL = (label: string, h: string) => {
        const url = `${this._protocol}://${h}:${colors(address.port, 'bold')}`
        message.log(`  > ${label} ${colors(url, 'cyan')}`)
      }

      // local addresses: localhost (only if it resolves to 127.0.0.1) and 127.0.0.1
      if (isLoopbackBind) {
        if (useLocalhost) printURL('Local:  ', 'localhost')
        printURL('Local:  ', '127.0.0.1')
      } else {
        printURL('Local:  ', openHost)
      }

      // tip for local-only binds: how to reach the server from another device
      if (host === '127.0.0.1' || host === 'localhost') {
        message.log('')
        message.log(`  Tip: to open this on another device on your network (e.g. a phone),`)
        message.log(
          `       start with ${colors('--host=0.0.0.0', 'bold')} or set ${colors("host: '0.0.0.0'", 'bold')} in your config.`
        )
      }

      // wildcard bind: one URL per LAN interface, for other devices on the network
      if (host === '0.0.0.0') {
        const interfaces = os.networkInterfaces()

        Object.keys(interfaces).forEach(key =>
          (interfaces[key] || [])
            .filter(details => details.family === 'IPv4' && !details.internal)
            .forEach(details => printURL('Network:', details.address))
        )
      }

      message.log('')
    }

    // donate
    donate()

    /**
     * STEP: 2/4
     * Open Browser using "open" (https://www.npmjs.com/package/open)
     */
    this.launchBrowser(this.openURL, openPath, browser)

    /**
     * STEP: 3/4
     * Make WebSocket Connection using "ws" (https://www.npmjs.com/package/ws)
     */
    this.wss = new WebSocketServer({
      server: this.httpServer,
      verifyClient: ({ req }: { req: http.IncomingMessage }) => isWebSocketAllowed(req.headers, allowedHosts)
    }) as ExtendedWebSocketServer

    // keep track of delayed file changes
    let totalChanges = 0
    let lastChange = new Date().getTime()

    this.wss.broadcastWithDelay = (wsc: ExtendedWebSocket[], data: any) => {
      totalChanges++
      setTimeout(
        () => {
          totalChanges--
          if (totalChanges === 0) {
            // send immediately
            wsc.forEach(ws => ws.send(data, e => {}))
          } else {
            // send with rate limit
            const now = new Date().getTime()
            if (now - lastChange > wait) {
              lastChange = now
              wsc.forEach(ws => ws.send(data, e => {}))
            }
          }
        },
        wait,
        { once: true }
      )
    }

    this.wss.on('connection', (ws: ExtendedWebSocket, req: any) => {
      if (remoteLogs !== false) ws.send('initRemoteLogs')
      ws.send('connected')

      // store ip
      ws.ip = req?.connection?.remoteAddress

      // store color
      const clr = this.ipColors.get(ws.ip) || this.newColor()
      this.ipColors.set(ws.ip, clr)
      ws.color = clr

      // ws.on('error', err => {
      //   message.log('WS ERROR:', err)
      // })

      ws.on('message', (_data, isBinary) => {
        try {
          // see: https://github.com/websockets/ws/releases/tag/8.0.0
          const data = isBinary ? _data : _data.toString()

          if (typeof data === 'string') {
            const json = JSON.parse(data)

            if (json && json.file) {
              ws.file = json.file
            }

            const useRemoteLogs = remoteLogs === true || typeof remoteLogs === 'string'
            if (useRemoteLogs && json && json.console) {
              const ip = `[${ws.ip}]`
              const msg = json.console.message
              const T = json.console.type
              const clr = T === 'warn' ? 'yellow' : T === 'error' ? 'red' : ''

              const log = `${colors(ip, ws.color)} ${clr ? colors(msg, clr) : msg}`
              message.pretty(log, { id: 'ws' })
            }
          }
        } catch (err) {
          //
        }
      })

      ws.on('close', () => {
        this.wsc = this.wsc.filter(function (x) {
          return x !== ws
        })
      })

      this.wsc.push(ws)
    })

    /**
     * STEP: 4/4
     * Listen for File changes using "chokidar" (https://www.npmjs.com/package/chokidar)
     */
    let ignored: any = [
      function (testPath) {
        // Always ignore dotfiles (important e.g. because editor hidden temp files)
        return testPath !== '.' && /(^[.#]|(?:__|~)$)/.test(path.basename(testPath))
      },
      /(^|[/\\])\../, // ignore dotfile
      '**/node_modules/**',
      '**/bower_components/**',
      '**/jspm_packages/**'
    ]
    if (options.ignore) {
      ignored = ignored.concat(options.ignore)
    }
    if (options.ignorePattern) {
      ignored.push(options.ignorePattern)
    }

    // Setup file watcher
    if (watch === false) return
    this.watcher = chokidar.watch(watch as any, {
      cwd: this.cwd,
      ignoreInitial: true,
      ignored: ignored
    })

    const handleChange = changePath => {
      const cssChange = path.extname(changePath) === '.css' && injectCss
      if (this.logLevel >= 1) {
        const five = colors(colors('[Five Server]', 'bold'), 'cyan')
        const msg = cssChange ? colors('CSS change detected', 'magenta') : colors('change detected', 'cyan')
        const file = colors(changePath.replace(path.resolve(root), ''), 'gray')

        message.pretty(`${five} ${msg} ${file}`, { id: cssChange ? 'cssChange' : 'change' })
      }

      const htmlChange = path.extname(changePath) === '.html'
      const phpChange = path.extname(changePath) === '.php'
      if ((htmlChange || phpChange) && injectBody) return

      this.wss.broadcastWithDelay(this.wsc, cssChange ? 'refreshcss' : 'reload')
    }

    this.watcher
      .on('change', handleChange)
      .on('add', handleChange)
      .on('unlink', handleChange)
      .on('addDir', handleChange)
      .on('unlinkDir', handleChange)
      .on('ready', () => {
        if (this.logLevel > 1) message.log(colors('Ready for changes', 'cyan'))
      })
      .on('error', err => {
        message.log(colors('ERROR:', 'red'), err)
      })
  }

  private async listen(port: any, host: any): Promise<void> {
    return new Promise((resolve, reject) => {
      // Handle server startup errors
      this.httpServer.once('error', e => {
        // @ts-ignore
        if (e.message === 'EADDRINUSE' || (e.code && e.code === 'EADDRINUSE')) {
          // const serveURL = `${this._protocol}://${host}:${port}`
          message.log(colors(`Port ${port} is already in use. Trying another port.`, 'yellow'))
          setTimeout(() => {
            this.listen(0, host) // 0 means random port
          }, 1000)
        } else {
          // the server never started listening, so there is nothing to shut down
          message.error(colors(e.toString(), 'red'), null, false)
          reject(e)
        }
      })

      this.httpServer.on('connection', socket => {
        this.sockets.add(socket)
      })

      // Handle successful httpServer
      this.httpServer.once('listening', (/*e*/) => {
        resolve()
      })

      this.httpServer.listen(port, host)
    })
  }

  /**
   * Navigate the browser to another page.
   * @param url Navigates to the given URL.
   */
  public navigate(url: string) {
    this.wss.broadcastWithDelay(this.wsc, JSON.stringify({ navigate: url }))
  }

  /** Launch a new browser window. */
  public async launchBrowser(
    openURL: string,
    path: string | boolean | string[] | null | undefined,
    browser?: string | string[]
  ) {
    await openBrowser(openURL, path, browser)
  }

  /** Reloads all browser windows */
  public reloadBrowserWindow() {
    this.wss.broadcastWithDelay(this.wsc, 'reload')
  }

  /** Send message to the client. (Will show a popup in the Browser) */
  public sendMessage(file: string, msg: string | string[], type = 'info') {
    this.wsc.forEach(ws => {
      // send message or message[s]
      const content = typeof msg === 'string' ? { message: msg } : { messages: msg }
      if (ws && ws.file === decodeURI(file)) ws.send(JSON.stringify(content))
    })
  }

  /** Manually refresh css */
  public refreshCSS(showPopup = true) {
    this.wss.broadcastWithDelay(this.wsc, showPopup ? 'refreshcss' : 'refreshcss-silent')
  }

  /** Inject a a new <body> into the DOM. (Better prepend parseBody first) */
  public updateBody(file: string, body: any) {
    this.wsc.forEach(ws => {
      if (ws && ws.file === decodeURI(file)) ws.send(JSON.stringify({ body, hot: true }))
    })
  }

  /** @deprecated */
  public highlightSelector(file: string, selector: string) {
    // TODO(yandeu): add this
  }

  /** @deprecated */
  public highlight(file: string, position: { line: number; character: number }) {
    // this.wsc.forEach(ws => {
    //   if (ws && ws.file === decodeURI(file)) ws.sendWithDelay(JSON.stringify({ position }))
    // })
  }

  /** Close five-server (same as shutdown()) */
  public get close() {
    return this.shutdown
  }

  /** Shutdown five-server */
  public async shutdown(): Promise<void> {
    await this._parseBody?.terminate()

    if (this.watcher) {
      await this.watcher.close()
    }

    // wss is created after the server is listening, so it can be undefined if start() failed
    this.wss?.close()
    for (const ws of this.wsc) {
      ws.terminate()
    }

    for (const socket of this.sockets) {
      socket.destroy()
      this.sockets.delete(socket)
    }

    return new Promise((resolve, reject) => {
      if (this.httpServer && this.httpServer.listening) {
        this.httpServer.close(err => {
          if (err) return reject(err.message)
          else {
            resolve()
            // @ts-ignore
            this.httpServer = null
          }
        })
      } else {
        return resolve()
      }
    })
  }
}
