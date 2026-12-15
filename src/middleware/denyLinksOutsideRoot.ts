/**
 * @author    Yannick Deubel (https://github.com/yandeu)
 * @copyright Copyright (c) 2021 Yannick Deubel
 * @license   {@link https://github.com/yandeu/five-server/blob/main/LICENSE LICENSE}
 */

import { join, resolve } from 'path'
import type { NextFunction, Request, Response } from 'express'
import { isPathInside, isRealPathInside } from '../misc'

/**
 * Rejects requests that resolve through a symlink or junction to a path outside of the root.
 * Has to run before any middleware that reads files from the root.
 */
export const denyLinksOutsideRoot = (root: string) => {
  return (req: Request, res: Response, next: NextFunction) => {
    let pathname: string
    try {
      // decode like the static file server does, so "%2F" counts as a slash here too
      pathname = decodeURIComponent(req.path)
    } catch {
      return next()
    }

    const filePath = resolve(join(root + pathname))

    // "../" requests are rejected by the middleware that serves the file
    if (!isPathInside(filePath, root)) return next()

    if (!isRealPathInside(filePath, root)) return res.status(403).send("Can't access files outside of root.")

    next()
  }
}
