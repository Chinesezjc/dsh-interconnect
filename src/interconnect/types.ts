/**
 * Wire contracts for `dsh-interconnect`.
 * The transport is one WebSocket link per peer; this module defines only the
 * business payloads that ride inside link frames.
 * @module dsh-interconnect
 */


/**
 * How one inbound message reaches the target agent's inbox. Each value names an
 * existing `Agent` method, which is exactly the pair `(inbox target, wakeup)`:
 * - `followup` — `next-turn` + wake: the message becomes its own turn, queued
 *   behind whatever the agent is currently doing.
 * - `steer` — requests `next-step` + wake. If the current activity was canceled
 *   but has not finished, the host queues the message for the next turn.
 * - `inject` — `next-step`, no wake: seeds model-facing context without waking
 *   an idle agent, so it can sit unread until something else wakes it.
 */
export type DeliveryMode = 'followup' | 'steer' | 'inject'

/**
 * Self-reported identity of the peer that sent a message, carried for reply
 * attribution and echoed `sessionId` of the sending instance. Address-free on
 * purpose: every delivery goes over an already-established WebSocket link, so
 * the receiver addresses a `reply` by recalling the sender's `instanceId` and
 * using its OWN outbound link to that instance — no origin crosses the wire.
 * Both fields are sender-supplied and self-reported; the receiver stores them
 * only to address a `reply`, never as an auth or routing authority (the shared
 * secret still authenticates the connection itself).
 */
export interface SenderIdentity {
  /** The sender's self-reported instance id (diagnostic, as in `ping`). */
  readonly instanceId: string
  /** Session id on the sender's instance to which a `reply` is addressed. */
  readonly sessionId: string
}

/**
 * Business payload for the `send` endpoint: deliver one text message to one
 * live session of the receiving instance.
 */
export interface SendPayload {
  /** Target session id on the receiving instance. */
  readonly sessionId: string
  /** Message text delivered to the peer session's inbox. */
  readonly text: string
  /**
   * The sender's identity, so the receiver can attribute the message and
   * address a reply back. Optional for backward compatibility: a peer running
   * an older version omits it, and the receiver simply has nothing to reply to.
   */
  readonly sender?: SenderIdentity
  /**
   * Per-message override of the receiver's configured delivery mode. Urgency is
   * a property of one message, not of the link, so a sender may ask to cut into
   * a running turn. Absent leaves the receiver's configured default in force.
   */
  readonly delivery?: DeliveryMode
  /**
   * Ask the receiver to wake a persisted session that has no live agent.
   *
   * Opt-in, and deliberately not the default: delivery to a woken session runs
   * a real agent turn — a billed model call whose assembly carries that
   * session's full toolset — inside a conversation its owner is not watching
   * and cannot interrupt. That is categorically more than nudging an already
   * open session, so the sender must ask for it explicitly. The receiver can
   * still refuse via `Config.allowResume`, because the cost lands on its
   * machine.
   */
  readonly resume?: boolean
}

/**
 * Why a `send` did not deliver. `delivered: false` alone cannot be acted on,
 * because the causes need different responses:
 * - `session-not-live` — the receiver answered; that session has no live
 *   agent. Retrying the same id is futile until it is opened, so the caller
 *   should list live sessions and pick another target.
 * - `unreachable` — no usable answer from the receiver (transport failure, or
 *   auth rejected). The target may well be fine, so retrying can succeed.
 * - `resume-refused` — the sender asked to wake a persisted session and this
 *   receiver does not allow it. Retrying with `resume` set changes nothing.
 * - `resume-failed` — waking was allowed and attempted but did not yield a live
 *   agent (no persisted session under that id, or the wake itself failed). A
 *   session another owner holds is reported as `session-owned-by-subagent`
 *   instead.
 * - `session-owned-by-subagent` — the session is reserved to subagent routing,
 *   so its parent agent owns delivery. Injecting here would race that parent;
 *   the sender must reach the child through its parent instead.
 * - `message-too-large` — over a writable link, the encoded frame for this
 *   message exceeds the link's frame cap (1 MiB), so nothing was written and the
 *   peer link stayed up. Retrying the same text cannot succeed; it has to be
 *   shortened. A message that fails the earlier route checks reports
 *   `peer-not-configured` or `unreachable` instead, because those precede this
 *   one.
 * - `peer-not-configured` — this instance configures no route for that
 *   `instanceId`, so no link to it exists and none can be dialed. Retrying can
 *   never succeed; the peer has to be added to {@link Config.peers}, which
 *   applies when the service is re-activated (the `dsh` launcher's HMR row does
 *   that on its own). {@link PeerStatus} rows show which ids this instance does
 *   configure.
 * - `no-sender-known` — a `reply` was addressed to a local session that never
 *   recorded a sender, either because that session did not receive a message
 *   through this service or the incoming message carried no `sender` identity
 *   (an older peer omitted it). A caller with no executing session reports it
 *   too: there is no local session whose sender could be recalled.
 *
 * `message-too-large`, `peer-not-configured`, and `no-sender-known` are produced
 * locally and never cross the wire: `msgResultSchema` admits only the reasons a
 * receiver can answer with, so a caller sees them only from this instance's own
 * service.
 */
export type SendFailure = 'session-not-live' | 'unreachable' | 'resume-refused' | 'resume-failed' | 'session-owned-by-subagent' | 'message-too-large' | 'peer-not-configured' | 'no-sender-known'

/**
 * Business result of a `send` endpoint call: either the receiver accepted the
 * message, optionally reporting a delivery mode, or delivery failed with a reason. The
 * `delivered` discriminant is the same one the wire result schema carries, so a
 * failure never also reports a delivery mode.
 */
export type SendResult =
  | {
    /** True when the target session is live on the receiving instance and the message was delivered. */
    readonly delivered: true
    /** Echoed receiver instance id (diagnostic; never trusted for routing). */
    readonly instance: string
    /**
     * Mode reported by the receiver. Immediately after `steer`, a receiver
     * that finds the submitted message ID in `nextTurn` reports `followup`.
     * The message is already queued; callers must not retry it. Older receivers
     * may report `steer` for the same placement.
     */
    readonly delivery?: DeliveryMode
  }
  | {
    /** False when the target session was not reached. */
    readonly delivered: false
    /** Echoed receiver instance id (diagnostic; never trusted for routing). */
    readonly instance: string
    /**
     * Why delivery failed, so a caller can distinguish "wrong target" from
     * "receiver unreachable" instead of guessing from a bare boolean.
     */
    readonly reason: SendFailure
  }

/** Business result of a `ping` endpoint call. */
export interface PingResult {
  /** Always true for an authenticated, live receiver. */
  readonly pong: true
  /** The receiving instance's self-reported id. */
  readonly instance: string
}

/**
 * One live session on the receiving instance. Only live agents appear: `send`
 * can reach exactly these, so the listing is the set of valid `sessionId`
 * values rather than a directory of everything ever persisted.
 */
export interface InterconnectSessionSummary {
  /** The session id to pass back as `SendPayload.sessionId`. */
  readonly sessionId: string
  /**
   * The session's title when the receiver could supply one. Absent when the
   * projection is missing, the session has no title yet, or the title did not
   * fit the answer's size bound, so an absent title says nothing about whether
   * that session is titled.
   */
  readonly title?: string
  /** The agent's current status, so a sender can prefer an idle target. */
  readonly status?: string
}

/** Business result of a `list` call. */
export interface ListResult {
  /**
   * Live sessions in registration order. The answer is truncated at 100 rows or
   * when its serialized rows reach the link's frame bound, whichever comes
   * first, so a truncated answer is a prefix of this order rather than a
   * complete set.
   */
  readonly sessions: readonly InterconnectSessionSummary[]
  /** Echoed receiver instance id (diagnostic; never trusted for routing). */
  readonly instance: string
}

/** Outbound delivery request: which peer instance plus a `send` business payload. */
export interface SendRequest {
  /**
   * The peer instance to deliver to, as configured under {@link Config.peers}.
   * The origin used to reach it comes from that instance's own link.
   */
  readonly instanceId: string
  readonly sessionId: string
  readonly text: string
  /**
   * This sender's identity, forwarded so the receiver can attribute the
   * message and address a reply back.
   */
  readonly sender?: SenderIdentity
  /** Per-message delivery override forwarded to the receiver. */
  readonly delivery?: DeliveryMode
  /** Ask the receiver to wake a persisted session; see {@link SendPayload.resume}. */
  readonly resume?: boolean
}


/** Outbound reply request: which local session is replying, plus the text. */
export interface ReplyRequest {
  /** Local session id that received the message being replied to. */
  readonly sessionId: string
  readonly text: string
  /** Per-message delivery override forwarded to the recalled sender. */
  readonly delivery?: DeliveryMode
  /** Ask the recalled sender's receiver to wake a persisted session. */
  readonly resume?: boolean
}

/**
 * One serializable lifecycle fact pushed from an emitting instance to its
 * peers. `kind` discriminates the union; the remaining fields are the compact
 * facts extractable from the source event without serializing live objects.
 */
export type EventNotification =
  | { readonly kind: 'agent/created'; readonly sessionId: string }
  | { readonly kind: 'agent/disposed'; readonly sessionId: string }
  | { readonly kind: 'agent/status'; readonly sessionId: string; readonly status: 'idle' | 'running' }
  | { readonly kind: 'session/created'; readonly sessionId: string; readonly parentSessionId?: string }
  | { readonly kind: 'session/disposed'; readonly sessionId: string }
  | { readonly kind: 'subagent/end'; readonly provider: string; readonly childSessionId: string; readonly stopReason: string }

/**
 * Wire payload for the `event` endpoint: the pushed fact plus the emitting
 * instance's self-reported id, so a many-upstream receiver can attribute it.
 */
export interface EventPayload {
  /** Emitting instance's self-reported id. */
  readonly sender: string
  /** The serialized lifecycle fact. */
  readonly notification: EventNotification
}

/**
 * One text frame exchanged over a persistent WebSocket peer link. `hello`
 * opens a link with the dialing side's identity; `event` pushes one
 * notification in either direction; `msg`/`msg-result` carry a
 * request/response message delivery over the same long-lived link (correlated
 * by `reqId`). Native ws ping/pong carries the heartbeat, so no application
 * keepalive frame exists.
 */
export type LinkFrame =
  | { readonly type: 'hello'; readonly sender: string }
  | { readonly type: 'event'; readonly notification: EventNotification }
  | { readonly type: 'msg'; readonly reqId: string; readonly message: LinkMessage }
  | { readonly type: 'msg-result'; readonly reqId: string; readonly result: SendResult }
  | { readonly type: 'query'; readonly reqId: string; readonly query: QueryMessage }
  | { readonly type: 'query-result'; readonly reqId: string; readonly result: unknown }

/**
 * A request/response query carried by `query`/`query-result` frames over the
 * persistent link. `ping` answers the peer's identity, `list` answers the
 * peer's live session rows, and `event` pushes one lifecycle notification from
 * a peer that delivers events as queries; this instance pushes its own events
 * as `event` frames, so the `event` query is accepted only for peers that use
 * it.
 */
export type QueryMessage =
  | { readonly kind: 'ping' }
  | { readonly kind: 'list' }
  | { readonly kind: 'event'; readonly notification: EventNotification }

/**
 * The message-shaped business payload carried by a `msg` link frame. `kind`
 * is always `send`: a reply originates locally (the tool calls `reply()`,
 * which sends a regular `send` frame to the recalled sender), so the wire
 * carries no `reply` variant to relay.
 */
export type LinkMessage = {
  readonly kind: 'send'
  readonly sessionId: string
  readonly text: string
  /** Delivered and attributed upstream exactly as in `SendPayload`. */
  readonly sender?: SenderIdentity
  readonly delivery?: DeliveryMode
  readonly resume?: boolean
}

/** Whether a configured peer's dialed link currently carries frames. */
export type PeerLinkState = 'up' | 'down'

/**
 * One configured peer route and its current link state. This is a local
 * diagnostic shape: it never crosses the wire and exists so a caller can tell
 * "this instance does not configure that peer" (`peer-not-configured`) apart
 * from "the peer is configured but answered nothing" (`unreachable`), which a
 * bare `undefined` from `ping`/`list` cannot express.
 */
export interface PeerStatus {
  /** The peer's `instanceId` as configured under {@link Config.peers}: a valid target for send/ping/list. */
  readonly instanceId: string
  /**
   * The origin this instance dials for that peer. A `self` peer reports the
   * resolved `http://127.0.0.1:<port>` once the host webserver listens, and
   * the literal `self` while it does not.
   */
  readonly origin: string
  /** Whether that dialed link is open right now; a closed one re-dials on its own backoff. */
  readonly link: PeerLinkState
}

/** Whether a configured route dials a fixed origin or this instance's own webserver. */
export type PeerRouteKind = 'fixed' | 'self'

/**
 * One peer's diagnostic row: the route and link state from {@link PeerStatus},
 * plus the last dial result. Timestamps are epoch milliseconds and exist only
 * for local diagnosis; they never cross the wire.
 */
export interface PeerDiagnosis extends PeerStatus {
  /** `self` when the route resolves from this instance's webserver, `fixed` otherwise. */
  readonly kind: PeerRouteKind
  /** Last dial/connect failure, cleared when the link next opens. */
  readonly lastError?: string
  /** When the most recent dial attempt started. */
  readonly lastAttemptAt?: number
  /** When the link last opened successfully. */
  readonly lastOpenAt?: number
  /** Consecutive reconnect attempts since the last successful open. */
  readonly retries: number
  /** When the next reconnect is scheduled, if one is pending. */
  readonly nextRetryAt?: number
}

/**
 * Local diagnosis returned by `InterconnectService.diagnose()` and rendered by
 * the `interconnect_doctor` tool. It reads local configuration and link state;
 * it never probes a peer and never exposes the shared token.
 */
export interface InterconnectDiagnosis {
  /** This instance's configured id. */
  readonly instanceId: string
  /** Whether the shared credential resolves; `error` means the read itself threw. */
  readonly token: 'configured' | 'missing' | 'error'
  /** The host webserver's listening state, which `self` routes depend on. */
  readonly webServer: {
    readonly available: boolean
    /** The resolved listening port when available. */
    readonly port?: number
  }
  /** Configured outbound request timeout, in milliseconds. */
  readonly requestTimeoutMs: number
  /** Default inbound delivery mode. */
  readonly delivery: DeliveryMode
  /** Whether this instance honours a sender's resume request. */
  readonly allowResume: boolean
  /** One row per configured peer, in configuration order. */
  readonly peers: PeerDiagnosis[]
  /** Actionable next steps; empty problems produce one positive line. */
  readonly hints: string[]
  /** Whether the token resolves and every configured peer link is up. */
  readonly ok: boolean
}

/** One pairing code offered by this instance. */
export interface PairingOffer {
  /** Signed, short-lived code to hand to the peer. */
  readonly code: string
  /** This instance's id. */
  readonly instanceId: string
  /** The origin the peer should dial, as advertised in the code. */
  readonly origin: string
  /** Epoch milliseconds after which the code is rejected. */
  readonly expiresAt: number
}

/** One peer address learned from a pairing code. */
export interface PairingPeer {
  readonly instanceId: string
  readonly origin: string
}

/** Result of accepting a pairing code. */
export interface PairingAcceptance {
  /** `join` when this side accepted an offer and issued a response; `complete` when it accepted that response. */
  readonly role: 'join' | 'complete'
  /** The peer that was just added. */
  readonly peer: PairingPeer
  /** Response code to hand back; present only for `join`. */
  readonly code?: string
  /** Expiry of the response code; present only for `join`. */
  readonly expiresAt?: number
  /** Whether the pairing was written to disk (`false` means live-only). */
  readonly persisted: boolean
}

/** Service config bound by the Composition loader. */
export interface Config {
  /**
   * Self-reported id of this instance, echoed in ping/send results for diagnostics.
   * At most 256 characters: every frame this instance writes carries it, so a
   * longer id could not fit the link's frame cap.
   * It must be unique across the mesh: an inbound socket announcing an id that an
   * open dialed link already covers is skipped, so two instances sharing one id
   * receive events only over the link this instance dials; with no dialed link
   * for that id both receive them and the sender's peer sees every event twice.
   * @default 'dsh'
   */
  readonly instanceId?: string
  /** Request timeout for outbound deliveries, in milliseconds. @default 10000 */
  readonly requestTimeoutMs?: number
  /**
   * Peer instance routes, keyed by the peer's `instanceId`, valued by the
   * origin this instance dials to reach that peer (e.g. a tunnel endpoint
   * `http://127.0.0.1:13080`), or by the literal `self` for this instance's
   * own host webserver. A `self` route is resolved on every dial to
   * `http://127.0.0.1:<webServer.port>`, so a host that assigns its port at
   * listen time (`--port 0`, as DSH Desktop does) needs no config change after
   * a restart; the route keys must equal `instanceId`, because the self dial
   * reaches this instance's own inbound socket and reply routing plus event
   * de-duplication match on the announced id. A `self` route with no listening
   * webserver (a headless profile) stays `down` and logs why. At activation
   * each peer is linked over a persistent WebSocket (heartbeat + reconnect),
   * and every outbound `send`/`reply`/`ping`/`list` is addressed by
   * `instanceId` through that instance's own link. An origin is the ONLY
   * routing authority — `instanceId` is never used to derive an address.
   *
   * Fan-out of local lifecycle events goes to every live peer, including an
   * inbound peer that is not in this map; an event travels over the link this
   * instance dials, and an inbound socket is skipped only when this map has an
   * open dialed link for the id that socket announced. A peer listed under a
   * key other than the id it announces is therefore not recognised as the same
   * peer and receives each event twice; the service warns about that once per
   * link. This map is the whole route surface: only the constructor reads it, so
   * a changed map takes effect when the service is re-activated. Under the
   * `dsh` launcher that happens on its own — the profile HMR row reconciles this
   * row's config and rebuilds its fiber, which re-links the map (measured live:
   * adding a peer starts the dial, removing it stops the dial, and a changed
   * `instanceId` is announced by the next link). Without that row, changing the
   * map means restarting the instance.
   */
  readonly peers?: Record<string, string>
  /**
   * Optional JSON file holding peers added through `interconnect_pair`.
   * When omitted, a profile launched by `dsh` uses
   * `<profileDir>/interconnect-pairings.json`; a composition without a
   * `profileContext` and without this field keeps pairings in memory only
   * (`persisted: false`). The file is written atomically and never contains
   * the shared token.
   */
  readonly pairingFile?: string
  /**
   * Default mode for inbound `send` messages that carry no per-message
   * override. See {@link DeliveryMode} for what each mode does.
   */
  readonly delivery?: DeliveryMode
  /**
   * Whether this instance honours a sender's `resume` request. Defaults to
   * true: the sender must opt in per message anyway, and this switch exists so
   * the side that pays — waking a session runs a billed model turn with that
   * session's tools on THIS machine — can refuse outright.
   */
  readonly allowResume?: boolean
}
