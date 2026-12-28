import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { SITE_CURATION_SET } from 'libp2r2p/kind'

import {
  applyPageApps,
  createMultiRelayPaginator,
  dedupeLatestEvents,
  fetchGroupedRelayEvents
} from '#views/napps/index/relay-paginator.js'
import {
  createFilterSectionStore,
  createSectionController
} from '#views/napps/index/filter-controller.js'

const PK_A = 'a'.repeat(64)
const PK_B = 'b'.repeat(64)

function makeEvent ({ pubkey = PK_A, dTag, createdAt, id, name = dTag }) {
  return {
    id: id || `${pubkey.slice(0, 6)}-${dTag}-${createdAt}`,
    kind: 35128,
    pubkey,
    created_at: createdAt,
    tags: [['d', dTag], ['name', name]],
    content: ''
  }
}

function getAppKey (event) {
  const dTag = event.tags.find(tag => tag[0] === 'd')?.[1]
  return dTag ? `${event.pubkey}:${event.kind}:${dTag}` : null
}

// Simulates per-relay Nostr `until` + `limit` queries against in-memory sorted logs.
function createRelayMock (eventsByRelay) {
  const fetchCalls = []
  const fetchGroup = async (filter, groupRelays) => {
    fetchCalls.push({ until: filter.until, search: filter.search, relays: [...groupRelays] })
    const result = new Map()
    for (const relay of groupRelays) {
      const store = eventsByRelay[relay] || []
      const matching = store
        .filter(ev => ev.created_at <= filter.until)
        .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))
        .slice(0, filter.limit)
      result.set(relay, { events: matching, status: 'eose' })
    }
    return result
  }
  return { fetchGroup, fetchCalls }
}

describe('multi-relay paginator', () => {
  it('paginates chronologically across relays with different densities without skipping time windows', async () => {
    const relayA = 'wss://relay-sparse.example'
    const relayB = 'wss://relay-dense.example'
    const { fetchGroup, fetchCalls } = createRelayMock({
      [relayA]: [
        makeEvent({ dTag: 'a-1000', createdAt: 1000 }),
        makeEvent({ dTag: 'a-900', createdAt: 900 }),
        makeEvent({ dTag: 'a-100', createdAt: 100 })
      ],
      [relayB]: [
        makeEvent({ dTag: 'b-990', createdAt: 990 }),
        makeEvent({ dTag: 'b-980', createdAt: 980 }),
        makeEvent({ dTag: 'b-970', createdAt: 970 }),
        makeEvent({ dTag: 'b-960', createdAt: 960 }),
        makeEvent({ dTag: 'b-950', createdAt: 950 }),
        makeEvent({ dTag: 'b-940', createdAt: 940 })
      ]
    })

    const paginator = createMultiRelayPaginator({
      relays: [relayA, relayB],
      pageSize: 3,
      now: () => 2000
    })

    const page1 = await paginator.nextPage({
      buildFilter: (until, limit) => ({ kinds: [35128], until, limit }),
      fetchGroup,
      getEventKey: getAppKey
    })
    assert.deepEqual(
      page1.emitted.map(ev => ev.tags[0][1]),
      ['a-1000', 'b-990', 'b-980']
    )
    assert.equal(page1.hasMore, true)
    // Both relays fetched together in one grouped call on page 1.
    assert.equal(fetchCalls.length, 1)
    assert.deepEqual(fetchCalls[0].relays, [relayA, relayB])

    const page2 = await paginator.nextPage({
      buildFilter: (until, limit) => ({ kinds: [35128], until, limit }),
      fetchGroup,
      getEventKey: getAppKey
    })
    assert.deepEqual(
      page2.emitted.map(ev => ev.tags[0][1]),
      ['b-970', 'b-960', 'b-950']
    )
    assert.equal(page2.hasMore, true)
    // Only dense relayB needed a refill; sparse relayA still had [a-900, a-100] buffered!
    assert.equal(fetchCalls.length, 2)
    assert.deepEqual(fetchCalls[1].relays, [relayB])
    assert.equal(fetchCalls[1].until, 969)

    const page3 = await paginator.nextPage({
      buildFilter: (until, limit) => ({ kinds: [35128], until, limit }),
      fetchGroup,
      getEventKey: getAppKey
    })
    assert.deepEqual(
      page3.emitted.map(ev => ev.tags[0][1]),
      ['b-940', 'a-900', 'a-100']
    )
    // Confirm a-100 and b-940 were both delivered and nothing was skipped.
    const page4 = await paginator.nextPage({
      buildFilter: (until, limit) => ({ kinds: [35128], until, limit }),
      fetchGroup,
      getEventKey: getAppKey
    })
    assert.deepEqual(page4.emitted, [])
    assert.equal(page4.hasMore, false)
  })

  it('sorts batch newest-first regardless of relay arrival order', async () => {
    const fastRelay = 'wss://fast.example'
    const slowRelay = 'wss://slow.example'
    const paginator = createMultiRelayPaginator({
      relays: [fastRelay, slowRelay],
      pageSize: 10,
      now: () => 5000
    })

    const page = await paginator.nextPage({
      buildFilter: (until, limit) => ({ kinds: [35128], until, limit }),
      fetchGroup: async () => new Map([
        [fastRelay, { events: [makeEvent({ dTag: 'older', createdAt: 1000 })], status: 'eose' }],
        [slowRelay, { events: [makeEvent({ dTag: 'newer', createdAt: 2000 })], status: 'eose' }]
      ]),
      getEventKey: getAppKey
    })

    assert.deepEqual(page.emitted.map(ev => ev.tags[0][1]), ['newer', 'older'])
  })

  it('keeps the newest revision when a relay returns older versions first or ties on created_at', () => {
    const older = makeEvent({ dTag: 'hallway', createdAt: 1000, id: '1111', name: 'Old Hallway' })
    const newer = makeEvent({ dTag: 'hallway', createdAt: 2000, id: '9999', name: 'New Hallway' })
    const tieHighId = makeEvent({ dTag: 'tie', createdAt: 1500, id: 'ffff', name: 'Tie High' })
    const tieLowId = makeEvent({ dTag: 'tie', createdAt: 1500, id: '0000', name: 'Tie Low' })

    const deduped = dedupeLatestEvents([older, newer, tieHighId, tieLowId], getAppKey)
    assert.deepEqual(
      deduped.map(ev => ({ dTag: ev.tags[0][1], id: ev.id, name: ev.tags[1][1] })),
      [
        { dTag: 'hallway', id: '9999', name: 'New Hallway' },
        { dTag: 'tie', id: '0000', name: 'Tie Low' }
      ]
    )
  })

  it('upgrades an already-rendered app in place when a newer revision arrives in a later pass (e.g. is:spam)', async () => {
    const relayA = 'wss://relay-44b.example'
    const relayB = 'wss://relay-other.example'
    let pass = 1

    const paginator = createMultiRelayPaginator({
      relays: [relayA, relayB],
      pageSize: 5,
      now: () => 5000
    })

    // Pass 1 (non-spam): relayA has 0, relayB has older revision of hallway + another app.
    const page1 = await paginator.nextPage({
      buildFilter: (until, limit) => ({ kinds: [35128], until, limit }),
      fetchGroup: async (_filter, groupRelays) => {
        const map = new Map()
        for (const relay of groupRelays) {
          if (pass === 1 && relay === relayB) {
            map.set(relay, {
              events: [
                makeEvent({ dTag: 'hallway', createdAt: 1000, name: 'Hallway Old' }),
                makeEvent({ dTag: 'other', createdAt: 900, name: 'Other' })
              ],
              status: 'eose'
            })
          } else if (pass === 2 && relay === relayA) {
            map.set(relay, {
              events: [
                makeEvent({ dTag: 'hallway', createdAt: 2000, name: 'Hallway New' }),
                makeEvent({ dTag: 'spam-only', createdAt: 1800, name: 'Spam App' })
              ],
              status: 'eose'
            })
          } else if (pass === 2 && relay === relayB) {
            // Relay B ignores `is:spam` and repeats Pass 1's older events.
            map.set(relay, {
              events: [
                makeEvent({ dTag: 'hallway', createdAt: 1000, name: 'Hallway Old' }),
                makeEvent({ dTag: 'other', createdAt: 900, name: 'Other' })
              ],
              status: 'eose'
            })
          } else {
            map.set(relay, { events: [], status: 'eose' })
          }
        }
        return map
      },
      getEventKey: getAppKey
    })

    let renderedApps = page1.emitted.map(ev => ({
      id: `${ev.pubkey}:${ev.tags[0][1]}`,
      name: ev.tags[1][1],
      uploadedAt: ev.created_at * 1000
    }))
    assert.deepEqual(renderedApps.map(a => a.name), ['Hallway Old', 'Other'])

    // Pass 2 (`is:spam`): reset cursors while keeping seenByKey!
    pass = 2
    paginator.resetCursors()
    const page2 = await paginator.nextPage({
      buildFilter: (until, limit) => ({ kinds: [35128], until, limit, search: 'is:spam' }),
      fetchGroup: async (_filter, groupRelays) => {
        const map = new Map()
        for (const relay of groupRelays) {
          if (relay === relayA) {
            map.set(relay, {
              events: [
                makeEvent({ dTag: 'hallway', createdAt: 2000, name: 'Hallway New' }),
                makeEvent({ dTag: 'spam-only', createdAt: 1800, name: 'Spam App' })
              ],
              status: 'eose'
            })
          } else {
            map.set(relay, {
              events: [
                makeEvent({ dTag: 'hallway', createdAt: 1000, name: 'Hallway Old' }),
                makeEvent({ dTag: 'other', createdAt: 900, name: 'Other' })
              ],
              status: 'eose'
            })
          }
        }
        return map
      },
      getEventKey: getAppKey
    })

    assert.deepEqual(page2.emitted.map(ev => ev.tags[0][1]), ['spam-only'])
    assert.deepEqual(page2.upgraded.map(ev => ev.tags[1][1]), ['Hallway New'])

    renderedApps = applyPageApps(
      renderedApps,
      page2.emitted.map(ev => ({
        id: `${ev.pubkey}:${ev.tags[0][1]}`,
        name: ev.tags[1][1],
        uploadedAt: ev.created_at * 1000
      })),
      page2.upgraded.map(ev => ({
        id: `${ev.pubkey}:${ev.tags[0][1]}`,
        name: ev.tags[1][1],
        uploadedAt: ev.created_at * 1000
      }))
    )

    // Hallway was updated in place (no duplicate), and spam-only was appended.
    assert.deepEqual(
      renderedApps.map(a => ({ id: a.id, name: a.name, uploadedAt: a.uploadedAt })),
      [
        { id: `${PK_A}:hallway`, name: 'Hallway New', uploadedAt: 2000000 },
        { id: `${PK_A}:other`, name: 'Other', uploadedAt: 900000 },
        { id: `${PK_A}:spam-only`, name: 'Spam App', uploadedAt: 1800000 }
      ]
    )
  })

  it('requests deduplicateAcrossRelays: false so shared events preserve accurate per-relay counts', async () => {
    let seenOptions
    const sharedEvent = makeEvent({ dTag: 'shared', createdAt: 1000 })
    const relayA = 'wss://a.example'
    const relayB = 'wss://b.example'

    const byRelay = await fetchGroupedRelayEvents(
      {
        getEventsGenerator: async function * (_filter, _relays, options) {
          seenOptions = options
          yield { type: 'event', relay: relayA, event: sharedEvent }
          yield { type: 'event', relay: relayB, event: sharedEvent }
          yield {
            type: 'eose',
            relays: [
              { relay: relayA, status: 'eose' },
              { relay: relayB, status: 'cutoff' }
            ]
          }
        }
      },
      { kinds: [35128], limit: 20 },
      [relayA, relayB]
    )

    assert.equal(seenOptions.deduplicateAcrossRelays, false)
    assert.equal(byRelay.get(relayA).events.length, 1)
    assert.equal(byRelay.get(relayA).status, 'eose')
    assert.equal(byRelay.get(relayB).events.length, 1)
    assert.equal(byRelay.get(relayB).status, 'cutoff')
  })

  it('keeps the newest manifest revision in loadStarredApps when older revisions arrive first', async () => {
    const runtime = { by: createSectionController(), at: createSectionController() }
    const store = {}
    const createSignal = initial => {
      let value = initial
      return function (next) {
        if (arguments.length === 0) return value
        value = typeof next === 'function' ? next(value) : next
        return value
      }
    }

    const raw = {
      ...createFilterSectionStore({
        runtime,
        loc: { route$: () => ({ url: new URL('https://store.test/') }), pushState () {}, replaceState () {} },
        showToast () {},
        normalizeRelay: v => v,
        resolveUserReference: async () => null,
        tryDecodeUserReference: () => true,
        getRelaysByPubkey: async () => ({}),
        pickRelaysForPubkeys: () => new Map(),
        nostrRelays: {
          getEvents: async (filter) => {
            if (filter.kinds.includes(SITE_CURATION_SET)) {
              return {
                result: [{
                  event: {
                    id: 'curation-1',
                    kind: SITE_CURATION_SET,
                    pubkey: PK_B,
                    created_at: 2000,
                    tags: [['d', 'starred'], ['a', `35128:${PK_A}:hallway`]],
                    content: ''
                  }
                }]
              }
            }
            return {
              result: [
                { event: makeEvent({ pubkey: PK_A, dTag: 'hallway', createdAt: 1000, name: 'Hallway Old' }) },
                { event: makeEvent({ pubkey: PK_A, dTag: 'hallway', createdAt: 2000, name: 'Hallway New' }) }
              ]
            }
          },
          getEventsGenerator: async function * () {}
        },
        nappRelays: ['wss://relay.example']
      }),
      createAppFromManifestEvent (event) {
        return {
          id: `${event.kind}:${event.pubkey}:${event.tags[0][1]}`,
          dTag: event.tags[0][1],
          pubkey: event.pubkey,
          kind: event.kind,
          name: event.tags[1][1],
          uploadedAt: event.created_at * 1000
        }
      },
      fetchMetadataAndProfiles () {},
      loadProfiles () {}
    }
    for (const [key, value] of Object.entries(raw)) {
      store[key] = key.endsWith('$')
        ? createSignal(value)
        : (typeof value === 'function' ? value.bind(store) : value)
    }

    const { token, signal } = runtime.by.current()
    await store.loadStarredApps({
      token,
      signal,
      authors: [{ pubkey: PK_B, label: 'curator' }],
      isFilters: ['starred'],
      splitMode: false
    })

    assert.equal(store.byApps$().length, 1)
    assert.equal(store.byApps$()[0].name, 'Hallway New')
    assert.equal(store.byApps$()[0].uploadedAt, 2000000)
  })
})
