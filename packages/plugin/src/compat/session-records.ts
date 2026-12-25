import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { registerSessionRecordStore } from '@dsh-ear/adapter-dsh'

const storeName = '@deepseek-ai/dsh-session-store'

interface PluginPackages {
  readonly resolution?: {
    readonly entries: readonly { name: string; scope: string; packageDir: string }[]
  }
}

/**
 * Desktop profile reloads can resolve the same peer through a different module
 * graph. Resolve the public self export from the installation selected by DSH,
 * never a profile-local candidate. Only its own Session objects use this writer.
 */
export async function bindHostSessionRecords(ctx: Context): Promise<void> {
  const packages = ctx.get('pluginPackages') as PluginPackages | undefined
  const entry = packages?.resolution?.entries.find(
    (item) => item.name === storeName && item.scope === 'installation',
  )
  if (!entry) return
  const resolve = createRequire(join(entry.packageDir, 'package.json')).resolve
  const url = pathToFileURL(resolve(storeName)).href
  const store: typeof import('@deepseek-ai/dsh-session-store') = await import(url)
  registerSessionRecordStore(store)
}
