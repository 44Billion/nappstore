import { SITE_CURATION_SET } from 'libp2r2p/kind'
import {
  applyPageApps,
  createMultiRelayPaginator,
  dedupeLatestEvents,
  fetchGroupedRelayEvents
} from '#views/napps/index/relay-paginator.js'

const APPS_PER_PAGE = 20
const MANIFEST_KINDS = [35128, 35129, 35130]
const DEFAULT_CURATION_D_TAG = 'starred'

function getTagValue (tags, key) {
  if (!Array.isArray(tags)) return null
  const tag = tags.find(entry => Array.isArray(entry) && entry[0] === key)
  return tag ? tag.slice(1) : null
}

// Tracks generation tokens and AbortControllers for a cancellable listing section.
export function createSectionController () {
  let token = 0
  let controller = new AbortController()

  return {
    current () {
      return { token, signal: controller.signal }
    },
    isCurrent (candidateToken) {
      return candidateToken === token
    },
    reset () {
      token += 1
      controller.abort()
      controller = new AbortController()
      return { token, signal: controller.signal }
    },
    dispose () {
      token += 1
      controller.abort()
    }
  }
}

// Interprets the active `as`, `is`, and `no` query params for the `by` section.
export function getByFilterMode ({ as = [], is = [], no = [] } = {}) {
  const defaultMode = as.length === 0 && is.length === 0
  const includePublisher = defaultMode
    ? !no.includes('as')
    : as.includes('publisher')
  const includeStarred = defaultMode
    ? !no.includes('is')
    : is.length > 0
  const publisherActive = as.includes('publisher') ||
    (defaultMode && !no.includes('as'))
  const isPillState = is.includes('starred')
    ? 'starred'
    : (is.length === 0 && (as.length > 0 || no.includes('is'))
        ? 'none'
        : 'all')
  const splitMode = includePublisher && includeStarred

  return {
    defaultMode,
    includePublisher,
    includeStarred,
    publisherActive,
    isPillState,
    splitMode
  }
}

// Cycles the lists pill through Starred -> All Lists -> No Lists.
export function cycleIsFilters ({ as = [], is = [], no = [] } = {}) {
  const { isPillState } = getByFilterMode({ as, is, no })
  if (isPillState === 'starred') {
    const publisherOn = as.includes('publisher')
    return {
      as: [],
      is: [],
      no: [
        ...(publisherOn ? [] : ['as']),
        ...no.filter(item => item !== 'as' && item !== 'is')
      ]
    }
  }
  if (isPillState === 'all') {
    return {
      as: [],
      is: [],
      no: [...new Set([...no, 'is'])]
    }
  }
  const publisherOn = as.includes('publisher') || !no.includes('as')
  return {
    as: publisherOn ? ['publisher'] : [],
    is: ['starred'],
    no: []
  }
}

// Toggles an `as` filter (e.g. `publisher`) while preserving the active list mode.
export function toggleAsFilters ({ as = [], is = [], no = [] } = {}, value) {
  const { isPillState } = getByFilterMode({ as, is, no })
  const publisherOn = as.includes(value) ||
    (is.length === 0 && !no.includes('as'))
  if (publisherOn) {
    if (isPillState === 'starred') {
      return {
        as: as.filter(item => item !== value),
        is: [...is],
        no: []
      }
    }
    if (isPillState === 'all') {
      return {
        as: [],
        is: [],
        no: [...new Set([...no.filter(item => item !== 'is'), 'as'])]
      }
    }
    return {
      as: as.filter(item => item !== value),
      is: [],
      no: [...new Set([...no, 'as', 'is'])]
    }
  }
  if (isPillState === 'starred') {
    return {
      as: [...as, value],
      is: [...is],
      no: []
    }
  }
  if (isPillState === 'all') {
    return {
      as: [],
      is: [],
      no: no.filter(item => item !== 'as')
    }
  }
  return {
    as: [...as, value],
    is: [],
    no: []
  }
}

// Parses and normalizes URL query parameters for the `by` and `at` sections.
export function parseFilterQuery (params, { normalizeRelay }) {
  const byValues = params.getAll('by').map(value => value.trim()).filter(Boolean)
  const atValues = params.getAll('at').map(value => value.trim()).filter(Boolean)
  const atRelays = [...new Set(atValues.map(normalizeRelay).filter(Boolean))]
  const asValues = params.getAll('as')
    .map(value => value.trim())
    .filter(value => value === 'publisher')
  const isValues = params.getAll('is')
    .map(value => value.trim())
    .filter(Boolean)
  const noValues = params.getAll('no')
    .map(value => value.trim())
    .filter(value => value === 'as' || value === 'is')
  const activeIs = byValues.length ? isValues : []
  const activeAs = byValues.length ? asValues : []
  const activeNo = byValues.length ? noValues : []
  const queryKey = JSON.stringify({
    by: byValues,
    as: asValues,
    is: isValues,
    no: noValues,
    at: atValues
  })
  const byKey = JSON.stringify({
    by: byValues,
    as: activeAs,
    is: activeIs,
    no: activeNo
  })
  const atKey = JSON.stringify({ at: atRelays })

  return {
    byValues,
    atValues,
    atRelays,
    asValues,
    isValues,
    noValues,
    activeAs,
    activeIs,
    activeNo,
    queryKey,
    byKey,
    atKey
  }
}

// Builds the reactive state and cancellable actions for the `by` and `at` sections.
export function createFilterSectionStore ({
  runtime,
  loc,
  showToast,
  normalizeRelay,
  resolveUserReference,
  tryDecodeUserReference,
  getRelaysByPubkey,
  pickRelaysForPubkeys,
  nostrRelays,
  nappRelays
}) {
  return {
    byAuthors$: [],
    byApps$: [],
    byIsLoading$: false,
    byHasMore$: true,
    bySeenKeys$: [],
    byStarredLoaded$: false,
    byResolving$: false,
    curationGroups$: [],

    atRelays$: [],
    atApps$: [],
    atIsLoading$: false,
    atHasMore$: true,

    isFilters$: [],
    asFilters$: [],
    noFilters$: [],
    lastByQueryKey$: '',
    lastAtQueryKey$: '',

    resetBySection () {
      const run = runtime.by.reset()
      runtime.byPaginator = null
      this.byResolving$(false)
      this.byApps$([])
      this.byIsLoading$(false)
      this.byHasMore$(true)
      this.bySeenKeys$([])
      this.byStarredLoaded$(false)
      this.curationGroups$([])
      return run
    },

    resetAtSection () {
      const run = runtime.at.reset()
      runtime.atPaginator = null
      this.atApps$([])
      this.atIsLoading$(false)
      this.atHasMore$(true)
      return run
    },

    syncFromQuery (params) {
      const {
        byValues,
        atValues,
        atRelays,
        asValues,
        isValues,
        noValues,
        activeAs,
        activeIs,
        activeNo,
        queryKey,
        byKey,
        atKey
      } = parseFilterQuery(params, { normalizeRelay })

      // Each section only reloads when its own inputs changed.
      if (atKey !== this.lastAtQueryKey$()) {
        this.lastAtQueryKey$(atKey)
        this.atRelays$(atRelays)
        this.resetAtSection()
        if (this.atRelays$().length) this.loadMoreAtApps()
      }

      if (byKey === this.lastByQueryKey$()) return
      this.lastByQueryKey$(byKey)
      this.isFilters$(activeIs)
      this.asFilters$(activeAs)
      this.noFilters$(activeNo)

      const { token } = this.resetBySection()
      if (!byValues.length) {
        this.byAuthors$([])
        return
      }

      const existingByLabel = new Map(
        this.byAuthors$().map(author => [author.label, author])
      )
      if (byValues.every(value => existingByLabel.has(value))) {
        const authors = byValues.map(value => existingByLabel.get(value))
        this.byAuthors$(authors)
        this.loadProfiles(authors.map(author => author.pubkey))
        this.loadMoreByApps()
        return
      }

      this.byAuthors$([])
      this.byResolving$(true)
      Promise.all(byValues.map(async value => {
        const existing = existingByLabel.get(value)
        if (existing) return existing
        try {
          const resolved = await resolveUserReference(value)
          return resolved ? { pubkey: resolved.pubkey, label: resolved.label } : null
        } catch {
          return null
        }
      })).then(results => {
        if (!runtime.by.isCurrent(token)) return
        const authors = results.filter(Boolean)
        this.byAuthors$(authors)
        this.byResolving$(false)
        if (authors.length) {
          this.loadProfiles(authors.map(author => author.pubkey))
          this.loadMoreByApps()
        }
        const canonicalBy = authors.map(author => author.label)
        const canonicalQueryKey = JSON.stringify({
          by: canonicalBy,
          as: asValues,
          is: isValues,
          no: noValues,
          at: atValues
        })
        if (canonicalQueryKey !== queryKey) {
          const canonicalByKey = JSON.stringify({
            by: canonicalBy,
            as: activeAs,
            is: activeIs,
            no: activeNo
          })
          this.lastByQueryKey$(canonicalByKey)
          loc.replaceState(null, '', this.buildQueryUrl({
            by: canonicalBy,
            as: asValues,
            is: isValues,
            no: noValues,
            at: atValues
          }))
        }
      })
    },

    async loadStarredApps ({ token, signal, authors, isFilters, splitMode }) {
      if (!authors.length || !runtime.by.isCurrent(token)) return
      const authorPubkeys = authors.map(author => author.pubkey)
      const relaysByAuthor = await getRelaysByPubkey(authorPubkeys)
      if (!runtime.by.isCurrent(token)) return
      const relayToAuthors = pickRelaysForPubkeys(authorPubkeys, relaysByAuthor)
      const relays = [...new Set([...relayToAuthors.keys(), ...nappRelays])]
      const curationDTags = isFilters.length ? isFilters : null

      const filter = {
        kinds: [SITE_CURATION_SET],
        authors: authorPubkeys,
        limit: 100
      }
      if (curationDTags) filter['#d'] = curationDTags
      const { result: events } = await nostrRelays
        .getEvents(filter, relays, { signal })
        .then(response => ({ ...response, result: response.result.map(({ event }) => event) }))
      if (!runtime.by.isCurrent(token)) return

      const latestByAddress = {}
      for (const event of events || []) {
        const dTag = getTagValue(event.tags, 'd')?.[0]
        if (!dTag || (curationDTags && !curationDTags.includes(dTag))) continue
        const addressKey = `${event.pubkey}:${dTag}`
        const current = latestByAddress[addressKey]
        if (!current ||
          event.created_at > current.created_at ||
          (event.created_at === current.created_at && event.id > current.id)) {
          latestByAddress[addressKey] = event
        }
      }

      const groups = new Map()
      const addresses = []
      for (const event of Object.values(latestByAddress)) {
        const dTag = getTagValue(event.tags, 'd')?.[0]
        if (!dTag) continue
        let group = groups.get(dTag)
        if (!group) group = { dTag, title: null, description: null, addresses: [] }
        if (!group.authorPubkey) group.authorPubkey = event.pubkey
        const title = getTagValue(event.tags, 'title')?.[0]
        const description = getTagValue(event.tags, 'description')?.[0]
        if (!group.title && title) group.title = title
        if (!group.description && description) group.description = description
        for (const tag of event?.tags || []) {
          if (tag?.[0] !== 'a' || typeof tag[1] !== 'string') continue
          const match = tag[1].match(/^(\d+):([0-9a-f]{64}):(.+)$/)
          if (!match || !MANIFEST_KINDS.includes(Number(match[1]))) continue
          group.addresses.push(tag[1])
          addresses.push({
            kind: Number(match[1]),
            pubkey: match[2],
            dTag: match[3]
          })
        }
        groups.set(dTag, group)
      }
      const orderedGroups = [...groups.values()].map(group => ({
        ...group,
        authorRelays: (relaysByAuthor[group.authorPubkey]?.write || []).slice(0, 2),
        addresses: [...new Set(group.addresses)]
      }))
      const order = isFilters.length ? isFilters : [DEFAULT_CURATION_D_TAG]
      orderedGroups.sort((left, right) => {
        const leftIndex = order.indexOf(left.dTag)
        const rightIndex = order.indexOf(right.dTag)
        if (leftIndex === -1 && rightIndex === -1) return left.dTag.localeCompare(right.dTag)
        if (leftIndex === -1) return 1
        if (rightIndex === -1) return -1
        return leftIndex - rightIndex
      })
      this.curationGroups$(orderedGroups)

      const uniqueAddresses = [...new Map(
        addresses.map(address => [`${address.kind}:${address.pubkey}:${address.dTag}`, address])
      ).values()]
      if (!uniqueAddresses.length) return

      const appAuthors = [...new Set(uniqueAddresses.map(address => address.pubkey))]
      const appRelaysByAuthor = await getRelaysByPubkey(appAuthors)
      if (!runtime.by.isCurrent(token)) return
      const appRelayToAuthors = pickRelaysForPubkeys(appAuthors, appRelaysByAuthor)
      const appRelays = [...new Set([...appRelayToAuthors.keys(), ...nappRelays])]
      const { result: manifests } = await nostrRelays.getEvents(
        {
          kinds: [...new Set(uniqueAddresses.map(address => address.kind))],
          authors: appAuthors,
          '#d': [...new Set(uniqueAddresses.map(address => address.dTag))],
          limit: uniqueAddresses.length * 2
        },
        appRelays,
        { signal }
      ).then(response => ({ ...response, result: response.result.map(({ event }) => event) }))
      if (!runtime.by.isCurrent(token)) return

      const seen = new Set(this.bySeenKeys$())
      const wanted = new Set(uniqueAddresses.map(address =>
        `${address.kind}:${address.pubkey}:${address.dTag}`
      ))
      const latestManifests = dedupeLatestEvents(manifests || [], event => {
        const dTag = getTagValue(event.tags, 'd')?.[0]
        return dTag ? `${event.kind}:${event.pubkey}:${dTag}` : null
      })
      const candidateEntries = []
      for (const event of latestManifests) {
        const dTag = getTagValue(event.tags, 'd')?.[0]
        if (!dTag) continue
        const address = `${event.kind}:${event.pubkey}:${dTag}`
        const key = splitMode ? `curated:${address}` : address
        if (!wanted.has(address) || seen.has(key)) continue
        seen.add(key)
        const app = this.createAppFromManifestEvent(event)
        if (app) {
          app.source = 'curated'
          candidateEntries.push({ app, event })
        }
      }
      this.bySeenKeys$([...seen])
      this.byApps$([...this.byApps$(), ...candidateEntries.map(entry => entry.app)])
      if (candidateEntries.length) {
        this.fetchMetadataAndProfiles(candidateEntries.map(entry => entry.event))
      }
    },

    async loadMoreByApps () {
      if (this.byIsLoading$() || !this.byHasMore$()) return
      const authors = [...this.byAuthors$()]
      if (!authors.length) return

      const { token, signal } = runtime.by.current()
      const isFilters = [...this.isFilters$()]
      const asFilters = [...this.asFilters$()]
      const noFilters = [...this.noFilters$()]
      const { includePublisher, includeStarred, splitMode } = getByFilterMode({
        as: asFilters,
        is: isFilters,
        no: noFilters
      })
      if (!includePublisher && !includeStarred) {
        this.byHasMore$(false)
        return
      }

      this.byIsLoading$(true)
      try {
        if (includeStarred && !this.byStarredLoaded$()) {
          await this.loadStarredApps({ token, signal, authors, isFilters, splitMode })
          if (!runtime.by.isCurrent(token)) return
          this.byStarredLoaded$(true)
        }
        if (!includePublisher) {
          this.byHasMore$(false)
          return
        }

        const authorPubkeys = authors.map(author => author.pubkey)
        if (!runtime.byPaginator) {
          const relaysByAuthor = await getRelaysByPubkey(authorPubkeys)
          if (!runtime.by.isCurrent(token)) return
          const relayToAuthors = pickRelaysForPubkeys(authorPubkeys, relaysByAuthor)
          const relays = [...new Set([...relayToAuthors.keys(), ...nappRelays])]
          runtime.byPaginator = createMultiRelayPaginator({ relays, pageSize: APPS_PER_PAGE })
        }

        const page = await runtime.byPaginator.nextPage({
          buildFilter: (until, limit) => ({
            kinds: [35128],
            authors: authorPubkeys,
            until,
            limit
          }),
          fetchGroup: (filter, groupRelays, opts) => fetchGroupedRelayEvents(
            nostrRelays,
            filter,
            groupRelays,
            { timeout: 20000, ...opts }
          ),
          getEventKey: event => {
            const dTag = getTagValue(event.tags, 'd')?.[0]
            if (!dTag) return null
            const address = `${event.pubkey}:${event.kind}:${dTag}`
            return splitMode ? `publisher:${address}` : address
          },
          signal,
          isCurrent: () => runtime.by.isCurrent(token)
        })
        if (!page || !runtime.by.isCurrent(token)) return

        const buildEntry = event => {
          const app = this.createAppFromManifestEvent(event)
          if (!app) return null
          app.source = 'publisher'
          return { app, event }
        }
        const newEntries = page.emitted.map(buildEntry).filter(Boolean)
        const upgradedEntries = page.upgraded.map(buildEntry).filter(Boolean)
        const updatedEvents = [
          ...newEntries.map(entry => entry.event),
          ...upgradedEntries.map(entry => entry.event)
        ]

        if (newEntries.length || upgradedEntries.length) {
          this.byApps$(applyPageApps(
            this.byApps$(),
            newEntries.map(entry => entry.app),
            upgradedEntries.map(entry => entry.app),
            {
              match: (existing, incoming) =>
                existing.id === incoming.id &&
                (!splitMode || existing.source === incoming.source)
            }
          ))
        }
        if (updatedEvents.length) {
          this.fetchMetadataAndProfiles(updatedEvents)
        }
        if (!page.hasMore) {
          this.byHasMore$(false)
        }
      } catch (err) {
        if (!runtime.by.isCurrent(token) || signal.aborted) return
        console.error('Failed to load recommended apps:', err)
      } finally {
        if (runtime.by.isCurrent(token)) this.byIsLoading$(false)
      }
    },

    async loadMoreAtApps () {
      const relays = [...this.atRelays$()]
      if (!relays.length || this.atIsLoading$() || !this.atHasMore$()) return
      const { token, signal } = runtime.at.current()
      this.atIsLoading$(true)

      try {
        if (!runtime.atPaginator) {
          runtime.atPaginator = createMultiRelayPaginator({ relays, pageSize: APPS_PER_PAGE })
        }

        const page = await runtime.atPaginator.nextPage({
          buildFilter: (until, limit) => ({
            kinds: [35128],
            until,
            limit
          }),
          fetchGroup: (filter, groupRelays, opts) => fetchGroupedRelayEvents(
            nostrRelays,
            filter,
            groupRelays,
            { timeout: 20000, ...opts }
          ),
          getEventKey: event => {
            const dTag = getTagValue(event.tags, 'd')?.[0]
            return dTag ? `${event.pubkey}:${event.kind}:${dTag}` : null
          },
          signal,
          isCurrent: () => runtime.at.isCurrent(token)
        })
        if (!page || !runtime.at.isCurrent(token)) return

        const buildEntry = event => {
          const app = this.createAppFromManifestEvent(event)
          return app ? { app, event } : null
        }
        const newEntries = page.emitted.map(buildEntry).filter(Boolean)
        const upgradedEntries = page.upgraded.map(buildEntry).filter(Boolean)
        const updatedEvents = [
          ...newEntries.map(entry => entry.event),
          ...upgradedEntries.map(entry => entry.event)
        ]

        if (newEntries.length || upgradedEntries.length) {
          this.atApps$(applyPageApps(
            this.atApps$(),
            newEntries.map(entry => entry.app),
            upgradedEntries.map(entry => entry.app)
          ))
        }
        if (updatedEvents.length) {
          this.fetchMetadataAndProfiles(updatedEvents)
        }
        if (!page.hasMore) {
          this.atHasMore$(false)
        }
      } catch (err) {
        if (!runtime.at.isCurrent(token) || signal.aborted) return
        console.error('Failed to load apps from selected relays:', err)
      } finally {
        if (runtime.at.isCurrent(token)) this.atIsLoading$(false)
      }
    },

    // The lists pill cycles through Starred -> All Lists -> No Lists.
    cycleIs () {
      const next = cycleIsFilters({
        as: this.asFilters$(),
        is: this.isFilters$(),
        no: this.noFilters$()
      })
      this.asFilters$(next.as)
      this.isFilters$(next.is)
      this.noFilters$(next.no)
      this.pushFiltersToUrl()
    },

    toggleAs (value) {
      const next = toggleAsFilters({
        as: this.asFilters$(),
        is: this.isFilters$(),
        no: this.noFilters$()
      }, value)
      this.asFilters$(next.as)
      this.isFilters$(next.is)
      this.noFilters$(next.no)
      this.pushFiltersToUrl()
    },

    async addAuthor (value) {
      const text = value.trim()
      if (!text) return
      if (!tryDecodeUserReference(text)) {
        showToast('Invalid author reference', 'error')
        return
      }
      try {
        const resolved = await resolveUserReference(text)
        if (!resolved) {
          showToast('Could not resolve author', 'error')
          return
        }
        const current = this.byAuthors$()
        if (current.some(author => author.pubkey === resolved.pubkey)) {
          showToast('Author already added', 'info')
          return
        }
        const hadAuthors = current.length > 0
        this.byAuthors$([...current, { pubkey: resolved.pubkey, label: resolved.label }])
        this.loadProfiles([resolved.pubkey])
        if (!hadAuthors) {
          const as = this.asFilters$()
          const no = this.noFilters$()
          const publisherOn = as.includes('publisher') || !no.includes('as')
          this.asFilters$(publisherOn ? ['publisher'] : [])
          this.isFilters$(['starred'])
          this.noFilters$([])
        }
        this.pushFiltersToUrl()
      } catch {
        showToast('Could not resolve author', 'error')
      }
    },

    removeAuthor (pubkey) {
      const remaining = this.byAuthors$().filter(author => author.pubkey !== pubkey)
      this.byAuthors$(remaining)
      if (!remaining.length) {
        this.asFilters$([])
        this.isFilters$([])
        this.noFilters$([])
      }
      this.pushFiltersToUrl()
    },

    addRelay (value) {
      const relay = normalizeRelay(value)
      if (!relay) {
        showToast('Invalid relay URL', 'error')
        return
      }
      const current = this.atRelays$()
      if (current.includes(relay)) {
        showToast('Relay already added', 'info')
        return
      }
      this.atRelays$([...current, relay])
      this.pushFiltersToUrl()
    },

    removeRelay (relay) {
      this.atRelays$(this.atRelays$().filter(value => value !== relay))
      this.pushFiltersToUrl()
    },

    buildQueryUrl ({ by, as, is, no, at }) {
      const params = new URLSearchParams()
      for (const value of by) params.append('by', value)
      for (const value of as) params.append('as', value)
      for (const value of is) params.append('is', value)
      for (const value of no) params.append('no', value)
      for (const value of at) params.append('at', value)
      const query = params.toString()
      return `${loc.route$().url.pathname}${query ? `?${query}` : ''}`
    },

    pushFiltersToUrl () {
      const url = this.buildQueryUrl({
        by: this.byAuthors$().map(author => author.label),
        as: this.asFilters$(),
        is: this.isFilters$(),
        no: this.noFilters$(),
        at: this.atRelays$()
      })
      loc.pushState(null, '', url)
    }
  }
}
