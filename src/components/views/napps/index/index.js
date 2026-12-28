import { f, useCallback, useMemo, useStore, useTask, useSignal, useGlobalSignal, useLocation } from '#f'
import '#f/components/f-to-signals.js'
import { appEncode, naddrEncode } from 'libp2r2p/nip19'
import { SITE_CURATION_SET } from 'libp2r2p/kind'
import { resolveUserReference, tryDecodeUserReference } from 'libp2r2p/nip27'
import {
  isValidPublicRelayUrl,
  normalizeRelayUrl
} from 'libp2r2p/url'
import {
  getBlossomServersByPubkey,
  getProfiles,
  getRelaysByPubkey,
  pickRelaysForPubkeys
} from '#helpers/nostr/queries.js'
import nostrRelays, { nappRelays } from '#services/nostr-relays.js'
import { fetchAppMetadata, needsHtmlMetadataFallback } from '#services/app-metadata-fetcher.js'
import { findMarkedManifestAsset, getManifestMetadata } from '#helpers/manifest.js'
import { getAppIconLogPrefix } from '#helpers/app.js'
import { cssVars } from '#assets/styles/theme.js'
import { getAppLauncherUrl, getAppLauncherUrlForApp, getStoreShareUrl } from '#helpers/launcher-url.js'
import { useUserCuration } from '#helpers/use-user-curation.js'
import { useToast } from '#shared/toast.js'
import lru from '#services/lru.js'
import '#shared/app-icon.js'
import '#shared/avatar.js'
import '#shared/icons/icon-filter.js'
import '#shared/icons/icon-share.js'
import '#shared/icons/icon-x.js'
import '#views/napps/index/app-list-item.js'
import '#views/napps/index/curation-set-card.js'
import {
  createFilterSectionStore,
  createSectionController,
  getByFilterMode
} from '#views/napps/index/filter-controller.js'
import {
  applyPageApps,
  createMultiRelayPaginator,
  fetchGroupedRelayEvents
} from '#views/napps/index/relay-paginator.js'

const APPS_PER_PAGE = 20
const DEFAULT_MANIFEST_KIND = 35128
const PROFILE_RETRY_DELAY_MS = 15000
const MANIFEST_KINDS = [35128, 35129, 35130]

function getTagValue (tags, key) {
  if (!Array.isArray(tags)) return null
  const tag = tags.find(entry => Array.isArray(entry) && entry[0] === key)
  return tag ? tag.slice(1) : null
}

// Returns the first non-empty description without exposing temporary fallbacks.
function getAppDescription (...values) {
  return values
    .find(value => typeof value === 'string' && value.trim())
    ?.trim() || ''
}

function appAddress (app) {
  return `${app.kind}:${app.pubkey}:${app.dTag}`
}

function normalizeStoreRelay (value) {
  try {
    const normalized = normalizeRelayUrl(value)
    const url = new URL(normalized)
    const isDev = typeof IS_DEVELOPMENT !== 'undefined' && IS_DEVELOPMENT
    const isLocalHost = url.hostname === 'localhost' ||
      url.hostname === '127.0.0.1' ||
      url.hostname.endsWith('.localhost')
    if (isLocalHost && !isDev) return null
    if (url.protocol === 'ws:' && !(isLocalHost && isDev)) return null
    if (!isLocalHost && !isValidPublicRelayUrl(normalized)) return null
    return normalized
  } catch {
    return null
  }
}

function formatAccountLabel (label) {
  if (typeof label !== 'string' || !label) return ''
  return label
}

function shortAccountLabel (label) {
  const formatted = formatAccountLabel(label)
  if (formatted.length <= 20) return formatted
  if (label.startsWith('npub1') || label.startsWith('nprofile1') || /^[0-9a-f]{64}$/.test(label)) {
    return `${formatted.slice(0, 20)}…`
  }
  return formatted
}

// Lazy lists apps with optional `by` (author/curation), `is` (publisher or
// curation d tag) and `at` (explicit relay) sections.
f('nappsIndex', function () {
  const loc = useLocation()
  const filterBarOpen$ = useGlobalSignal('nappstore-filter-bar', false)
  const { showToast } = useToast()
  const userCuration = useUserCuration()
  const runtime = useMemo(() => ({
    by: createSectionController(),
    at: createSectionController(),
    discover: createSectionController(),
    byPaginator: null,
    atPaginator: null,
    discoverPaginator: null
  }))

  const store = useStore(() => ({
    apps$: [],
    isLoading$: false,
    hasMore$: true,
    profileCache$: {},
    includingSpam$: false,
    isFirstLoad$: true,
    pendingOpenAppId$: null,
    pendingOpenTimeoutId$: null,
    pendingProfileRetryPubkeys$: [],
    retriedProfilePubkeys$: [],
    profileRetryTimeoutId$: null,

    ...createFilterSectionStore({
      runtime,
      loc,
      showToast,
      normalizeRelay: normalizeStoreRelay,
      resolveUserReference,
      tryDecodeUserReference,
      getRelaysByPubkey,
      pickRelaysForPubkeys,
      nostrRelays,
      nappRelays
    }),

    showOpenFeedback (appId) {
      const existingTimeout = this.pendingOpenTimeoutId$()
      if (existingTimeout) {
        clearTimeout(existingTimeout)
      }
      this.pendingOpenAppId$(appId)
      const timeoutId = setTimeout(() => {
        this.pendingOpenAppId$(null)
        this.pendingOpenTimeoutId$(null)
      }, 3000)
      this.pendingOpenTimeoutId$(timeoutId)
    },

    updateAppById (appId, updater) {
      for (const key of ['apps$', 'byApps$', 'atApps$']) {
        this[key](list => list.map(app => app.id === appId ? updater(app) : app))
      }
    },

    // Streams unified manifest events from the relays in chronological K-way pages.
    async loadMoreApps () {
      if (this.isLoading$() || !this.hasMore$()) return
      const { token, signal } = runtime.discover.current()
      this.isLoading$(true)

      try {
        if (!runtime.discoverPaginator) {
          runtime.discoverPaginator = createMultiRelayPaginator({
            relays: nappRelays,
            pageSize: APPS_PER_PAGE
          })
        }

        let retryWithSpam = true
        while (retryWithSpam) {
          if (!runtime.discover.isCurrent(token)) return
          retryWithSpam = false

          const page = await runtime.discoverPaginator.nextPage({
            buildFilter: (until, limit) => {
              const filter = { kinds: [35128], until, limit }
              if (this.includingSpam$()) filter.search = 'is:spam'
              return filter
            },
            fetchGroup: (filter, groupRelays, opts) => fetchGroupedRelayEvents(
              nostrRelays,
              filter,
              groupRelays,
              { timeout: 20000, ...opts }
            ),
            getEventKey: event => {
              const dTagValue = getTagValue(event.tags, 'd')?.[0]
              return dTagValue ? `${event.pubkey}:${event.kind}:${dTagValue}` : null
            },
            signal,
            isCurrent: () => runtime.discover.isCurrent(token)
          })
          if (!page || !runtime.discover.isCurrent(token)) return

          const buildEntry = event => {
            const app = this.createAppFromManifestEvent(event)
            return app ? { app, event } : null
          }
          const newEntries = page.emitted.map(buildEntry).filter(Boolean)
          const upgradedEntries = page.upgraded.map(buildEntry).filter(Boolean)
          const pendingManifestEvents = [
            ...newEntries.map(entry => entry.event),
            ...upgradedEntries.map(entry => entry.event)
          ]

          if (newEntries.length > 0 || upgradedEntries.length > 0) {
            this.apps$(applyPageApps(
              this.apps$(),
              newEntries.map(entry => entry.app),
              upgradedEntries.map(entry => entry.app)
            ))
          }
          if (pendingManifestEvents.length > 0) {
            this.fetchMetadataAndProfiles(pendingManifestEvents)
          }

          if (!page.hasMore && !this.includingSpam$()) {
            this.includingSpam$(true)
            runtime.discoverPaginator.resetCursors()
            if (newEntries.length < APPS_PER_PAGE) {
              retryWithSpam = true
              continue
            }
          } else if (!page.hasMore) {
            this.hasMore$(false)
          }
        }
        this.isFirstLoad$(false)
      } catch (err) {
        if (!runtime.discover.isCurrent(token) || signal.aborted) return
        console.error('Failed to load apps:', err)
      } finally {
        if (runtime.discover.isCurrent(token)) this.isLoading$(false)
      }
    },

    // Builds a lightweight app object directly from a unified manifest.
    createAppFromManifestEvent (manifestEvent) {
      const dTagArray = getTagValue(manifestEvent.tags, 'd')
      if (!dTagArray?.[0]) return null
      const dTag = dTagArray[0]
      const bundleKind = MANIFEST_KINDS.includes(manifestEvent.kind)
        ? manifestEvent.kind
        : DEFAULT_MANIFEST_KIND

      const encodedApp = appEncode({
        dTag,
        pubkey: manifestEvent.pubkey,
        kind: bundleKind
      })
      const metadata = getManifestMetadata(manifestEvent)
      const icon = findMarkedManifestAsset(manifestEvent, 'icon')
      const description = getAppDescription(metadata.description, metadata.summary)

      return {
        id: encodedApp,
        dTag,
        pubkey: manifestEvent.pubkey,
        kind: bundleKind,
        name: metadata.name || dTag,
        description,
        descriptionResolutionPending: !description,
        iconFx: icon?.root || null,
        iconResolutionPending: true,
        uploadedAt: manifestEvent.created_at * 1000
      }
    },

    // Background task: resolves HTML/favicon fallbacks and fetches profiles.
    async fetchMetadataAndProfiles (manifestEvents) {
      const pendingAppIds = new Set(
        manifestEvents
          .map(manifestEvent => this.createAppFromManifestEvent(manifestEvent)?.id)
          .filter(Boolean)
      )
      try {
        const authorPubkeys = [...new Set(manifestEvents.map(e => e.pubkey))]
        const profilesPromise = this.loadProfiles(authorPubkeys)

        const iconCache = lru.ns('apps')
        const manifestsByAuthor = new Map()
        for (const manifestEvent of manifestEvents) {
          const events = manifestsByAuthor.get(manifestEvent.pubkey) || []
          events.push(manifestEvent)
          manifestsByAuthor.set(manifestEvent.pubkey, events)
        }

        await Promise.all([...manifestsByAuthor].map(async ([pubkey, authorEvents]) => {
          let relaysByAuthor
          let blossomServersByAuthor
          try {
            relaysByAuthor = await getRelaysByPubkey([pubkey])
            blossomServersByAuthor = await getBlossomServersByPubkey([pubkey], {
              _getRelaysByPubkey: async () => relaysByAuthor
            })
          } catch (err) {
            const logPrefixes = authorEvents
              .map(event => this.createAppFromManifestEvent(event)?.id)
              .filter(Boolean)
              .map(getAppIconLogPrefix)
              .join(' ')
            console.error(`${logPrefixes || getAppIconLogPrefix(null)} Failed to fetch app author services:`, err)
          }

          const relays = [...new Set([
            ...(relaysByAuthor?.[pubkey]?.write || []),
            ...nappRelays
          ])]
          const blossomServers = blossomServersByAuthor?.[pubkey] || []

          await Promise.all(authorEvents.map(async manifestEvent => {
            const app = this.createAppFromManifestEvent(manifestEvent)
            if (!app) return
            const cacheKey = `appById_${app.id}_icon`
            let metadata
            try {
              metadata = await fetchAppMetadata(manifestEvent, relays, {
                blossomServers,
                cachedIcon: iconCache.getItem(cacheKey),
                skipHtml: true,
                appId: app.id
              })
              if (metadata.icon) iconCache.setItem(cacheKey, metadata.icon)
              const needsHtml = needsHtmlMetadataFallback(metadata)

              this.updateAppById(app.id, current => {
                const description = getAppDescription(metadata.description, current.description)
                return {
                  ...current,
                  name: metadata.name || current.name,
                  description,
                  descriptionResolutionPending: !description && needsHtml,
                  iconFx: metadata.icon?.fx || current.iconFx,
                  iconResolutionPending: needsHtml
                }
              })

              if (needsHtml) {
                metadata = await fetchAppMetadata(manifestEvent, relays, {
                  blossomServers,
                  cachedIcon: metadata.icon,
                  appId: app.id
                })
                if (metadata.icon) iconCache.setItem(cacheKey, metadata.icon)
              }
            } catch (err) {
              console.error(`${getAppIconLogPrefix(app.id)} Failed to fetch app metadata:`, err)
            } finally {
              this.updateAppById(app.id, current => {
                const description = getAppDescription(metadata?.description, current.description)
                return {
                  ...current,
                  name: metadata?.name || current.name,
                  description,
                  descriptionResolutionPending: false,
                  iconFx: metadata?.icon?.fx || current.iconFx,
                  iconResolutionPending: false
                }
              })
            }
          }))
        }))
        await profilesPromise
      } catch (err) {
        console.error('Failed to fetch app metadata and profiles:', err)
      } finally {
        for (const appId of pendingAppIds) {
          this.updateAppById(appId, app => {
            if (!app.iconResolutionPending && !app.descriptionResolutionPending) return app
            return {
              ...app,
              descriptionResolutionPending: false,
              iconResolutionPending: false
            }
          })
        }
      }
    },

    scheduleProfileRetry (pubkeys) {
      const alreadyRetried = new Set(this.retriedProfilePubkeys$())
      const queued = new Set(this.pendingProfileRetryPubkeys$())
      for (const pubkey of pubkeys) {
        if (!alreadyRetried.has(pubkey)) queued.add(pubkey)
      }
      this.pendingProfileRetryPubkeys$([...queued])
      if (!queued.size || this.profileRetryTimeoutId$()) return

      const timeoutId = setTimeout(() => {
        this.profileRetryTimeoutId$(null)
        const pending = this.pendingProfileRetryPubkeys$()
        this.pendingProfileRetryPubkeys$([])
        this.retriedProfilePubkeys$([...new Set([
          ...this.retriedProfilePubkeys$(),
          ...pending
        ])])
        this.loadProfiles(pending, { retryGenerated: true })
      }, PROFILE_RETRY_DELAY_MS)
      this.profileRetryTimeoutId$(timeoutId)
    },

    async loadProfiles (pubkeys, { retryGenerated = false } = {}) {
      const profileCache = this.profileCache$()
      const uniquePubkeys = [...new Set(pubkeys)].filter(
        pk => !Object.prototype.hasOwnProperty.call(profileCache, pk) ||
          (retryGenerated && profileCache[pk]?.meta?.generatedName)
      )
      if (uniquePubkeys.length === 0) return

      try {
        const results = await getProfiles(uniquePubkeys)
        this.profileCache$(current => ({ ...current, ...results }))
        if (!retryGenerated) {
          this.scheduleProfileRetry(uniquePubkeys.filter(
            pubkey => results[pubkey]?.meta?.generatedName
          ))
        }
      } catch (err) {
        console.error('Failed to load profiles:', err)
        this.profileCache$(current => {
          const next = { ...current }
          for (const pubkey of uniquePubkeys) {
            if (!Object.prototype.hasOwnProperty.call(next, pubkey)) {
              next[pubkey] = {
                name: '',
                meta: { events: [], generatedName: true, loadFailed: true }
              }
            }
          }
          return next
        })
        if (!retryGenerated) this.scheduleProfileRetry(uniquePubkeys)
      }
    },

    handleOpenApp (app) {
      this.showOpenFeedback(app.id)
      const encodedApp = appEncode({
        dTag: app.dTag,
        pubkey: app.pubkey,
        kind: app.kind
      })
      window.open(getAppLauncherUrl(encodedApp), '_blank')
    },

    async copyAppUrl (app) {
      const profile = this.profileCache$()[app.pubkey] || null
      const url = getAppLauncherUrlForApp({
        dTag: app.dTag,
        pubkey: app.pubkey,
        kind: app.kind,
        nip05: profile?.nip05 || null
      })
      try {
        await navigator.clipboard.writeText(url)
        showToast('URL copied to clipboard!', 'success')
      } catch {
        showToast('Could not copy URL', 'error')
      }
    },

    async toggleStar (app) {
      await userCuration.load()
      if (!userCuration.userPubkey$()) {
        showToast('Sign in to star apps', 'info')
        return
      }
      try {
        await userCuration.toggleStar(appAddress(app))
      } catch {
        showToast('Failed to update starred apps', 'error')
      }
    },

    shareSection (kind) {
      const by = kind === 'by' ? this.byAuthors$().map(author => author.label) : []
      const as = kind === 'by' ? this.asFilters$() : []
      const is = kind === 'by' ? this.isFilters$() : []
      const no = kind === 'by' ? this.noFilters$() : []
      const at = kind === 'at' ? this.atRelays$() : []
      this.shareUrl(getStoreShareUrl({ by, as, is, no, at }))
    },

    openCurationSet (group) {
      if (!group?.dTag || !group.authorPubkey) return
      const naddr = naddrEncode({
        identifier: group.dTag,
        pubkey: group.authorPubkey,
        kind: SITE_CURATION_SET,
        relays: group.authorRelays || []
      })
      loc.pushState(null, '', `/${naddr}`)
    },

    async shareUrl (url) {
      const shareData = { title: '44billion apps', url }
      if (typeof navigator.share === 'function') {
        try {
          await navigator.share(shareData)
          return
        } catch (err) {
          if (err?.name === 'AbortError') return
        }
      }
      try {
        await navigator.clipboard.writeText(url)
        showToast('Link copied to clipboard!', 'success')
      } catch {
        showToast('Could not copy link', 'error')
      }
    }
  }))

  // Intersection observers for infinite scroll on each section.
  const observerTarget$ = useSignal(null)
  const byObserverTarget$ = useSignal(null)
  const atObserverTarget$ = useSignal(null)
  const authorInputRef$ = useSignal(null)
  const relayInputRef$ = useSignal(null)

  const observeTarget = useCallback((target$, loadMore) => {
    useTask(({ track }) => {
      const target = track(target$)
      if (!target) return
      const observer = new IntersectionObserver(
        (entries) => {
          if (entries[0].isIntersecting) loadMore()
        },
        { threshold: 0.1 }
      )
      observer.observe(target)
      return () => observer.disconnect()
    })
  })
  observeTarget(observerTarget$, () => {
    if (!store.isLoading$() && store.hasMore$()) store.loadMoreApps()
  })
  observeTarget(byObserverTarget$, () => {
    if (!store.byIsLoading$() && store.byHasMore$()) store.loadMoreByApps()
  })
  observeTarget(atObserverTarget$, () => {
    if (!store.atIsLoading$() && store.atHasMore$()) store.loadMoreAtApps()
  })

  // Keep sections in sync with the shareable query string.
  useTask(({ track }) => {
    const route = track(() => loc.route$())
    store.syncFromQuery(new URLSearchParams(route.url.search))
  })

  // Load the current user's starred curation set once.
  useTask(async () => {
    await userCuration.load()
  })

  useTask(() => {
    return () => {
      runtime.by.dispose()
      runtime.at.dispose()
      runtime.discover.dispose()
      const timeoutId = store.pendingOpenTimeoutId$()
      if (timeoutId) clearTimeout(timeoutId)
      const profileRetryTimeoutId = store.profileRetryTimeoutId$()
      if (profileRetryTimeoutId) clearTimeout(profileRetryTimeoutId)
    }
  })

  const apps = store.apps$()
  const filterBarOpen = filterBarOpen$()
  const isLoading = store.isLoading$()
  const hasMore = store.hasMore$()
  const profileCache = store.profileCache$()
  const byAuthors = store.byAuthors$()
  const byApps = store.byApps$()
  const byIsLoading = store.byIsLoading$()
  const byHasMore = store.byHasMore$()
  const atRelays = store.atRelays$()
  const atApps = store.atApps$()
  const atIsLoading = store.atIsLoading$()
  const atHasMore = store.atHasMore$()
  const isFilters = store.isFilters$()
  const asFilters = store.asFilters$()
  const noFilters = store.noFilters$()
  const {
    publisherActive,
    isPillState,
    splitMode
  } = getByFilterMode({
    as: asFilters,
    is: isFilters,
    no: noFilters
  })
  const isPillLabel = isPillState === 'starred'
    ? 'Starred'
    : (isPillState === 'all' ? 'All Lists' : 'No Lists')
  const starredActive = isPillState !== 'none'
  const curationGroups = store.curationGroups$()
  const curatedApps = byApps.filter(app => app.source === 'curated')
  const publisherApps = splitMode
    ? byApps.filter(app => app.source === 'publisher')
    : byApps
  const bySectionReady = store.byResolving$()
    ? false
    : (byAuthors.length > 0 ? !store.byIsLoading$() : true)
  const atSectionReady = atRelays.length > 0 ? !store.atIsLoading$() : true
  const defaultReady = bySectionReady && atSectionReady

  const renderSpinner = useCallback((isFirst) => this.h`
    <div style=${{
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      padding: '40px 20px',
      gap: '16px'
    }}>
      <div style=${{
        width: '40px',
        height: '40px',
        border: '3px solid ' + cssVars.colors.bg2,
        borderTop: '3px solid ' + cssVars.colors.bgSelected,
        borderRadius: '50%',
        animation: 'spin 1s linear infinite'
      }} />
      <div style=${{ fontSize: '14px', color: cssVars.colors.fg2 }}>
        ${isFirst ? 'Loading apps...' : 'Loading more apps...'}
      </div>
    </div>
    <style>
      @keyframes spin {
        0% { transform: rotate(0deg); }
        100% { transform: rotate(360deg); }
      }
    </style>
  `)

  const renderList = useCallback((listId, listApps, listIsLoading, listHasMore, target$, emptyText) => {
    const currentProfileCache = store.profileCache$()
    const currentStarredAddresses = userCuration.starredAddresses$()
    const currentHasUser = Boolean(userCuration.userPubkey$())
    const currentPendingOpenAppId = store.pendingOpenAppId$()
    return this.h`
      <div class="nappstore-list-anchor" style="display: contents"></div>
      ${
        listApps.length === 0 && !listIsLoading && !listHasMore
          ? [this.h`
              <div style=${{
                display: 'flex',
                justifyContent: 'center',
                padding: '60px 20px',
                color: cssVars.colors.fg2,
                fontSize: '14px'
              }}>
                ${emptyText}
              </div>
            `]
          : listApps.map(app => this.h({ key: `${listId}:${app.id}` })`
              <f-to-signals
                props=${{
                  from: ['app', 'profile', 'isStarred', 'hasUser', 'isPendingOpen'],
                  app,
                  profile: Object.prototype.hasOwnProperty.call(currentProfileCache, app.pubkey)
                    ? currentProfileCache[app.pubkey]
                    : null,
                  isStarred: currentStarredAddresses.includes(appAddress(app)),
                  hasUser: currentHasUser,
                  isPendingOpen: currentPendingOpenAppId === app.id,
                  onOpen: () => store.handleOpenApp(app),
                  onToggleStar: () => store.toggleStar(app),
                  onCopyUrl: () => store.copyAppUrl(app),
                  render: ({ h, props }) => h`
                    <app-list-item
                      props=${{
                        app$: props.app$,
                        profile$: props.profile$,
                        isStarred$: props.isStarred$,
                        hasUser$: props.hasUser$,
                        isPendingOpen$: props.isPendingOpen$,
                        onOpen: props.onOpen,
                        onToggleStar: props.onToggleStar,
                        onCopyUrl: props.onCopyUrl
                      }}
                    />
                  `
                }}
              />
            `)
      }
      ${listIsLoading ? renderSpinner(listApps.length === 0) : ''}
      ${
        listHasMore
          ? [this.h`
              <div
                ref=${target$}
                style=${{ height: '20px', visibility: 'hidden' }}
              />
            `]
          : []
      }
    `
  })

  const shareIcon = useCallback(() => this.h`
    <icon-share props=${{ size: '18px' }} />
  `)

  const sectionHeader = useCallback((title, onShare, { marginTop = '0' } = {}) => this.h`
    <div style=${{
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '12px',
      marginTop,
      paddingBottom: '5px'
    }}>
      <div style=${{
        fontSize: '21px',
        fontWeight: 'bold',
        color: cssVars.colors.fg
      }}>
        ${title}
      </div>
      <button
        title='Share section'
        onclick=${onShare}
        style=${{
          cursor: 'pointer',
          border: '1px solid ' + cssVars.colors.bg2,
          backgroundColor: cssVars.colors.bgSelected2,
          color: cssVars.colors.fg,
          borderRadius: '50%',
          width: '32px',
          height: '32px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          flexShrink: 0
        }}
      >
        ${shareIcon()}
      </button>
    </div>
  `)

  const byTitle = byAuthors
    .map(author => profileCache[author.pubkey]?.name || shortAccountLabel(author.label))
    .join(', ')
  const bySectionVisible = byAuthors.length > 0 || store.byResolving$()
  const atSectionVisible = atRelays.length > 0
  const hasFilteredSections = bySectionVisible || atSectionVisible

  return this.h`
    <div style=${{
      display: 'flex',
      flexDirection: 'column',
      gap: '12px',
      padding: '20px',
      maxWidth: '900px',
      margin: '0 auto'
    }}>
      <style>
        @keyframes feedbackPulse {
          0% { opacity: 0.2; }
          50% { opacity: 0.5; }
          100% { opacity: 0.2; }
        }
        @keyframes metadataTextPulse {
          0% { opacity: 0.35; }
          50% { opacity: 0.7; }
          100% { opacity: 0.35; }
        }
        .nappstore-curation-card {
          flex: 1 1 100%;
        }
        .nappstore-filter-bar {
          display: flex;
        }
        .nappstore-filter-pill {
          max-width: 100%;
        }
        .nappstore-filter-bar-icon {
          flex-shrink: 0;
        }
        .nappstore-filter-input {
          flex: 0 1 180px;
        }
        .nappstore-filter-pill-label {
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          flex: 0 1 auto;
        }
        .nappstore-filter-pill-remove {
          flex-shrink: 0;
          display: inline-flex;
          align-items: center;
        }
        @media (min-width: 719px) {
          .nappstore-curation-card {
            flex: 1 1 calc(50% - 6px);
          }
          .nappstore-filter-pill {
            max-width: 260px;
          }
        }
        @media (max-width: 718px) {
          .nappstore-filter-bar {
            display: none;
          }
          .nappstore-filter-bar.open {
            display: flex;
          }
          .nappstore-filter-bar-icon {
            display: none;
          }
          .nappstore-filter-input {
            flex: 1 1 0;
          }
        }
      </style>

      <!-- Filter bar -->
      <div
        class=${filterBarOpen ? 'nappstore-filter-bar open' : 'nappstore-filter-bar'}
        style=${{
          flexWrap: 'wrap',
          gap: '8px',
          alignItems: 'center',
          padding: '10px 12px',
          backgroundColor: cssVars.colors.bg2,
          borderRadius: '12px'
        }}
      >
        <icon-filter
          props=${{
            class: 'nappstore-filter-bar-icon',
            size: '16px',
            color: cssVars.colors.fg3,
            style: 'svg { flex-shrink: 0; }'
          }}
        />
        ${
          byAuthors.length > 0
            ? this.h`
                <button
                  onclick=${() => store.cycleIs()}
                  style=${{
                    cursor: 'pointer',
                    border: '1px solid ' + cssVars.colors.bg2,
                    borderRadius: '16px',
                    padding: '6px 14px',
                    fontSize: '13px',
                    fontWeight: '600',
                    backgroundColor: starredActive
                      ? cssVars.colors.bgSelected
                      : cssVars.colors.bgSelected2,
                    color: starredActive
                      ? cssVars.colors.fgOnAccent
                      : cssVars.colors.fg
                  }}
                >
                  ${isPillLabel}
                </button>
                <button
                  onclick=${() => store.toggleAs('publisher')}
                  style=${{
                    cursor: 'pointer',
                    border: '1px solid ' + cssVars.colors.bg2,
                    borderRadius: '16px',
                    padding: '6px 14px',
                    fontSize: '13px',
                    fontWeight: '600',
                    backgroundColor: publisherActive
                      ? cssVars.colors.bgSelected
                      : cssVars.colors.bgSelected2,
                    color: publisherActive
                      ? cssVars.colors.fgOnAccent
                      : cssVars.colors.fg
                  }}
                >
                  Publisher
                </button>
              `
            : ''
        }
        ${
          byAuthors.map(author => this.h`
            <button
              class='nappstore-filter-pill'
              onclick=${() => store.removeAuthor(author.pubkey)}
              title='Remove author'
              style=${{
                cursor: 'pointer',
                border: '1px solid ' + cssVars.colors.bg2,
                borderRadius: '16px',
                padding: '6px 10px',
                fontSize: '13px',
                backgroundColor: cssVars.colors.bgSelected2,
                color: cssVars.colors.fg,
                display: 'flex',
                alignItems: 'center',
                gap: '6px'
              }}
            >
              <span class='nappstore-filter-pill-label'>${formatAccountLabel(author.label)}</span>
              <span class='nappstore-filter-pill-remove'>
                <icon-x props=${{ size: '12px' }} />
              </span>
            </button>
          `)
        }
        ${
          atRelays.map(relay => this.h`
            <button
              class='nappstore-filter-pill'
              onclick=${() => store.removeRelay(relay)}
              title='Remove relay'
              style=${{
                cursor: 'pointer',
                border: '1px solid ' + cssVars.colors.bg2,
                borderRadius: '16px',
                padding: '6px 10px',
                fontSize: '13px',
                backgroundColor: cssVars.colors.bgSelected2,
                color: cssVars.colors.fg,
                display: 'flex',
                alignItems: 'center',
                gap: '6px'
              }}
            >
              <span class='nappstore-filter-pill-label'>${relay}</span>
              <span class='nappstore-filter-pill-remove'>
                <icon-x props=${{ size: '14px' }} />
              </span>
            </button>
          `)
        }
        <input
          class='nappstore-filter-input'
          ref=${authorInputRef$}
          placeholder='Add Author'
          onkeydown=${(e) => {
            if (e.key === 'Enter') {
              store.addAuthor(e.currentTarget.value)
              e.currentTarget.value = ''
            }
          }}
          onblur=${(e) => {
            if (e.currentTarget.value.trim()) {
              store.addAuthor(e.currentTarget.value)
              e.currentTarget.value = ''
            }
          }}
          style=${{
            border: '1px solid ' + cssVars.colors.bg2,
            borderRadius: '16px',
            padding: '6px 14px',
            fontSize: '13px',
            backgroundColor: cssVars.colors.bg,
            color: cssVars.colors.fg,
            minWidth: '120px'
          }}
        />
        <input
          class='nappstore-filter-input'
          ref=${relayInputRef$}
          placeholder='Add Relay'
          onkeydown=${(e) => {
            if (e.key === 'Enter') {
              store.addRelay(e.currentTarget.value)
              e.currentTarget.value = ''
            }
          }}
          onblur=${(e) => {
            if (e.currentTarget.value.trim()) {
              store.addRelay(e.currentTarget.value)
              e.currentTarget.value = ''
            }
          }}
          style=${{
            border: '1px solid ' + cssVars.colors.bg2,
            borderRadius: '16px',
            padding: '6px 14px',
            fontSize: '13px',
            backgroundColor: cssVars.colors.bg,
            color: cssVars.colors.fg,
            minWidth: '120px'
          }}
        />
      </div>

      <!-- Recommended by -->
      ${
        bySectionVisible
          ? this.h`
              ${sectionHeader(`Apps recommended by ${byTitle || '…'}`, () => store.shareSection('by'))}
              ${
                splitMode
                  ? this.h`
                      ${
                        curationGroups.length
                          ? this.h`
                              <div style=${{ display: 'flex', flexWrap: 'wrap', gap: '12px' }}>
                                ${
                                  curationGroups.map(group => {
                                    const authorProfile = group.authorPubkey
                                      ? profileCache[group.authorPubkey] || null
                                      : null
                                    const authorPending = Boolean(group.authorPubkey) && !authorProfile
                                    const publishedAuthorName = authorProfile?.meta?.generatedName
                                      ? ''
                                      : [authorProfile?.name, authorProfile?.display_name]
                                          .find(name => typeof name === 'string' && name.trim())
                                          ?.trim() || ''
                                    return this.h({ key: group.dTag })`
                                      <f-to-signals
                                        props=${{
                                          from: ['group', 'apps', 'author'],
                                          group,
                                          apps: curatedApps,
                                          author: {
                                            pubkey: group.authorPubkey,
                                            name: publishedAuthorName,
                                            pending: authorPending
                                          },
                                          onOpenApp: (app) => store.handleOpenApp(app),
                                          onOpenCard: (g) => store.openCurationSet(g),
                                          render: ({ h, props }) => h`
                                            <curation-set-card
                                              props=${{
                                                group$: props.group$,
                                                apps$: props.apps$,
                                                author$: props.author$,
                                                onOpenApp: props.onOpenApp,
                                                onOpenCard: props.onOpenCard
                                              }}
                                            />
                                          `
                                        }}
                                      />
                                    `
                                  })
                                }
                              </div>
                            `
                          : (byIsLoading || store.byResolving$() ? renderSpinner(true) : '')
                      }
                      <div style=${{
                        fontSize: '17px',
                        fontWeight: 'bold',
                        color: cssVars.colors.fg2,
                        paddingTop: '8px'
                      }}>
                        Published by ${byTitle}
                      </div>
                      ${renderList(
                        'by-publisher',
                        publisherApps,
                        byIsLoading || store.byResolving$(),
                        byHasMore,
                        byObserverTarget$,
                        'No apps found'
                      )}
                    `
                  : renderList(
                      'by',
                      byApps,
                      byIsLoading || store.byResolving$(),
                      byHasMore,
                      byObserverTarget$,
                      'No recommended apps found'
                    )
              }
            `
          : ''
      }

      <!-- Selected relays -->
      ${
        atSectionVisible
          ? this.h`
              ${sectionHeader(
                'Apps from selected relays',
                () => store.shareSection('at'),
                { marginTop: bySectionVisible ? '32px' : '0' }
              )}
              ${renderList('at', atApps, atIsLoading, atHasMore, atObserverTarget$, 'No apps found on these relays')}
            `
          : ''
      }

      <!-- Default Discover -->
      <div style=${{
        fontSize: '21px',
        fontWeight: 'bold',
        color: cssVars.colors.fg,
        marginTop: hasFilteredSections ? '48px' : '0',
        paddingBottom: '5px'
      }}>
        Discover Apps
      </div>
      ${
        defaultReady
          ? renderList('discover', apps, isLoading, hasMore, observerTarget$, 'No apps found')
          : ''
      }
    </div>
  `
})
