// Web e2e scenario: the Models UI writes a hand-declared model's
// `reasoningEfforts`, the real pi-ai adapter materializes that profile, and the
// composer's effort pane offers exactly those levels. Picking Max records the
// opaque `max` id with the Agent default. Zero model calls: declaring,
// describing, and switching are settings/llm traffic only, so there is no
// fixture and a stray stream would fail loud.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden,
  launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import { ZH_BROWSER_LOCALE, connectFreshWorkspaceZh, saveFailureShot } from './support.ts'

/** Starts the shipped default on this scenario's declared reasoning model. */
const OVERLAY = fileURLToPath(new URL('./declared-reasoning.overlay.yml', import.meta.url))
const SNAPSHOT_DIR = fileURLToPath(new URL('./snapshots/declared-reasoning', import.meta.url))
const UI_EXPECTED = fileURLToPath(new URL('./snapshots/declared-reasoning/ui.expected.md', import.meta.url))
const MODE = webSnapshotMode()

describe.skipIf(MODE === 'record')('web e2e: declared reasoning efforts reach the composer', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({ extraOverlayPath: OVERLAY })
    browser = await chromium.launch()
    page = await browser.newPage({ viewport: { width: 1680, height: 1000 }, locale: ZH_BROWSER_LOCALE })
    tripwire = watchConsole(page)
    await page.goto(scaffold.baseUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('writes, materializes, displays, and selects a custom reasoning offer', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-declared-reasoning'))
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '设置' })
    await settings.waitFor({ timeout: 10_000 })
    await settings.getByRole('button', { name: '模型' }).click()
    const declare = settings.getByRole('button', { name: '添加自定义提供方' })
    await expect.poll(async () => declare.isEnabled(), { timeout: 10_000 }).toBe(true)
    await declare.click()
    await settings.getByLabel('Provider ID').fill('acme-gateway')
    await settings.getByLabel('显示名称', { exact: true }).fill('Acme Gateway')
    await settings.getByLabel('API 地址').fill('https://gateway.acme.example/v1')
    await settings.getByRole('button', { name: '添加模型' }).click()
    await settings.getByLabel('模型 ID 1').fill('acme-think')
    await settings.getByLabel('显示名称 1').fill('Acme Think')
    await settings.getByRole('button', { name: '高级设置 1' }).click()
    await settings.getByLabel('自定义等级').click()
    await settings.getByLabel('关闭', { exact: true }).click()
    await settings.getByLabel('高', { exact: true }).click()
    await settings.getByLabel('最大', { exact: true }).click()
    await settings.getByText('API 值映射', { exact: true }).click()
    await settings.getByLabel('关闭 API 值').fill('none')
    await settings.getByLabel('最大 API 值').fill('ultra')
    await settings.getByRole('button', { name: '创建提供方', exact: true }).click()
    await settings.getByText('Acme Gateway', { exact: true }).first().waitFor({ timeout: 10_000 })

    // UI write -> settings document -> live adapter materialization. The
    // selector ids stay provider-neutral even where the wire values differ.
    const document = await readFile(join(scaffold.harnessHome, 'settings.yaml'), 'utf8')
    expect(document).toContain('reasoningEfforts:')
    expect(document).toContain('off: none')
    expect(document).toContain('high: high')
    expect(document).toContain('max: ultra')
    await expect.poll(async () => {
      const info = await scaffold.ctx.llm.resolveModelInfo('acme-gateway', 'acme-think')
      return info.reasoning?.efforts.map(effort => ({ id: effort.id, name: effort.name }))
    }, { timeout: 10_000 }).toEqual([
      { id: 'off', name: 'Off' },
      { id: 'high', name: 'High' },
      { id: 'max', name: 'Max' },
    ])

    await settings.getByRole('button', { name: '关闭' }).click()
    await connectFreshWorkspaceZh(page, scaffold.workspaceCwd)
    const trigger = page.getByRole('button', { name: /^选择模型/ })
    await trigger.waitFor({ timeout: 15_000 })
    await trigger.click()
    await page.getByRole('menuitem', { name: /推理等级/ }).click()

    // Declared levels, nothing else: the provider-default entry (the route
    // configures no `reasoning`), then Off/High/Max — minimal, low, medium,
    // and xhigh were not declared and must not be offered.
    const levels = page.getByRole('menuitemradio')
    await expect.poll(async () => levels.allTextContents(), { timeout: 10_000 })
      .toEqual(['Default', 'Off', 'High', 'Max'])
    const snapshot = await captureStableAria(page, '[role="menu"]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(UI_EXPECTED, snapshot, MODE)

    // Picking a level is the same gesture that saves the default selection, so
    // the effort lands in the Agent default Settings section beside provider/model.
    await page.getByRole('menuitemradio', { name: 'Max' }).click()
    await expect.poll(
      async () => readFile(join(scaffold.harnessHome, 'settings.yaml'), 'utf8'),
      { timeout: 10_000 },
    ).toContain('reasoningEffort: max')
    await expect.poll(() => trigger.getAttribute('aria-label'), { timeout: 10_000 })
      .toBe('选择模型，当前 Acme Think，推理等级 Max')
    expect(tripwire.pageErrors).toEqual([])
  }, 90_000)

  it('keeps its snapshot inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['ui.expected.md'])
  })
})
