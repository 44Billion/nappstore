import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { SITE_CURATION_SET } from 'libp2r2p/kind'

import {
  createFilterSectionStore,
  createSectionController,
  cycleIsFilters,
  getByFilterMode,
  toggleAsFilters
} from '#views/napps/index/filter-controller.js'

const AUTHOR_PUBKEY = 'a'.repeat(64)
const AUTHOR_NPUB = 'npub1l3cgtsurhfchg4cyhhqudm70074sr96srhje330xc5m6czej5n9s9q6vs2'
const AUTHOR_TWO_PUBKEY = 'b'.repeat(64)
const AUTHOR_TWO_NPUB = 'npub1author2example'
const APP_AUTHOR_PUBKEY = 'c'.repeat(64)

function createSignal (initial) {
  let value = initial
  return function (next) {
    if (arguments.length === 0) return value
    value = typeof next === 'function' ? next(value) : next
    return value
  }
}

function deferred () {
  return Promise.withResolvers()
}

function flushMicrotasks (turns = 6) {
  let promise = Promise.resolve()
  for (let i = 0; i < turns; i++) {
    promise = promise.then(() => undefined)
  }
  return promise
}

function makeManifestEvent ({ pubkey = APP_AUTHOR_PUBKEY, dTag = 'demo-app', createdAt = 1700000000 } = {}) {
  return {
    id: `${pubkey.slice(0, 8)}-${dTag}`,
    kind: 35128,
    pubkey,
    created_at: createdAt,
    tags: [['d', dTag], ['name', dTag]],
    content: ''
  }
}

function makeStarredEvent ({
  pubkey = AUTHOR_PUBKEY,
  dTag = 'starred',
  appAddress = `35128:${APP_AUTHOR_PUBKEY}:demo-app`,
  createdAt = 1700000000
} = {}) {
  return {
    id: `curation-${dTag}-${createdAt}`,
    kind: SITE_CURATION_SET,
    pubkey,
    created_at: createdAt,
    tags: [
      ['d', dTag],
      ['title', dTag === 'starred' ? 'Starred' : 'Extra List'],
      ['a', appAddress]
    ],
    content: ''
  }
}

// Wires the real filter section store onto lightweight signals and a fake router.
function createTestHarness ({
  initialUrl = '/',
  resolveUserReference = async (value) => {
    if (value === AUTHOR_NPUB) return { pubkey: AUTHOR_PUBKEY, label: AUTHOR_NPUB }
    if (value === AUTHOR_TWO_NPUB) return { pubkey: AUTHOR_TWO_PUBKEY, label: AUTHOR_TWO_NPUB }
    return null
  },
  getRelaysByPubkey = async () => ({}),
  getEvents = async () => ({ result: [] }),
  getEventsGenerator = async function * () {},
  autoSyncOnNavigate = true
} = {}) {
  let currentUrl = new URL(initialUrl, 'https://store.test')
  const pushedUrls = []
  const toasts = []
  const metadataCalls = []
  const profileCalls = []
  const runtime = {
    by: createSectionController(),
    at: createSectionController()
  }

  const store = {}
  const syncRoute = () => {
    store.syncFromQuery(new URLSearchParams(currentUrl.search))
  }

  const loc = {
    route$: () => ({ url: currentUrl }),
    pushState (_state, _title, next) {
      currentUrl = new URL(next, 'https://store.test')
      pushedUrls.push(next)
      if (autoSyncOnNavigate) syncRoute()
    },
    replaceState (_state, _title, next) {
      currentUrl = new URL(next, 'https://store.test')
    }
  }

  const raw = {
    ...createFilterSectionStore({
      runtime,
      loc,
      showToast: (message, type) => toasts.push({ message, type }),
      normalizeRelay: value => {
        const trimmed = value.trim().replace(/\/+$/, '')
        return trimmed.startsWith('wss://') ? trimmed : null
      },
      resolveUserReference,
      tryDecodeUserReference: value => Boolean(value.trim()),
      getRelaysByPubkey,
      pickRelaysForPubkeys: () => new Map(),
      nostrRelays: { getEvents, getEventsGenerator },
      nappRelays: ['wss://relay.default']
    }),
    createAppFromManifestEvent (event) {
      const dTag = event.tags.find(tag => tag[0] === 'd')?.[1]
      if (!dTag) return null
      return {
        id: `${event.kind}:${event.pubkey}:${dTag}`,
        dTag,
        pubkey: event.pubkey,
        kind: event.kind,
        name: dTag
      }
    },
    fetchMetadataAndProfiles (events) {
      metadataCalls.push(events)
    },
    loadProfiles (pubkeys) {
      profileCalls.push(pubkeys)
    }
  }

  for (const [key, value] of Object.entries(raw)) {
    if (key.endsWith('$')) {
      store[key] = createSignal(value)
    } else if (typeof value === 'function') {
      store[key] = value.bind(store)
    } else {
      store[key] = value
    }
  }

  syncRoute()

  return {
    store,
    runtime,
    pushedUrls,
    toasts,
    metadataCalls,
    profileCalls,
    getUrl: () => `${currentUrl.pathname}${currentUrl.search}`,
    syncRoute
  }
}

describe('napps index filter state transitions', () => {
  it('cycles lists through Starred -> All Lists -> No Lists -> Starred for both publisher states', () => {
    let state = { as: ['publisher'], is: ['starred'], no: [] }
    assert.deepEqual(
      { publisher: getByFilterMode(state).publisherActive, lists: getByFilterMode(state).isPillState },
      { publisher: true, lists: 'starred' }
    )

    state = cycleIsFilters(state)
    assert.deepEqual(
      { publisher: getByFilterMode(state).publisherActive, lists: getByFilterMode(state).isPillState },
      { publisher: true, lists: 'all' }
    )

    state = cycleIsFilters(state)
    assert.deepEqual(
      { publisher: getByFilterMode(state).publisherActive, lists: getByFilterMode(state).isPillState },
      { publisher: true, lists: 'none' }
    )

    state = cycleIsFilters(state)
    assert.deepEqual(
      { publisher: getByFilterMode(state).publisherActive, lists: getByFilterMode(state).isPillState },
      { publisher: true, lists: 'starred' }
    )

    // Repeat with Publisher OFF.
    state = toggleAsFilters(state, 'publisher')
    assert.deepEqual(
      { publisher: getByFilterMode(state).publisherActive, lists: getByFilterMode(state).isPillState },
      { publisher: false, lists: 'starred' }
    )

    state = cycleIsFilters(state)
    assert.deepEqual(
      { publisher: getByFilterMode(state).publisherActive, lists: getByFilterMode(state).isPillState },
      { publisher: false, lists: 'all' }
    )

    state = cycleIsFilters(state)
    assert.deepEqual(
      { publisher: getByFilterMode(state).publisherActive, lists: getByFilterMode(state).isPillState },
      { publisher: false, lists: 'none' }
    )

    state = cycleIsFilters(state)
    assert.deepEqual(
      { publisher: getByFilterMode(state).publisherActive, lists: getByFilterMode(state).isPillState },
      { publisher: false, lists: 'starred' }
    )
  })

  it('preserves list mode when toggling Publisher on and off in every list state', () => {
    const states = [
      { as: ['publisher'], is: ['starred'], no: [] },
      { as: [], is: [], no: [] },
      { as: [], is: [], no: ['is'] }
    ]
    for (const initial of states) {
      const initialMode = getByFilterMode(initial)
      const off = toggleAsFilters(initial, 'publisher')
      const offMode = getByFilterMode(off)
      assert.equal(offMode.publisherActive, false)
      assert.equal(offMode.isPillState, initialMode.isPillState)

      const backOn = toggleAsFilters(off, 'publisher')
      const backOnMode = getByFilterMode(backOn)
      assert.equal(backOnMode.publisherActive, true)
      assert.equal(backOnMode.isPillState, initialMode.isPillState)
    }
  })
})

describe('napps index filter bar race conditions', () => {
  it('ignores stale Starred and All Lists responses after 3 rapid clicks from No Lists back to No Lists', async () => {
    const curationRequests = []
    const publisherSignals = []

    const { store } = createTestHarness({
      initialUrl: `/?by=${AUTHOR_NPUB}&no=is`,
      getEvents: async (filter, _relays, options) => {
        const req = deferred()
        curationRequests.push({ filter, signal: options?.signal, ...req })
        return await req.promise
      },
      getEventsGenerator: async function * (_filter, _relays, options) {
        publisherSignals.push(options?.signal)
      }
    })

    await flushMicrotasks()
    assert.equal(store.byApps$().length, 0)
    assert.equal(store.byIsLoading$(), false)
    assert.equal(getByFilterMode({
      as: store.asFilters$(),
      is: store.isFilters$(),
      no: store.noFilters$()
    }).isPillState, 'none')

    // Click 1: No Lists -> Starred
    store.cycleIs()
    await flushMicrotasks(2)
    assert.equal(curationRequests.length, 1)
    assert.deepEqual(curationRequests[0].filter['#d'], ['starred'])
    assert.equal(curationRequests[0].signal.aborted, false)

    // Click 2: Starred -> All Lists
    store.cycleIs()
    await flushMicrotasks(2)
    assert.equal(curationRequests[0].signal.aborted, true)
    assert.equal(curationRequests.length, 2)
    assert.equal(curationRequests[1].filter['#d'], undefined)
    assert.equal(curationRequests[1].signal.aborted, false)

    // Click 3: All Lists -> No Lists
    store.cycleIs()
    await flushMicrotasks(4)
    assert.equal(curationRequests[1].signal.aborted, true)
    assert.equal(store.byIsLoading$(), false)
    assert.equal(store.byHasMore$(), false)

    // Now simulate stale Starred and All Lists responses arriving late (even without throwing on abort).
    const starredEvent = makeStarredEvent({ dTag: 'starred' })
    curationRequests[0].resolve({ result: [{ event: starredEvent }] })
    curationRequests[1].resolve({ result: [{ event: starredEvent }] })
    await flushMicrotasks(6)

    assert.deepEqual(store.curationGroups$(), [])
    assert.deepEqual(store.byApps$(), [])
    assert.deepEqual(store.bySeenKeys$(), [])
    assert.equal(store.byStarredLoaded$(), false)
    assert.equal(store.byIsLoading$(), false)
  })

  it('snapshots list filters before awaiting relays so stale Starred calls cannot query All Lists', async () => {
    const relayLookup = deferred()
    const getEventsCalls = []
    let lookupCount = 0

    const { store } = createTestHarness({
      initialUrl: `/?by=${AUTHOR_NPUB}&no=is`,
      getRelaysByPubkey: async () => {
        lookupCount += 1
        if (lookupCount === 2) return await relayLookup.promise
        return {}
      },
      getEvents: async (filter) => {
        getEventsCalls.push(filter)
        return { result: [] }
      }
    })

    await flushMicrotasks()

    // Click 1: No Lists -> Starred (pauses inside getRelaysByPubkey)
    store.cycleIs()
    // Click 2: Starred -> All Lists, Click 3: All Lists -> No Lists
    store.cycleIs()
    store.cycleIs()

    // Release Click 1's relay lookup after state is already back at No Lists.
    relayLookup.resolve({})
    await flushMicrotasks(6)

    // Click 1 must see its stale token and never even call getEvents for All Lists.
    assert.equal(getEventsCalls.length, 0)
    assert.deepEqual(store.byApps$(), [])
    assert.deepEqual(store.curationGroups$(), [])
  })

  it('does not re-resolve or clear authors when cycling lists or toggling Publisher', async () => {
    let resolveCount = 0
    const { store } = createTestHarness({
      initialUrl: `/?by=${AUTHOR_NPUB}&as=publisher&is=starred`,
      resolveUserReference: async (value) => {
        resolveCount += 1
        return { pubkey: AUTHOR_PUBKEY, label: value }
      }
    })

    await flushMicrotasks()
    assert.equal(resolveCount, 1)
    assert.equal(store.byAuthors$().length, 1)

    store.cycleIs()
    assert.equal(store.byAuthors$().length, 1)
    assert.equal(store.byResolving$(), false)

    store.cycleIs()
    assert.equal(store.byAuthors$().length, 1)

    store.toggleAs('publisher')
    assert.equal(store.byAuthors$().length, 1)
    assert.equal(resolveCount, 1)
  })

  it('cancels stale publisher stream when Publisher is toggled off rapidly and protects newer loading state', async () => {
    const streamGate = deferred()
    let generatorCalls = 0
    const signals = []

    const { store } = createTestHarness({
      initialUrl: `/?by=${AUTHOR_NPUB}&no=is`,
      getEventsGenerator: async function * (_filter, _relays, options) {
        generatorCalls += 1
        signals.push(options?.signal)
        if (generatorCalls === 1) {
          await streamGate.promise
          yield {
            type: 'event',
            event: makeManifestEvent({ pubkey: AUTHOR_PUBKEY, dTag: 'stale-publisher-app' })
          }
        }
      }
    })

    await flushMicrotasks(6)
    assert.equal(generatorCalls, 1)
    assert.equal(store.byIsLoading$(), true)

    // Turn Publisher OFF while stream 1 is still pending (now Publisher OFF + No Lists).
    store.toggleAs('publisher')
    assert.equal(signals[0].aborted, true)
    assert.equal(store.byIsLoading$(), false)
    assert.equal(store.byHasMore$(), false)

    // Release stream 1 after Publisher was turned OFF.
    streamGate.resolve()
    await flushMicrotasks(6)

    assert.deepEqual(store.byApps$(), [])
  })

  it('aborts in-flight author resolution when the author is removed before resolving', async () => {
    const firstResolve = deferred()

    const { store } = createTestHarness({
      initialUrl: `/?by=${AUTHOR_NPUB}&as=publisher&is=starred`,
      resolveUserReference: async () => await firstResolve.promise
    })

    assert.equal(store.byResolving$(), true)

    // Navigate to empty query (removing all authors) before resolve finishes.
    store.syncFromQuery(new URLSearchParams(''))
    assert.equal(store.byResolving$(), false)
    assert.deepEqual(store.byAuthors$(), [])

    firstResolve.resolve({ pubkey: AUTHOR_PUBKEY, label: AUTHOR_NPUB })
    await flushMicrotasks(6)

    assert.deepEqual(store.byAuthors$(), [])
    assert.deepEqual(store.byApps$(), [])
    assert.equal(store.byResolving$(), false)
  })

  it('does not double-fetch when removing an author and cleans URL filters when last author is removed', async () => {
    let generatorCalls = 0
    const { store, getUrl } = createTestHarness({
      initialUrl: `/?by=${AUTHOR_NPUB}&by=${AUTHOR_TWO_NPUB}&no=is`,
      getEventsGenerator: async function * () {
        generatorCalls += 1
      }
    })

    await flushMicrotasks()
    assert.equal(generatorCalls, 1)

    store.removeAuthor(AUTHOR_PUBKEY)
    await flushMicrotasks()
    assert.equal(generatorCalls, 2)
    assert.equal(getUrl(), `/?by=${AUTHOR_TWO_NPUB}&no=is`)

    store.removeAuthor(AUTHOR_TWO_PUBKEY)
    await flushMicrotasks()
    assert.equal(generatorCalls, 2)
    assert.equal(getUrl(), '/')
    assert.deepEqual(store.byAuthors$(), [])
    assert.deepEqual(store.asFilters$(), [])
    assert.deepEqual(store.isFilters$(), [])
    assert.deepEqual(store.noFilters$(), [])
  })

  it('aborts stale relay fetches on rapid addRelay / removeRelay without double-fetching or clobbering loading state', async () => {
    const relayOneGate = deferred()
    const relayTwoGate = deferred()
    const calls = []

    const { store } = createTestHarness({
      initialUrl: '/',
      getEventsGenerator: async function * (_filter, relays, options) {
        const callIndex = calls.length
        calls.push({ relays: [...relays], signal: options?.signal })
        if (callIndex === 0) {
          await relayOneGate.promise
          yield {
            type: 'event',
            event: makeManifestEvent({ dTag: 'relay-one-app' })
          }
        } else if (callIndex === 1) {
          await relayTwoGate.promise
          yield {
            type: 'event',
            event: makeManifestEvent({ dTag: 'relay-two-app' })
          }
        }
      }
    })

    // Add relay 1 -> triggers exactly one fetch.
    store.addRelay('wss://relay-one.example')
    assert.equal(calls.length, 1)
    assert.equal(store.atIsLoading$(), true)

    // Rapidly remove relay 1 and add relay 2 -> aborts relay 1, starts relay 2.
    store.removeRelay('wss://relay-one.example')
    assert.equal(calls[0].signal.aborted, true)
    assert.equal(calls.length, 1)
    assert.equal(store.atIsLoading$(), false)

    store.addRelay('wss://relay-two.example')
    assert.equal(calls.length, 2)
    assert.equal(store.atIsLoading$(), true)

    // Relay 1 finishes late -> must NOT write relay-one-app or flip atIsLoading$ to false!
    relayOneGate.resolve()
    await flushMicrotasks(6)
    assert.deepEqual(store.atApps$(), [])
    assert.equal(store.atIsLoading$(), true)

    // Relay 2 finishes -> populates only relay-two-app and clears atIsLoading$.
    relayTwoGate.resolve()
    await flushMicrotasks(6)
    assert.deepEqual(store.atApps$().map(app => app.dTag), ['relay-two-app'])
    assert.equal(store.atIsLoading$(), false)
  })

  it('preserves active loading indicator when an aborted earlier loadStarredApps finishes late', async () => {
    const firstCuration = deferred()
    const secondCuration = deferred()
    let call = 0

    const { store } = createTestHarness({
      initialUrl: `/?by=${AUTHOR_NPUB}&no=is`,
      getEvents: async () => {
        call += 1
        return call === 1 ? await firstCuration.promise : await secondCuration.promise
      }
    })

    await flushMicrotasks()

    // Click 1: Starred (starts firstCuration)
    store.cycleIs()
    await flushMicrotasks(2)
    assert.equal(store.byIsLoading$(), true)

    // Click 2: All Lists (aborts first, starts secondCuration)
    store.cycleIs()
    await flushMicrotasks(2)
    assert.equal(store.byIsLoading$(), true)

    // First curation rejects with AbortError -> must NOT clear byIsLoading$ of second request!
    firstCuration.reject(new Error('Aborted'))
    await flushMicrotasks(6)
    assert.equal(store.byIsLoading$(), true)

    // Second curation resolves with empty list -> finishes cleanly.
    secondCuration.resolve({ result: [] })
    await flushMicrotasks(6)
    assert.equal(store.byIsLoading$(), false)
  })
})
