import { LiveServerParams } from './types'
import { colors } from './colors'
import fs from 'fs'
import { message } from './msg'
import os from 'os'
import path from 'path'
export * from './helpers'

// just a fallback for removing http-errors dependency
export const createHttpError = (code: number = 500, msg: string = 'unknown', _nothing?: any) => {
  if (code !== 404) message.log(`ERROR: ${code} ${msg}`)
  return { message: msg, code, status: code, statusCode: code, name: code }
}

export const fileDoesExist = (path: string): Promise<boolean> => {
  return new Promise(resolve => {
    fs.stat(path, (err, stat) => {
      if (err && err.code === 'ENOENT') {
        return resolve(false)
      } else return resolve(true)
    })
  })
}

/**
 * Checks whether `filePath` is the `rootDir` folder itself or lies below it.
 * Both paths are resolved first, so ".." segments are normalized before the comparison.
 */
export const isPathInside = (filePath: string, rootDir: string): boolean => {
  const rel = path.relative(path.resolve(rootDir), path.resolve(filePath))
  // a path that climbs out of rootDir starts with "..", but a name like "..config" does not
  const climbsOut = rel === '..' || rel.startsWith(`..${path.sep}`)
  // on Windows, a path on another drive gives an absolute relative path
  return !climbsOut && !path.isAbsolute(rel)
}

/**
 * Like isPathInside, but follows symlinks and Windows junctions on both paths.
 * A path that does not exist is checked through its closest existing parent folder,
 * so "/link/missing.txt" is still rejected when "/link" points outside of the root.
 */
export const isRealPathInside = (filePath: string, rootDir: string): boolean => {
  if (!isPathInside(filePath, rootDir)) return false

  let realRoot: string
  try {
    realRoot = fs.realpathSync(rootDir)
  } catch {
    // without a root folder there is nothing a link could expose
    return true
  }

  let current = path.resolve(filePath)
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current)
    if (parent === current) return false
    current = parent
  }

  try {
    return isPathInside(fs.realpathSync(current), realRoot)
  } catch {
    return false
  }
}

export const defaultPHPPath = (is_ci: boolean = false) => {
  // is_ci is for macos on github actions for shivammathur/setup-php@v2
  // (https://github.com/marketplace/actions/setup-php-action)

  switch (os.platform()) {
    case 'darwin':
      return is_ci ? '/opt/homebrew/bin/php' : '/usr/local/bin/php'
    case 'linux':
      return '/usr/bin/php'
    case 'win32':
      return 'c:\\tools\\php\\php.exe'
  }
  return ''
}

/**
 * Get and parse the configFile.
 * @param configFile Absolute path of configFile, or true, or false.
 * @param workspace Absolute path to the current workspace.
 * @returns LiveServerParams
 */
export const getConfigFile = (configFile: string | boolean = true, workspace?: string): LiveServerParams => {
  let options: LiveServerParams = {}

  if (configFile === false) return options

  const dirs: string[] = []
  const files = [
    '.fiveserverrc',
    '.fiveserverrc.json',
    '.fiveserverrc.js',
    '.fiveserverrc.cjs',
    '.fiveserverrc.mjs',
    'fiveserver.config.js',
    'fiveserver.config.cjs',
    'fiveserver.config.mjs',
    '.live-server.json'
  ]

  if (typeof configFile === 'string') {
    // TODO: Add support for this
    files.unshift(configFile)
  }

  if (workspace) dirs.push(workspace)

  dirs.push(path.resolve())

  const homeDir = process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME']
  if (homeDir) dirs.push(homeDir)

  dirs.push(process.cwd())

  const isJSReg = /\.c?m?js$/

  loop: for (const d of dirs) {
    for (const f of files) {
      const configPath = path.join(d, f)
      if (fs.existsSync(configPath)) {
        const isJS = isJSReg.test(path.extname(configPath))

        if (isJS) {
          try {
            delete require.cache[configPath]
            const config = require(configPath)

            if (Object.keys(config).length === 0) {
              message.warn(`Config file "${f}" is empty or has issues`)
            }

            options = { ...options, ...config }
          } catch (err: any) {
            message.error(err.message, f, false)
          }
        } else {
          const config = fs.readFileSync(configPath, 'utf8')
          try {
            options = { ...options, ...JSON.parse(config) }
          } catch (err: any) {
            message.error(err.message, f, false)
          }
        }

        if (options.ignorePattern) options.ignorePattern = new RegExp(options.ignorePattern)

        break loop
      }
    }
  }

  // some small adjustments
  if (options.root) options.root = options.root.replace(/^\/+/, '')
  if (options.open === 'true') options.open = true
  if (options.open === 'false') options.open = false
  if (options.https === 'true') options.https = true

  return options
}

export const donate = () => {
  // show only 2% of the time
  if (Math.random() > 0.02) return

  message.log('')
  message.log(`        ${colors('Thank you for using ', 'gray')}Five Server${colors('!', 'gray')}`)
  message.log(`     ${colors('Please consider supporting it on GitHub.', 'gray')}`)
  message.log('')
  message.log(`    ${colors('Donate: https://github.com/sponsors/yandeu', 'yellow')}`)
  message.log('')
}
