/**
 * Model-facing tools for cross-instance message handoff: `interconnect_send`
 * delivers one text message to a live session on a peer DSH instance,
 * `interconnect_ping` probes a peer's liveness and identity, `interconnect_list`
 * discovers a peer's live sessions, and `interconnect_reply` answers the sender
 * a local session last heard from.
 *
 * The tools consume the host-plane `interconnect` service and publish nothing
 * themselves; the profile layer that enables cross-instance handoff mounts the
 * service, these tools, and the companion skill together.
 * @module @deepseek-ai/dsh-experimental-tool-interconnect
 */

import { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
// The row bound comes from the service that answers `interconnect_list`, and the
// service type names the peer-status rows `interconnect_peers` reports; the import
// also activates the `Context.interconnect` merge that service declares.
import { MAX_LISTED_SESSIONS, type InterconnectService } from '../interconnect/index.ts'

/** Cordis plugin name. */
export const name = 'tool-interconnect'

/** Services required before the tools can register. */
export const inject = ['interconnect', 'tools']

/** Shared `delivered`/`instance`/`delivery`/`reason` outcome shape of send and reply. */
const deliveryOutcomeSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    delivered: { type: 'boolean', required: true },
    instance: { type: 'string', required: true },
    delivery: { type: 'string' },
    reason: { type: 'string' },
  },
} as const

/** Settle a service promise against the executing agent's cancellation signal. */
const raceSignal = <T>(signal: AbortSignal, promise: Promise<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      const reason: unknown = signal.reason
      reject(reason instanceof Error ? reason : new Error(typeof reason === 'string' ? reason : 'aborted'))
    }
    if (signal.aborted) { abort(); return }
    signal.addEventListener('abort', abort, { once: true })
    promise.then(
      (value) => { signal.removeEventListener('abort', abort); resolve(value) },
      (error: unknown) => {
        signal.removeEventListener('abort', abort)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })

/** Project one send/reply service result into the tool's canonical outcome. */
const deliveryOutcome = (result: {
  delivered: boolean
  instance: string
  delivery?: string
  reason?: string
}): { delivered: boolean; instance: string; delivery?: string; reason?: string } => ({
  delivered: result.delivered,
  instance: result.instance,
  ...(result.delivery === undefined ? {} : { delivery: result.delivery }),
  ...(result.reason === undefined ? {} : { reason: result.reason }),
})

/**
 * Whether this instance configures a route for one peer id. `ping` and `list`
 * report the same `undefined` for "no such peer here" and "configured but
 * silent", so the tool asks this to tell the caller which one it hit.
 */
const configures = (interconnect: InterconnectService, instanceId: string): boolean =>
  interconnect.peers().some(peer => peer.instanceId === instanceId)

/**
 * Text for an unanswered `ping`/`list`: an id this instance does not configure
 * cannot be retried into working, so that case names the fix instead of
 * suggesting a retry.
 */
const unansweredText = (instanceId: string, configured: boolean | undefined): string =>
  configured === false
    ? `not configured: this instance has no peer "${instanceId}" — add it to the interconnect peers mapping`
      + ' (interconnect_peers lists what is configured)'
    : `unreachable: peer "${instanceId}" gave no usable answer (its link is down, or the shared token differs);`
      + ' retrying may succeed'

/**
 * Register the five tool surfaces. Registration is idempotent per fiber; the
 * tools unregister with the owning fiber.
 * @param ctx - connection context carrying the interconnect service and the tool registry.
 */
export function apply(ctx: Context): void {
  const interconnect = ctx.interconnect

  ctx.tools.register(defineTool({
    name: 'interconnect_send',
    description: 'Deliver one text message to a session on another DSH instance (same machine, '
      + 'another machine, or another session). '
      + 'Returns whether the peer instance received it and which instance answered. '
      + 'A live session receives directly; a persisted session with no live agent is woken by '
      + 'default (resume), and when delivery fails the result reports the reason (for example '
      + '"session-not-live" or "resume-refused"). '
      + 'The sending instance and session ids are attached automatically, so the receiver can reply '
      + 'with interconnect_reply; do not pass a sender parameter.',
    parameters: {
      instanceId: {
        type: 'string',
        required: true,
        description: 'The peer instance id to deliver to, as configured for this instance\'s '
          + 'interconnect peers.',
      },
      sessionId: {
        type: 'string',
        required: true,
        description: 'Target session id on the receiving instance to deliver the message to.',
      },
      text: {
        type: 'string',
        required: true,
        description: 'Message text delivered to the peer session. At most 1 MiB once encoded: '
          + 'a larger message is refused with reason "message-too-large".',
      },
      delivery: {
        type: 'string',
        enum: ['followup', 'steer', 'inject'],
        description: 'Omit to use the receiver\'s default. `followup` queues a separate turn. '
          + '`steer` requests delivery at the next step of the current turn. If the receiver queues '
          + 'the message for the next turn instead, `via followup` means success; do not resend. '
          + 'Older receivers may report `steer` instead. `inject` adds context without waking an idle agent.',
      },
      resume: {
        type: 'boolean',
        description: 'Wake the target session if it is persisted but not live. Defaults to true: '
          + 'waking starts a real agent turn — a billed model call with that session\'s full toolset — '
          + 'on the receiver, which is what makes an offline target reachable. Set false to leave it '
          + 'asleep and report reason "session-not-live". The receiver may still refuse, answering '
          + 'reason "resume-refused".',
      },
    },
    output: {
      schema: deliveryOutcomeSchema,
      render: (_args, value) => {
        if (value.delivered) {
          return [{
            type: 'text',
            text: `delivered to ${value.instance}${value.delivery === undefined ? '' : ` via ${value.delivery}`}`,
          }]
        }
        // Each failure gets the response it actually needs: a not-live target
        // is the caller's to re-choose, while an unreachable peer is a delivery
        // outcome rather than a liveness claim.
        const text = ((): string => {
          switch (value.reason) {
            case 'peer-not-configured':
              return `not delivered: this instance configures no peer "${value.instance}"`
                + ' — add it to the interconnect peers mapping (interconnect_peers lists what is configured)'
            case 'unreachable':
              return `not delivered: ${value.instance} did not answer (unreachable); retrying may succeed`
            case 'resume-refused':
              return `not delivered: ${value.instance} does not allow waking persisted sessions`
            case 'resume-failed':
              return `not delivered: could not wake "${_args.sessionId}" on ${value.instance}`
                + ' (no persisted session under that id, or the wake itself failed)'
            case 'session-owned-by-subagent':
              return `not delivered: "${_args.sessionId}" is a subagent's session on ${value.instance}`
                + ' — its parent agent owns delivery, so reach it through that parent'
            case 'message-too-large':
              return 'not delivered: the message is too large for the peer link (limit 1 MiB);'
                + ' shorten the text and try again'
            default:
              // Waking is the default now, so a not-live answer has only two
              // causes: the caller disabled waking, or the receiver has no
              // resuming agent lookup. Neither justifies delivering the same
              // message to a different session.
              return `not delivered: no live session "${_args.sessionId}" on ${value.instance}`
                + (_args.resume === false
                  ? ' — waking was disabled (resume: false); the message was not delivered to any other session'
                  : ' — it could not be woken there (the receiver has no resuming agent lookup);'
                    + ' the message was not delivered to any other session')
          }
        })()
        return [{ type: 'text', text }]
      },
    },
    async execute(args, exec) {
      const sessionId = exec.agent?.session.id
      const result = await raceSignal(exec.signal, interconnect.send({
        instanceId: args.instanceId,
        sessionId: args.sessionId,
        text: args.text,
        // Attribute this instance as the sender so the peer can reply back. The
        // calling session id comes from the executing agent; a call without one
        // attaches no sender rather than an empty identity the peer would record
        // as a reply target.
        ...(sessionId === undefined ? {} : { sender: interconnect.selfSender(String(sessionId)) }),
        ...(args.delivery === undefined ? {} : { delivery: args.delivery }),
        // Waking is the default: a persisted target with no live agent is
        // otherwise unreachable, and a caller that wants it left asleep passes false.
        resume: args.resume ?? true,
      }))
      return deliveryOutcome(result)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'interconnect_ping',
    description: 'Probe a peer DSH instance for liveness and identity. '
      + 'Reports reachable with the peer instance id, or unreachable when the peer does not answer.',
    parameters: {
      instanceId: {
        type: 'string',
        required: true,
        description: 'The peer instance id to probe, as configured for this instance\'s '
          + 'interconnect peers.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          reachable: { type: 'boolean', required: true },
          instance: { type: 'string' },
          // Whether this instance configures that peer at all: absent/false means
          // the id cannot be reached by any retry, true means the link is down.
          configured: { type: 'boolean' },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: value.reachable
          ? `reachable: ${value.instance ?? '(unknown instance)'}`
          : unansweredText(args.instanceId, value.configured),
      }],
    },
    async execute(args, exec) {
      const result = await raceSignal(exec.signal, interconnect.ping(args.instanceId))
      if (result === undefined) return { reachable: false, configured: configures(interconnect, args.instanceId) }
      return { reachable: true, instance: result.instance }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'interconnect_list',
    description: 'List the live sessions on a peer DSH instance, so a message can be addressed without '
      + 'knowing a session id in advance. Every returned sessionId is a valid interconnect_send target at '
      + 'the time of the call. Only live sessions appear, and a long listing stops at a '
      + 'size bound, so a live session missing from it may simply not fit; reaching a persisted session '
      + 'requires interconnect_send with resume set.',
    parameters: {
      instanceId: {
        type: 'string',
        required: true,
        description: 'The peer instance id to list, as configured for this instance\'s '
          + 'interconnect peers.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          reachable: { type: 'boolean', required: true },
          instance: { type: 'string' },
          // Whether this instance configures that peer at all, as in interconnect_ping.
          configured: { type: 'boolean' },
          sessions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sessionId: { type: 'string', required: true },
                title: { type: 'string' },
                status: { type: 'string' },
              },
            },
          },
        },
      },
      render: (args, value) => {
        if (!value.reachable) return [{ type: 'text', text: unansweredText(args.instanceId, value.configured) }]
        const sessions = value.sessions ?? []
        if (sessions.length === 0) {
          return [{ type: 'text', text: `no live sessions on ${value.instance ?? '(unknown instance)'}` }]
        }
        const lines = sessions.map((session) => {
          const title = session.title === undefined ? '' : ` ${session.title}`
          const status = session.status === undefined ? '' : ` [${session.status}]`
          return `${session.sessionId}${title}${status}`
        })
        // A full page is the only truncation the tool can see: the peer reports
        // no flag, so a listing cut short by the size bound stays silent here.
        if (sessions.length === MAX_LISTED_SESSIONS) {
          lines.push(`(${String(MAX_LISTED_SESSIONS)} of possibly more live sessions; a missing target may still be live)`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      const result = await raceSignal(exec.signal, interconnect.list(args.instanceId))
      if (result === undefined) return { reachable: false, configured: configures(interconnect, args.instanceId) }
      return {
        reachable: true,
        instance: result.instance,
        // Rebuild each row so an optional key stays absent rather than
        // becoming an explicit undefined the wire schema would reject.
        sessions: result.sessions.map(session => ({
          sessionId: session.sessionId,
          ...(session.title === undefined ? {} : { title: session.title }),
          ...(session.status === undefined ? {} : { status: session.status }),
        })),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'interconnect_peers',
    description: 'List the peer DSH instances this instance is configured to reach, with each peer\'s '
      + 'dialed link state. Call this first when you do not already know the peer ids available here: '
      + 'every listed instanceId is a valid target for interconnect_send, interconnect_ping, and '
      + 'interconnect_list. A peer listed with link "down" is configured but currently cannot carry '
      + 'frames, so it answers nothing until its reconnect succeeds; an id that is not listed at all '
      + 'cannot be reached and reports reason "peer-not-configured". A message that arrives from a peer '
      + 'this instance does not configure can be received but not replied to.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          peers: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                instanceId: { type: 'string', required: true },
                origin: { type: 'string', required: true },
                link: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => {
        const peers = value.peers ?? []
        if (peers.length === 0) {
          return [{
            type: 'text',
            text: 'no peers configured: this instance can receive messages but cannot send or reply.'
              + ' Add entries to the interconnect row\'s peers mapping (a peer id keyed to the origin this'
              + ' instance dials); the change applies when that row\'s config is re-activated.',
          }]
        }
        return [{
          type: 'text',
          text: peers.map(peer => `${peer.instanceId}  ${peer.origin}  [${peer.link}]`).join('\n'),
        }]
      },
    },
    execute(_args, _exec) {
      // A local read of the configured routes: nothing is dialed or awaited, so
      // this needs no cancellation race.
      return Promise.resolve({
        peers: interconnect.peers().map(peer => ({
          instanceId: peer.instanceId,
          // The origin is this instance's own dial target, read locally: it is
          // what a caller needs to diagnose a peer whose link will not come up.
          origin: peer.origin,
          link: peer.link,
        })),
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'interconnect_doctor',
    description: 'Diagnose this instance\'s interconnect setup without dialing a peer: report whether '
      + 'the shared token resolves, whether the host webserver is listening, every configured peer and '
      + 'its current link state, the last dial error and retry timing, and actionable next steps. '
      + 'Use this before reporting a connection problem, or when a self peer stays down or a peer is '
      + 'configured but unreachable.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          instanceId: { type: 'string', required: true },
          token: { type: 'string', required: true },
          webServer: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              available: { type: 'boolean', required: true },
              port: { type: 'number' },
            },
          },
          requestTimeoutMs: { type: 'number', required: true },
          delivery: { type: 'string', required: true },
          allowResume: { type: 'boolean', required: true },
          peers: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                instanceId: { type: 'string', required: true },
                origin: { type: 'string', required: true },
                link: { type: 'string', required: true },
                kind: { type: 'string', required: true },
                lastError: { type: 'string' },
                lastAttemptAt: { type: 'number' },
                lastOpenAt: { type: 'number' },
                retries: { type: 'number', required: true },
                nextRetryAt: { type: 'number' },
              },
            },
          },
          hints: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => {
        const lines: string[] = [
          value.ok ? 'interconnect doctor: OK' : 'interconnect doctor: issues found',
          `instance: ${value.instanceId}`,
          `token: ${value.token}`,
          `web server: ${value.webServer.available ? `127.0.0.1:${String(value.webServer.port)}` : 'not listening (headless)'}`,
          `config: requestTimeoutMs=${String(value.requestTimeoutMs)}, delivery=${value.delivery}, allowResume=${String(value.allowResume)}`,
        ]
        const peers = value.peers ?? []
        if (peers.length === 0) {
          lines.push('peers: none')
        } else {
          lines.push('peers:')
          for (const peer of peers) {
            lines.push(`  ${peer.instanceId}  ${peer.kind}  ${peer.origin}  [${peer.link}]`)
            const details: string[] = []
            if (peer.lastError !== undefined) details.push(`last error: ${peer.lastError}`)
            if (peer.lastOpenAt !== undefined) details.push(`last open: ${new Date(peer.lastOpenAt).toISOString()}`)
            if (peer.retries > 0) details.push(`retries: ${String(peer.retries)}`)
            if (peer.nextRetryAt !== undefined) details.push(`next retry: ${new Date(peer.nextRetryAt).toISOString()}`)
            if (details.length > 0) lines.push(`    ${details.join('; ')}`)
          }
        }
        const hints = value.hints ?? []
        if (hints.length > 0) {
          lines.push('hints:')
          for (const hint of hints) lines.push(`  - ${hint}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(_args, exec) {
      // Diagnosis reads local state and one credential; the token read can
      // await a credential provider, so it races the caller's cancellation.
      return raceSignal(exec.signal, interconnect.diagnose())
    },
  }))

  ctx.tools.register(defineTool({
    name: 'interconnect_pair',
    description: 'Pair this instance with another DSH instance without hand-editing the peers mapping '
      + 'or copying origins. Call with no code to mint a short-lived pairing code; send that code to '
      + 'the other instance. On the other instance, call interconnect_pair with that code: it adds this '
      + 'peer and returns a response code. Pass the response code back here to complete the exchange. '
      + 'Codes are HMACed with DSH_INTERCONNECT_TOKEN, expire in 10 minutes, and carry only ids and '
      + 'origins, never the token. Pass origin=... when the default loopback origin is not reachable '
      + 'from the peer (cross-machine pairing).',
    parameters: {
      code: {
        type: 'string',
        description: 'A pairing code from the other instance. Omit to start a pairing and mint a code.',
      },
      origin: {
        type: 'string',
        description: 'Address this instance advertises for the peer to dial. Defaults to this '
          + "instance's loopback webserver origin; use a tunnel/LAN address for another machine.",
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          role: { type: 'string', required: true },
          selfInstanceId: { type: 'string', required: true },
          origin: { type: 'string' },
          code: { type: 'string' },
          expiresAt: { type: 'number' },
          peer: {
            type: 'object',
            additionalProperties: false,
            properties: {
              instanceId: { type: 'string', required: true },
              origin: { type: 'string', required: true },
            },
          },
          persisted: { type: 'boolean' },
          warning: { type: 'string' },
        },
      },
      render: (_args, value) => {
        const lines: string[] = []
        if (value.role === 'start') {
          lines.push(
            `pairing code (valid until ${value.expiresAt === undefined ? 'unknown' : new Date(value.expiresAt).toISOString()}):`,
            value.code ?? '',
            'Send this code to the other instance, then pass its response code back to interconnect_pair.',
          )
        } else {
          lines.push(`paired with ${value.peer?.instanceId ?? 'unknown'} at ${value.peer?.origin ?? 'unknown'}`)
          if (value.role === 'join' && value.code !== undefined) {
            lines.push(
              `response code (valid until ${value.expiresAt === undefined ? 'unknown' : new Date(value.expiresAt).toISOString()}):`,
              value.code,
              'Send this code back to complete the pairing on the other side.',
            )
          }
        }
        if (value.warning !== undefined) lines.push(value.warning)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      if (args.code === undefined) {
        const offer = await raceSignal(exec.signal, interconnect.createPairingCode(args.origin))
        return {
          role: 'start' as const,
          selfInstanceId: offer.instanceId,
          origin: offer.origin,
          code: offer.code,
          expiresAt: offer.expiresAt,
        }
      }
      const accepted = await raceSignal(exec.signal, interconnect.acceptPairingCode(args.code, args.origin))
      return {
        role: accepted.role,
        selfInstanceId: interconnect.instanceId,
        ...(accepted.code === undefined ? {} : { code: accepted.code }),
        ...(accepted.expiresAt === undefined ? {} : { expiresAt: accepted.expiresAt }),
        peer: accepted.peer,
        persisted: accepted.persisted,
        ...(accepted.persisted
          ? {}
          : { warning: 'pairing is live-only: this composition has no pairing file, so it will not survive a restart' }),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'interconnect_reply',
    description: 'Deliver one text message back to the peer that this session last received an '
      + 'interconnect message from. Only the reply text is needed: the replying session is this '
      + 'agent\'s own, and the outbound target (the sending instance id and session id) is recalled '
      + 'from the message this session received, so you do not ask for an address twice. The recalled '
      + 'target is the most recent sender only: a later message from another peer replaces it, and '
      + 'restarting this instance forgets it until a new message arrives, so name the intended '
      + 'recipient in the reply text when more than one peer may message this session. A session '
      + 'that never received a message through interconnect — or received one without a sender '
      + 'identity — reports reason "no-sender-known".',
    parameters: {
      text: {
        type: 'string',
        required: true,
        description: 'Message text delivered back to the recorded sender session.',
      },
      delivery: {
        type: 'string',
        enum: ['followup', 'steer', 'inject'],
        description: 'Same modes as interconnect_send; omit to use the receiver\'s default. '
          + 'After `steer`, `via followup` means the reply is queued for the next turn; do not resend.',
      },
      resume: {
        type: 'boolean',
        description: 'Wake the recorded sender\'s session if it is persisted but not live. '
          + 'Defaults to true: a reply completes an interchange the sender started, so the session is '
          + 'woken by a real billed agent turn on the receiver. Set false to leave it asleep and report '
          + 'reason "session-not-live". The receiver may still refuse, answering "resume-refused".',
      },
    },
    output: {
      schema: deliveryOutcomeSchema,
      render: (_args, value) => {
        if (value.delivered) {
          return [{
            type: 'text',
            text: `replied to ${value.instance}${value.delivery === undefined ? '' : ` via ${value.delivery}`}`,
          }]
        }
        const text = ((): string => {
          if (value.reason === 'no-sender-known') {
            return 'not delivered: no sender identity is known to reply to'
          }
          if (value.reason === 'message-too-large') {
            return 'not delivered: the reply is too large for the peer link (limit 1 MiB); shorten the text and try again'
          }
          if (value.reason === 'session-owned-by-subagent') {
            return 'not delivered: the recorded sender\'s session belongs to a subagent and its parent agent owns delivery'
          }
          if (value.reason === 'peer-not-configured') {
            return `not delivered: this instance configures no peer "${value.instance}"`
              + ' — the sender can be messaged, but this instance cannot dial it back until it is added'
              + ' to the interconnect peers mapping'
          }
          if (value.reason === 'unreachable') {
            return 'not delivered: the recorded sender did not answer (unreachable); retrying may succeed'
          }
          if (value.reason === 'resume-refused') {
            return 'not delivered: the recorded sender does not allow waking persisted sessions'
          }
          if (value.reason === 'resume-failed') {
            return 'not delivered: could not wake the recorded sender\'s session'
          }
          return 'not delivered: the recorded sender\'s session is not live'
            + (_args.resume === false
              ? ' — waking was disabled (resume: false); the reply was not sent to any other session'
              : ' — it could not be woken there (the receiver has no resuming agent lookup);'
                + ' the reply was not sent to any other session')
        })()
        return [{ type: 'text', text }]
      },
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        // No executing session means no recorded sender to reply to.
        return { delivered: false, instance: 'unknown', reason: 'no-sender-known' }
      }
      const result = await raceSignal(exec.signal, interconnect.reply({
        // The replying session is this executing agent's own session, never a
        // model-supplied id: the local sender map is keyed by session, so a
        // forged id could reply as another session.
        sessionId: String(exec.agent.session.id),
        text: args.text,
        ...(args.delivery === undefined ? {} : { delivery: args.delivery }),
        // Replying to a sender that has gone offline should still reach it.
        resume: args.resume ?? true,
      }))
      return deliveryOutcome(result)
    },
  }))
}
