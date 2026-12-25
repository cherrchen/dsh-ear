import { dirname, join } from 'node:path'

/** Electron's execPath opens the app. DSH's runtime/bin/node wrapper also
 * depends on private environment variables absent from a minimal ACP child. */
export function adapterNode(lookup: (command: string) => string | undefined): string | undefined {
  if (!process.versions['electron']) return process.execPath
  const appDir = dirname(process.execPath)
  const resources =
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ??
    (process.platform === 'darwin' ? join(appDir, '..', 'Resources') : join(appDir, 'resources'))
  const node = process.platform === 'win32' ? 'node.exe' : 'node'
  const bundled = join(resources, 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', node)
  return lookup(bundled) ?? lookup(node)
}
