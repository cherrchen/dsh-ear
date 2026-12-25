import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import * as local from '@deepseek-ai/dsh-session-store'
import { createFakeSessionData } from '../support/fakes.ts'
import {
  markPromotedSession,
  registerSessionRecordStore,
  SessionRecordWriter,
} from '../../src/persistence/plugin-records.ts'

it('writes through the Session owner even with a second copy of the same store release', async () => {
  const entry = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-session-store')
  const url = pathToFileURL(entry).href + '?desktop-host'
  const host: typeof local = await import(/* @vite-ignore */ url)
  expect(host.Session).not.toBe(local.Session)
  const source = host.Session.fromData(createFakeSessionData({ id: 'native' }), { mode: 'create' })
  const target = host.Session.fromData(createFakeSessionData({ id: 'external' }), { mode: 'create' })
  const marker = { sessionId: 'external', agentDefinitionId: 'devin', model: 'swe-2-high' }
  const errors: unknown[] = []
  expect(markPromotedSession(source, marker, (error) => errors.push(error))).toBe(false)
  expect(String(errors[0])).toMatch(/private|brand|class/i)
  registerSessionRecordStore(host)
  expect(markPromotedSession(source, marker)).toBe(true)
  new SessionRecordWriter(target).writeConfigOptions([
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: 'fast',
      values: [{ value: 'fast', name: 'Fast' }],
    },
  ])
  expect([...source.ownEvents()].map((event) => event.type)).toEqual(['plugin:dsh-ear/promotion'])
  expect([...target.ownEvents()].map((event) => event.type)).toEqual(['plugin:dsh-ear/session'])
  const other = local.Session.fromData(createFakeSessionData({ id: 'other' }), { mode: 'create' })
  expect(markPromotedSession(other, marker)).toBe(true)
})
