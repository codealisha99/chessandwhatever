import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { scrollChildIntoContainer, scrollContainerToBottom } from '../src/lib/scroll.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function makeContainer({
  top = 600,
  clientTop = 0,
  clientHeight = 200,
  scrollHeight = 600,
  scrollTop = 0,
}: {
  top?: number
  clientTop?: number
  clientHeight?: number
  scrollHeight?: number
  scrollTop?: number
} = {}) {
  return {
    scrollTop,
    clientTop,
    clientHeight,
    scrollHeight,
    getBoundingClientRect: () => ({ top, bottom: top + clientHeight }),
  }
}

function makeTarget(top: number, height = 36) {
  let scrollIntoViewCalled = false
  return {
    getBoundingClientRect: () => ({ top, bottom: top + height }),
    scrollIntoView: () => {
      scrollIntoViewCalled = true
    },
    get scrollIntoViewCalled() {
      return scrollIntoViewCalled
    },
  }
}

test('scrollChildIntoContainer does nothing when container does not overflow', () => {
  const container = makeContainer({ top: 900, clientHeight: 200, scrollHeight: 180, scrollTop: 0 })
  const target = makeTarget(1120)
  scrollChildIntoContainer(container, target)
  assert.equal(container.scrollTop, 0)
  assert.equal(target.scrollIntoViewCalled, false)
})

test('scrollChildIntoContainer scrolls container down when target is below scrollport (even if container is offscreen)', () => {
  // Simulates mobile where MoveList starts below the viewport (top=1100 on an 844px screen)
  const container = makeContainer({ top: 1100, clientHeight: 200, scrollHeight: 800, scrollTop: 40 })
  const target = makeTarget(1320, 36) // bottom = 1356, viewBottom = 1300 -> +56px
  scrollChildIntoContainer(container, target)
  assert.equal(container.scrollTop, 96)
  assert.equal(target.scrollIntoViewCalled, false)
})

test('scrollChildIntoContainer scrolls container up when target is above scrollport', () => {
  const container = makeContainer({ top: 600, clientHeight: 200, scrollHeight: 800, scrollTop: 150 })
  const target = makeTarget(560, 36) // top = 560 < viewTop = 600 -> -40px
  scrollChildIntoContainer(container, target)
  assert.equal(container.scrollTop, 110)
})

test('scrollChildIntoContainer leaves scrollTop unchanged when target is already visible', () => {
  const container = makeContainer({ top: 600, clientHeight: 200, scrollHeight: 800, scrollTop: 120 })
  const target = makeTarget(680, 36) // fully inside [600, 800]
  scrollChildIntoContainer(container, target)
  assert.equal(container.scrollTop, 120)
})

test('scrollChildIntoContainer clamps scrollTop to valid bounds [0, maxScroll]', () => {
  const containerUp = makeContainer({ top: 600, clientHeight: 200, scrollHeight: 800, scrollTop: 10 })
  scrollChildIntoContainer(containerUp, makeTarget(500, 36))
  assert.equal(containerUp.scrollTop, 0)

  const containerDown = makeContainer({ top: 600, clientHeight: 200, scrollHeight: 400, scrollTop: 190 })
  scrollChildIntoContainer(containerDown, makeTarget(900, 36))
  assert.equal(containerDown.scrollTop, 200)
})

test('scrollChildIntoContainer handles null inputs safely', () => {
  const container = makeContainer()
  assert.doesNotThrow(() => scrollChildIntoContainer(null, makeTarget(700)))
  assert.doesNotThrow(() => scrollChildIntoContainer(container, null))
  assert.equal(container.scrollTop, 0)
})

test('scrollContainerToBottom scrolls only overflowing container to bottom', () => {
  const small = makeContainer({ clientHeight: 200, scrollHeight: 150, scrollTop: 0 })
  scrollContainerToBottom(small)
  assert.equal(small.scrollTop, 0)

  const tall = makeContainer({ clientHeight: 200, scrollHeight: 540, scrollTop: 10 })
  scrollContainerToBottom(tall)
  assert.equal(tall.scrollTop, 340)
})

test('regression guard: frontend source contains no scrollIntoView calls', () => {
  const srcRoot = path.resolve(__dirname, '../src')
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) files.push(full)
    }
  }
  walk(srcRoot)

  const offenders: string[] = []
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8')
    if (content.includes('scrollIntoView')) {
      offenders.push(path.relative(srcRoot, file))
    }
  }
  assert.deepEqual(offenders, [], `Unexpected scrollIntoView calls in: ${offenders.join(', ')}`)
})
