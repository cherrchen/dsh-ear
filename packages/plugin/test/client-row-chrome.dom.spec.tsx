/**
 * DOM keyboard tests for the shared row chrome (`src/client/row-chrome.tsx`):
 * Enter/Space on the focused file link or URL anchor must not bubble into the
 * disclosure row's keydown handler, which would preventDefault the key and
 * toggle expansion instead of activating the link.
 */
// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { createElement } from 'react'
import { RowSummaryContent } from '../src/client/row-chrome.tsx'

afterEach(cleanup)

function renderInParent(summary: Parameters<typeof RowSummaryContent>[0]['summary']) {
  const parentKeyDown = vi.fn()
  const { container } = render(
    createElement('div', { onKeyDown: parentKeyDown }, createElement(RowSummaryContent, { summary })),
  )
  return { container, parentKeyDown }
}

describe('summaryLinkKeyDown', () => {
  const fileSummary = {
    text: 'src/app.ts',
    filePath: '/work/src/app.ts',
    onOpenFile: vi.fn(),
  }

  it('Enter/Space on the file button never reach the row keydown handler', () => {
    const { container, parentKeyDown } = renderInParent(fileSummary)
    const button = container.querySelector('button')
    expect(button).not.toBeNull()
    for (const key of ['Enter', ' ']) {
      const event = fireEvent.keyDown(button!, { key })
      expect(parentKeyDown).not.toHaveBeenCalled()
      // The key stays activatable: nothing up the tree preventDefaulted it.
      expect(event).toBe(true)
    }
  })

  it('Enter/Space on the URL anchor never reach the row keydown handler', () => {
    const { container, parentKeyDown } = renderInParent({
      text: 'https://example.com',
      href: 'https://example.com',
    })
    const anchor = container.querySelector('a')
    expect(anchor).not.toBeNull()
    for (const key of ['Enter', ' ']) {
      fireEvent.keyDown(anchor!, { key })
      expect(parentKeyDown).not.toHaveBeenCalled()
    }
  })

  it('other keys still bubble to the row', () => {
    const { container, parentKeyDown } = renderInParent(fileSummary)
    const button = container.querySelector('button')
    fireEvent.keyDown(button!, { key: 'ArrowDown' })
    expect(parentKeyDown).toHaveBeenCalledTimes(1)
  })
})
