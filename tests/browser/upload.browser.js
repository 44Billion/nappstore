import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import esbuild from 'esbuild'
import NMMR from 'nmmr'
import { isValidEvent } from 'libp2r2p/event'
import { decode as base93Decode } from 'libp2r2p/base93'
import { generateSecretKey, getPublicKey } from 'libp2r2p/key'
import { bytesToBase16 } from 'libp2r2p/base16'
import { ensureRuntime } from '../../../../44billion/bin/dev-runtime.js'
import { launchChrome } from '../../../../44billion/tests/browser/runtime/chrome.js'
import { prepareTestApp } from '../../../../44billion/tests/browser/runtime/prepare-app.js'

const root = path.resolve(import.meta.dirname, '../..')
const vault = 'http://localhost:4000'
const launcher = 'http://localhost:10000'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64')

// Read the production build without changing its scripts, routes or components.
async function appFiles (directory, prefix = '') {
  const files = []
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const name = prefix + entry.name
    if (entry.isDirectory()) files.push(...await appFiles(path.join(directory, entry.name), name + '/'))
    else files.push({ name, bytes: await readFile(path.join(directory, entry.name)) })
  }
  return files
}

// Native directory selection uses these disposable files through Chrome's CDP.
async function uploadFolder (directory, name, title) {
  const folder = path.join(directory, name)
  await mkdir(folder)
  await writeFile(path.join(folder, 'index.html'), `<!doctype html><title>${title}</title><meta name="description" content="Browser upload regression"><link rel="icon" href="favicon.png"><p>Uploaded through the interface</p><!--${'x'.repeat(52000)}-->`)
  await writeFile(path.join(folder, 'favicon.png'), png)
  return folder
}

// Validate signatures, Merkle proofs and the exact bytes referenced by the manifest.
async function verifyPublication (events, identifier, folder) {
  const manifest = events.find(event => event.kind === 35128 && event.tags.some(tag => tag[0] === 'd' && tag[1] === identifier))
  assert.ok(manifest, 'a main-channel manifest was accepted by the controlled relay')
  assert.ok(isValidEvent(manifest))
  assert.ok(manifest.tags.some(tag => tag[0] === 'service' && tag[1] === 'irfs'))
  for (const filename of ['index.html', 'favicon.png']) {
    const reference = manifest.tags.find(tag => tag[0] === 'r' && tag.includes(`path ${filename}`))
    assert.ok(reference, `manifest references ${filename}`)
    const chunks = events.filter(event => event.kind === 34601).flatMap(event => {
      const tag = event.tags.find(tag => tag[0] === 'mmr')
      const chunk = { index: Number(tag[1]), total: Number(tag[2]), proof: base93Decode(tag[3]), contentBytes: base93Decode(event.content) }
      if (NMMR.calculateRoot(chunk) !== reference[1]) return []
      assert.ok(isValidEvent(event))
      NMMR.verifyProof({ ...chunk, root: reference[1] })
      return [chunk]
    }).sort((a, b) => a.index - b.index)
    assert.equal(chunks.length, chunks[0]?.total)
    if (filename === 'index.html') assert.ok(chunks.length > 1, 'the HTML exercises multiple chunks and nonempty proofs')
    assert.deepEqual(Buffer.concat(chunks.map(chunk => Buffer.from(chunk.contentBytes))), await readFile(path.join(folder, filename)))
  }
}

test('app upload UI publishes files, tolerates partial replication and retries a failed manifest', { timeout: 300000 }, async () => {
  await mkdir(path.join(root, 'tmp'), { recursive: true })
  const directory = await mkdtemp(path.join(root, 'tmp/upload-browser-'))
  let runtime; let browser; let permissions
  try {
    await promisify(execFile)(process.execPath, ['bin/build.js'], { cwd: root, env: { ...process.env, NODE_ENV: 'production' } })
    const files = await appFiles(path.join(root, 'dist/nappstore'))
    const fixture = await esbuild.build({ absWorkingDir: root, entryPoints: ['tests/browser/upload-fixture.js'], bundle: true, write: false, platform: 'browser', format: 'iife', minify: true })
    files.push({ name: 'upload-fixture.js', bytes: fixture.outputFiles[0].contents })
    const html = files.find(file => file.name === 'index.html')
    html.bytes = Buffer.from(Buffer.from(html.bytes).toString().replace('<head>', '<head><script src="/upload-fixture.js"></script>'))
    const app = await prepareTestApp(files, { identifier: 'nappstore-upload-test', name: 'Nappstore upload test' })
    runtime = await ensureRuntime({ log: () => {} })
    browser = await launchChrome()
    await browser.navigate(launcher)
    await browser.until(() => browser.evaluate('Boolean(localStorage.getItem("session_workspaceKeys"))'), 'launcher initialization')
    await browser.until(() => browser.evaluate('Boolean(document.querySelector("#toolbar-active-avatar-button"))'), 'launcher toolbar')
    await browser.evaluate('document.querySelector("#toolbar-active-avatar-button").click()')
    await browser.until(() => browser.evaluate('Boolean(document.querySelector("account-add input") && document.querySelector("#vault").style.visibility === "visible")', vault), 'vault UI')
    const vaultContext = [...browser.contexts.values()].find(context => context.origin === vault && context.auxData?.isDefault)
    await browser.send('WebAuthn.enable', { enableUI: false }, vaultContext.sessionId)
    await browser.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, hasPrf: true, isUserVerified: true, automaticPresenceSimulation: true } }, vaultContext.sessionId)
    const secret = generateSecretKey(); const pubkey = getPublicKey(secret)
    await browser.evaluate('document.querySelector("create-overlay .create-dismiss")?.click(); document.querySelector("#add-account-btn").click()', vault)
    await browser.evaluate(`document.querySelector('account-add input').value = ${JSON.stringify(bytesToBase16(secret))}; document.querySelector('account-add form').requestSubmit()`, vault)
    await browser.until(async () => {
      await browser.evaluate('document.querySelector("passkey-fallback-dialog [data-choice=local]")?.click()', vault)
      return browser.evaluate(`Boolean(document.querySelector('account-avatar[pubkey="${pubkey}"]'))`, vault)
    }, 'test account imported', 45000)
    console.log('Upload UI: real vault account ready; installing app')
    await browser.evaluate(app.installExpression)
    await browser.navigate(`${launcher}/${app.app}`)
    const appUrl = await browser.until(() => browser.evaluate('[...document.querySelectorAll("app-window iframe")].map(frame => frame.src).find(src => src.startsWith("http:") && /^[0-9]+[.]localhost$/.test(new URL(src).hostname))'), 'app iframe')
    const origin = new URL(appUrl).origin
    const evaluate = expression => browser.evaluate(expression, origin)
    permissions = setInterval(() => browser.evaluate('document.querySelector(".permission-button.allow-button:not(:disabled)")?.click()').catch(() => {}), 100)
    await browser.evaluate('document.querySelector("#toolbar-active-avatar-button").click()')
    await browser.until(() => browser.evaluate('Boolean(document.querySelector("lock-overlay .lock-unlock"))', vault), 'vault unlock')
    await browser.evaluate('document.querySelector("lock-overlay .lock-unlock").click()', vault)
    await browser.until(() => evaluate('Boolean(document.querySelector("a-app #app"))'), 'production app rendered')
    await browser.until(() => evaluate("Boolean(document.querySelector('a[href=\"/upload\"]'))"), 'upload navigation ready')
    await evaluate("document.querySelector('a[href=\"/upload\"]').click()")
    await browser.until(() => evaluate('Boolean(document.querySelector("napps-upload input[type=file]"))'), 'upload form')
    console.log('Upload UI: production app, vault identity and native folder picker ready')

    // Resolve the actual input element and let Chrome populate its native FileList.
    const selectFolder = async folder => {
      // The trusted bridge shares the origin; choose the document with the input.
      for (const context of browser.contexts.values()) {
        if (context.origin !== origin || !context.auxData?.isDefault) continue
        const objectGroup = 'upload-folder-input'
        try {
          const result = await browser.send('Runtime.evaluate', { expression: 'document.querySelector("napps-upload input[type=file]")', contextId: context.id, objectGroup }, context.sessionId)
          if (!result.result.objectId) continue
          await browser.send('DOM.setFileInputFiles', { objectId: result.result.objectId, files: [folder] }, context.sessionId)
          return
        } finally { await browser.send('Runtime.releaseObjectGroup', { objectGroup }, context.sessionId) }
      }
      throw new Error('Native folder input not found')
    }
    const uploadButton = "[...document.querySelectorAll('napps-upload button')].find(button => /Upload App|Uploading/.test(button.textContent))"
    const successFolder = await uploadFolder(directory, 'browser-success', 'Browser Success')
    await selectFolder(successFolder)
    await browser.until(() => evaluate(`!(${uploadButton}).disabled`), 'folder accepted')
    await evaluate('uploadTest.partialReplication = true')
    await evaluate(`(${uploadButton}).click()`)
    await browser.until(() => evaluate('document.querySelector("a-toast").textContent.includes(\'App "Browser Success" uploaded successfully!\')'), 'successful upload despite replica rejection', 60000)
    const events = await evaluate('uploadTest.events')
    await verifyPublication(events, 'browser-success', successFolder)
    assert.ok(await evaluate('uploadTest.attempts.some(value => !value.accepted) && uploadTest.attempts.some(value => value.accepted)'))
    assert.ok(await evaluate('uploadTest.attempts.every(value => value.valid)'), 'all events were signed by the real vault')
    await browser.until(() => evaluate('document.querySelectorAll("napps-upload button[title]").length === 1'), 'successful app rendered in My Apps')
    assert.equal(await evaluate('document.querySelector("napps-upload input[type=file]").files.length'), 0, 'successful upload resets native folder selection')
    console.log('Upload UI: success, signed chunks and partial replication verified')

    const retryFolder = await uploadFolder(directory, 'browser-retry', 'Browser Retry')
    await selectFolder(retryFolder)
    await browser.until(() => evaluate(`!(${uploadButton}).disabled`), 'second folder accepted')
    await evaluate('uploadTest.rejectManifest = true')
    await evaluate(`(${uploadButton}).click()`)
    await browser.until(() => evaluate('document.querySelector("napps-upload").textContent.includes("The files uploaded, but the app could not be published.")'), 'manifest failure is visible', 60000)
    assert.equal(await evaluate('document.querySelectorAll("napps-upload button[title]").length'), 1, 'failed publication is not listed as successful')
    assert.equal(await evaluate('document.querySelector("napps-upload input[type=file]").files.length'), 2, 'failed upload retains the selected folder')
    await browser.until(() => evaluate(`!(${uploadButton}).disabled`), 'retry button enabled')
    await evaluate('uploadTest.rejectManifest = false')
    await evaluate(`(${uploadButton}).click()`)
    await browser.until(() => evaluate('document.querySelector("a-toast").textContent.includes(\'App "Browser Retry" uploaded successfully!\')'), 'retry succeeds without selecting the folder again', 60000)
    await verifyPublication(await evaluate('uploadTest.events'), 'browser-retry', retryFolder)
    await browser.until(() => evaluate('document.querySelectorAll("napps-upload button[title]").length === 2'), 'retried app rendered in My Apps')
    assert.equal(await evaluate('document.querySelector("napps-upload").textContent.includes("The files uploaded, but the app could not be published.")'), false)
    console.log('Upload UI: manifest failure and retry verified')
  } catch (error) {
    console.error('Upload UI failure:', error.message)
    await browser?.diagnose(path.join(root, 'tmp/upload-browser-failure'))
    throw error
  } finally {
    clearInterval(permissions)
    await browser?.close()
    await runtime?.close()
    await rm(directory, { recursive: true, force: true })
  }
})
