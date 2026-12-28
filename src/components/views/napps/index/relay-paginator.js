const TERMINAL_EXHAUSTION_STATUSES = new Set(['eose', 'closed', 'satisfied'])
const MAX_EMPTY_ROUNDS = 2

// Applies NIP-01 ordering for replaceable/addressable events.
export function isNewerAddressableEvent (candidate, current) {
  if (!candidate) return false
  if (!current) return true
  if (candidate.created_at !== current.created_at) {
    return candidate.created_at > current.created_at
  }
  if (typeof candidate.id !== 'string') return false
  return typeof current.id !== 'string' || candidate.id < current.id
}

// Orders events newest-first with deterministic NIP-01 id tie-breaking.
export function compareEventsNewestFirst (left, right) {
  if (left.created_at !== right.created_at) {
    return right.created_at - left.created_at
  }
  if (left.id === right.id) return 0
  return left.id < right.id ? -1 : 1
}

// Deduplicates addressable events keeping the newest revision per key, ordered newest-first.
export function dedupeLatestEvents (events, getKey) {
  const latestByKey = new Map()
  for (const event of events || []) {
    const key = getKey(event)
    if (!key) continue
    const current = latestByKey.get(key)
    if (isNewerAddressableEvent(event, current)) {
      latestByKey.set(key, event)
    }
  }
  return [...latestByKey.values()].sort(compareEventsNewestFirst)
}

// Replaces upgraded apps in place and appends newly discovered apps.
export function applyPageApps (
  currentApps,
  newApps,
  upgradedApps,
  { match = (existing, incoming) => existing.id === incoming.id } = {}
) {
  let next = currentApps
  if (upgradedApps.length > 0) {
    next = currentApps.map(existing => {
      const replacement = upgradedApps.find(incoming => match(existing, incoming))
      return replacement || existing
    })
  }
  if (newApps.length > 0) {
    next = [...next, ...newApps]
  }
  return next
}

// Streams one page from a group of relays sharing the same `until` cursor and
// returns per-relay raw events and completion status without hiding duplicates
// across relays.
export async function fetchGroupedRelayEvents (
  nostrRelays,
  filter,
  relays,
  { timeout = 20000, signal, isCurrent } = {}
) {
  const byRelay = new Map(
    relays.map(relay => [relay, { events: [], status: null }])
  )
  const generator = nostrRelays.getEventsGenerator(filter, relays, {
    timeout,
    signal,
    deduplicateAcrossRelays: false
  })

  for await (const item of generator) {
    if (isCurrent && !isCurrent()) return null
    if (item.type === 'event') {
      const relay = item.relay && byRelay.has(item.relay) ? item.relay : relays[0]
      if (relay) byRelay.get(relay).events.push(item.event)
    } else if (item.type === 'eose' && Array.isArray(item.relays)) {
      for (const outcome of item.relays) {
        if (outcome?.relay && byRelay.has(outcome.relay)) {
          byRelay.get(outcome.relay).status = outcome.status || null
        }
      }
    }
  }

  if (isCurrent && !isCurrent()) return null

  for (const entry of byRelay.values()) {
    if (!entry.status) entry.status = 'eose'
  }
  return byRelay
}

// Coordinates K-way chronological pagination across multiple Nostr relays with
// per-relay `until` cursors and newest-revision addressable deduplication.
export function createMultiRelayPaginator ({
  relays,
  pageSize = 20,
  now = () => Math.floor(Date.now() / 1000)
}) {
  const uniqueRelays = [...new Set(relays || [])]
  const seenByKey = new Map()
  let states = new Map()

  function resetCursors () {
    const initialUntil = now()
    states = new Map(
      uniqueRelays.map(relay => [
        relay,
        { relay, until: initialUntil, exhausted: false, buffer: [] }
      ])
    )
  }

  resetCursors()

  function hasMore () {
    for (const state of states.values()) {
      if (state.buffer.length > 0 || !state.exhausted) return true
    }
    return false
  }

  async function refillEmptyRelays ({
    fetchedInCall,
    buildFilter,
    fetchGroup,
    getEventKey,
    signal,
    isCurrent
  }) {
    const byUntil = new Map()
    for (const state of states.values()) {
      if (state.exhausted || state.buffer.length > 0 || fetchedInCall.has(state.relay)) continue
      const group = byUntil.get(state.until) || []
      group.push(state.relay)
      byUntil.set(state.until, group)
    }
    if (byUntil.size === 0) return false

    const results = await Promise.all(
      [...byUntil.entries()].map(async ([until, groupRelays]) => {
        const filter = buildFilter(until, pageSize)
        return await fetchGroup(filter, groupRelays, { signal, isCurrent })
      })
    )
    if ((isCurrent && !isCurrent()) || signal?.aborted) return null

    for (const relayMap of results) {
      if (!relayMap) return null
      for (const [relay, outcome] of relayMap.entries()) {
        const state = states.get(relay)
        if (!state) continue
        fetchedInCall.add(relay)

        const rawEvents = outcome?.events || []
        const rawCount = rawEvents.length
        const status = outcome?.status || 'eose'

        if (rawCount > 0) {
          let minCreatedAt = state.until
          for (const event of rawEvents) {
            if (event.created_at < minCreatedAt) minCreatedAt = event.created_at
          }
          state.until = minCreatedAt - 1
          state.buffer = dedupeLatestEvents(rawEvents, getEventKey)
        }

        if (
          rawCount === 0 ||
          (rawCount < pageSize && TERMINAL_EXHAUSTION_STATUSES.has(status))
        ) {
          state.exhausted = true
        }
      }
    }

    return true
  }

  function pickNewestBufferedState () {
    let best = null
    for (const state of states.values()) {
      if (state.buffer.length === 0) continue
      if (!best || compareEventsNewestFirst(state.buffer[0], best.buffer[0]) < 0) {
        best = state
      }
    }
    return best
  }

  async function nextPage ({
    buildFilter,
    fetchGroup,
    getEventKey,
    signal,
    isCurrent
  }) {
    const emitted = []
    const emittedIndexByKey = new Map()
    const upgradedByKey = new Map()
    const fetchedInCall = new Set()
    let emptyRounds = 0

    while (emitted.length < pageSize) {
      const refilled = await refillEmptyRelays({
        fetchedInCall,
        buildFilter,
        fetchGroup,
        getEventKey,
        signal,
        isCurrent
      })
      if (refilled === null) return null

      const bestState = pickNewestBufferedState()
      if (!bestState) {
        if (emitted.length > 0 || upgradedByKey.size > 0 || !hasMore()) break
        if (emptyRounds >= MAX_EMPTY_ROUNDS) break
        emptyRounds += 1
        fetchedInCall.clear()
        continue
      }

      const event = bestState.buffer.shift()
      const key = getEventKey(event)
      if (!key) continue

      const seen = seenByKey.get(key)
      if (!seen) {
        seenByKey.set(key, { created_at: event.created_at, id: event.id })
        emittedIndexByKey.set(key, emitted.length)
        emitted.push(event)
      } else if (isNewerAddressableEvent(event, seen)) {
        seenByKey.set(key, { created_at: event.created_at, id: event.id })
        if (emittedIndexByKey.has(key)) {
          emitted[emittedIndexByKey.get(key)] = event
        } else {
          upgradedByKey.set(key, event)
        }
      }
    }

    return {
      emitted,
      upgraded: [...upgradedByKey.values()],
      hasMore: hasMore()
    }
  }

  return {
    relays: uniqueRelays,
    hasMore,
    resetCursors,
    nextPage
  }
}
