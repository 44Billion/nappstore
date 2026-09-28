import { isValidEvent } from 'libp2r2p/event'

const stored = new Map()
const attempts = []
const manifestKinds = new Set([35128, 35129, 35130])

// Only relay sockets are controlled; the UI, uploader, signer and storage are real.
window.uploadTest = { attempts, events: [], rejectManifest: false, partialReplication: false, acceptedRelay: null }

// Apply the same filters a relay uses when serving existing chunks and manifests.
function matches (event, filter) {
  return (!filter.kinds || filter.kinds.includes(event.kind)) &&
    (!filter.authors || filter.authors.includes(event.pubkey)) &&
    (!filter.ids || filter.ids.includes(event.id)) &&
    (filter.since == null || event.created_at >= filter.since) &&
    (filter.until == null || event.created_at <= filter.until) &&
    Object.entries(filter).filter(([key]) => key.startsWith('#')).every(([key, values]) =>
      event.tags.some(tag => tag[0] === key.slice(1) && values.includes(tag[1])))
}

// Implements NIP-01 at the socket boundary without replacing publication logic.
class UploadRelaySocket {
  constructor (url) {
    this.url = url.replace(/\/$/, '')
    this.readyState = 0
    if (!stored.has(this.url)) stored.set(this.url, new Map())
    queueMicrotask(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.() } })
  }

  // Deliver asynchronously as native WebSockets do.
  receive (frame) {
    queueMicrotask(() => { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(frame) }) })
  }

  send (raw) {
    const [op, value, ...filters] = JSON.parse(raw)
    if (op === 'REQ') {
      for (const event of stored.get(this.url).values()) {
        if (filters.some(filter => matches(event, filter))) this.receive(['EVENT', value, event])
      }
      this.receive(['EOSE', value])
    } else if (op === 'EVENT') {
      const event = value
      const valid = isValidEvent(event)
      window.uploadTest.acceptedRelay ??= this.url
      const accepted = valid && !(window.uploadTest.rejectManifest && manifestKinds.has(event.kind)) &&
        !(window.uploadTest.partialReplication && this.url !== window.uploadTest.acceptedRelay)
      attempts.push({ relay: this.url, kind: event.kind, eventId: event.id, valid, accepted })
      if (accepted) {
        stored.get(this.url).set(event.id, event)
        if (!window.uploadTest.events.some(value => value.id === event.id)) window.uploadTest.events.push(event)
      }
      this.receive(['OK', event.id, accepted, accepted ? '' : 'blocked: controlled test rejection'])
    } else if (op === 'COUNT') this.receive(['COUNT', value, { count: 0 }])
  }

  close () {
    if (this.readyState === 3) return
    this.readyState = 3
    queueMicrotask(() => this.onclose?.({ code: 1000, reason: '', wasClean: true }))
  }
}

globalThis.WebSocket = UploadRelaySocket
