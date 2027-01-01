/** Model-facing interconnect tools: register, validate, and dispatch to the interconnect service. */
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { Loader } from '@deepseek-ai/cordis-plugin-loader'
import ToolRegistry from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as toolInterconnect from '../src/tool-interconnect/index.ts'
import { MAX_LISTED_SESSIONS } from '../src/interconnect/index.ts'
import type { InterconnectService, SendResult } from '../src/interconnect/index.ts'

/** Minimal fake interconnect service recording calls and returning fixed results. */
function fakeInterconnect(overrides: Partial<InterconnectService> = {}): InterconnectService {
  return {
    send: vi.fn(async () => ({ delivered: true, instance: 'peer' })),
    ping: vi.fn(async () => ({ pong: true, instance: 'peer' })),
    list: vi.fn(async () => ({
      instance: 'peer',
      sessions: [
        { sessionId: 'sess-1', title: 'first', status: 'idle' },
        { sessionId: 'sess-2' },
      ],
    })),
    reply: vi.fn(async () => ({ delivered: true, instance: 'peer' })),
    // One configured peer, so a tool that distinguishes "not configured" from
    // "configured but silent" has a stable answer unless a case overrides it.
    peers: vi.fn(() => [{ instanceId: 'peer', origin: 'http://127.0.0.1:13080', link: 'up' as const }]),
    diagnose: vi.fn(async () => ({
      ok: true,
      instanceId: 'self',
      token: 'configured' as const,
      webServer: { available: true, port: 3080 },
      requestTimeoutMs: 10000,
      delivery: 'followup' as const,
      allowResume: true,
      peers: [{ instanceId: 'peer', origin: 'http://127.0.0.1:13080', link: 'up' as const, kind: 'fixed' as const, retries: 0 }],
      hints: ['no problems found: the token is configured and every configured peer link is up.'],
    })),
    instanceId: 'self',
    createPairingCode: vi.fn(async (origin?: string) => ({
      code: 'offer-code',
      instanceId: 'self',
      origin: origin ?? 'http://127.0.0.1:3080',
      expiresAt: 1700000000000,
    })),
    acceptPairingCode: vi.fn(async (code: string) => ({
      role: 'join' as const,
      peer: { instanceId: 'peer', origin: 'http://127.0.0.1:13080' },
      code: 'response-code',
      expiresAt: 1700000000000,
      persisted: false,
    })),
    selfSender: vi.fn(() => ({ instanceId: 'self', sessionId: '' })),
    ...overrides,
  } as unknown as InterconnectService
}

async function mounted(interconnect: InterconnectService): Promise<{
  ctx: Context
  dispose: () => Promise<void>
}> {
  const ctx = new Context()
  // Newer projection registries register the prompt's state definition with
  // sessionData. Dispatch tests have no session and must never read its state.
  const noSession = () => { throw new Error('tool fixture cannot read session state') }
  ctx.provide('sessionData', {
    register() {
      const ready = Promise.resolve({ stateOf: noSession, readerFor: noSession })
      return Object.assign(() => {}, { then: ready.then.bind(ready) })
    },
  })
  await ctx.plugin(SessionProjectionRegistry).await()
  await ctx.plugin(SystemPrompt).await()
  await ctx.plugin(ToolRegistry).await()
  // Hosts with selectable roots have no default registry. Use the same native
  // root as the host; older releases neither need nor export this subpath.
  if ('setRoot' in ctx.tools && typeof ctx.tools.setRoot === 'function') {
    const pipeline: string = '@deepseek-ai/dsh-tools/pipeline'
    const { NativeToolRegistry } = await import(pipeline)
    ctx.tools.setRoot(new NativeToolRegistry())
  }
  ctx.provide('interconnect', interconnect)
  const fiber = ctx.plugin(toolInterconnect)
  await fiber.await()
  return { ctx, dispose: async () => { await fiber.dispose() } }
}

describe('tool-interconnect', () => {
  it('declares the interconnect service and tools registry as dependencies', () => {
    expect(toolInterconnect.inject).toEqual(['interconnect', 'tools'])
  })

  it('registers interconnect_send and interconnect_ping', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    expect(ctx.tools.get('interconnect_send')?.name).toBe('interconnect_send')
    expect(ctx.tools.get('interconnect_ping')?.name).toBe('interconnect_ping')
    await dispose()
  })

  it('removes every registered tool when the contributing fiber is disposed', async () => {
    const names = ['interconnect_doctor', 'interconnect_list', 'interconnect_pair', 'interconnect_peers', 'interconnect_ping', 'interconnect_reply', 'interconnect_send']
    const { ctx, dispose } = await mounted(fakeInterconnect())
    for (const name of names) expect(ctx.tools.get(name)?.name).toBe(name)
    await dispose()
    for (const name of names) expect(ctx.tools.get(name)).toBeUndefined()
  })

  it('defaults resume on for send and forwards an explicit false', async () => {
    const interconnect = fakeInterconnect()
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_send')!
    await tool.execute(
      { instanceId: 'peer', sessionId: 'sess-1', text: 'hi' },
      { signal: new AbortController().signal } as never,
    )
    // oxlint-disable-next-line typescript/unbound-method -- mock arrow, no `this`
    const mock = interconnect.send as unknown as { mock: { calls: [Record<string, unknown>][] } }
    expect(mock.mock.calls[0]![0].resume).toBe(true)

    await tool.execute(
      { instanceId: 'peer', sessionId: 'sess-1', text: 'hi', resume: false },
      { signal: new AbortController().signal } as never,
    )
    expect(mock.mock.calls[1]![0].resume).toBe(false)

    await tool.execute(
      { instanceId: 'peer', sessionId: 'sess-1', text: 'hi', resume: true },
      { signal: new AbortController().signal } as never,
    )
    expect(mock.mock.calls[2]![0].resume).toBe(true)
    await dispose()
  })

  it('renders resume-refused and resume-failed distinctly', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    const tool = ctx.tools.get('interconnect_send')!
    const args = { instanceId: 'peer', sessionId: 'sess-x', text: 'hi' }
    const refused = tool.output.render(args, { delivered: false, instance: 'peer', reason: 'resume-refused' })
    const failed = tool.output.render(args, { delivered: false, instance: 'peer', reason: 'resume-failed' })
    expect((refused as { text: string }[])[0]!.text).toContain('does not allow waking')
    expect((failed as { text: string }[])[0]!.text).toContain('could not wake')
    // Neither should be mistaken for the plain not-live advice.
    expect((refused as { text: string }[])[0]!.text).not.toContain('interconnect_list')
    const owned = tool.output.render(args, { delivered: false, instance: 'peer', reason: 'session-owned-by-subagent' })
    const ownedText = (owned as { text: string }[])[0]!.text
    expect(ownedText).toContain('subagent')
    expect(ownedText).toContain('parent')
    // Waking cannot help here, so the wake advice must not appear.
    expect(ownedText).not.toContain('set resume')
    await dispose()
  })

  it('renders an over-cap message as a size limit rather than a transport failure', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    const send = ctx.tools.get('interconnect_send')!
    const sendArgs = { instanceId: 'peer', sessionId: 'sess-x', text: 'x' }
    const sendText = (send.output.render(sendArgs, { delivered: false, instance: 'peer', reason: 'message-too-large' }) as { text: string }[])[0]!.text
    expect(sendText).toContain('too large')
    expect(sendText).toContain('shorten')
    // Retrying the same text cannot help, so the unreachable advice must not appear.
    expect(sendText).not.toContain('retrying may succeed')
    const reply = ctx.tools.get('interconnect_reply')!
    const replyText = (reply.output.render({ text: 'x' }, { delivered: false, instance: 'peer', reason: 'message-too-large' }) as { text: string }[])[0]!.text
    expect(replyText).toContain('too large')
    await dispose()
  })

  it('renders an unconfigured peer as a configuration gap, not a transport failure', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    const send = ctx.tools.get('interconnect_send')!
    const sendArgs = { instanceId: 'typo-peer', sessionId: 'sess-x', text: 'x' }
    const sendText = (send.output.render(sendArgs, { delivered: false, instance: 'typo-peer', reason: 'peer-not-configured' }) as { text: string }[])[0]!.text
    expect(sendText).toContain('configures no peer')
    expect(sendText).toContain('interconnect_peers')
    // Adding the peer is the fix, so a retry must not be suggested.
    expect(sendText).not.toContain('retrying may succeed')
    const reply = ctx.tools.get('interconnect_reply')!
    const replyText = (reply.output.render({ text: 'x' }, { delivered: false, instance: 'typo-peer', reason: 'peer-not-configured' }) as { text: string }[])[0]!.text
    expect(replyText).toContain('configures no peer')
    expect(replyText).not.toContain('retrying may succeed')
    await dispose()
  })

  it('dispatches interconnect_send to the service and returns delivered/instance', async () => {
    const interconnect = fakeInterconnect()
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_send')!
    const value = await tool.execute(
      { instanceId: 'peer', sessionId: 'sess-1', text: 'hi' },
      { signal: new AbortController().signal } as never,
    )
    // oxlint-disable-next-line typescript/unbound-method -- mock arrow, no `this`
    expect(interconnect.send).toHaveBeenCalledWith({
      instanceId: 'peer',
      sessionId: 'sess-1',
      text: 'hi',
      resume: true,
    })
    expect(value).toEqual({ delivered: true, instance: 'peer' })
    await dispose()
  })

  it('explains an unwakeable not-live target without suggesting a different session', async () => {
    const interconnect = fakeInterconnect({
      send: vi.fn(async () => ({
        delivered: false,
        instance: 'peer',
        reason: 'session-not-live' as const,
      })),
    })
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_send')!
    const value = await tool.execute(
      { instanceId: 'peer', sessionId: 'sess-gone', text: 'hi' },
      { signal: new AbortController().signal } as never,
    )
    expect(value).toEqual({ delivered: false, instance: 'peer', reason: 'session-not-live' })
    const rendered = tool.output.render({ instanceId: 'peer', sessionId: 'sess-gone', text: 'hi' }, value as never)
    const text = (rendered as { type: 'text'; text: string }[])[0]!.text
    expect(text).toContain('sess-gone')
    expect(text).toContain('could not be woken')
    expect(text).toContain('not delivered to any other session')
    await dispose()
  })

  it('separates disabled waking from an unwakeable receiver', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    const tool = ctx.tools.get('interconnect_send')!
    const value = { delivered: false, instance: 'peer', reason: 'session-not-live' as const }
    const disabled = tool.output.render(
      { instanceId: 'peer', sessionId: 'sess-gone', text: 'hi', resume: false },
      value,
    ) as { text: string }[]
    expect(disabled[0]!.text).toContain('waking was disabled')
    expect(disabled[0]!.text).toContain('not delivered to any other session')
    const unwakeable = tool.output.render({ instanceId: 'peer', sessionId: 'sess-gone', text: 'hi' }, value) as { text: string }[]
    expect(unwakeable[0]!.text).toContain('could not be woken')
    expect(unwakeable[0]!.text).not.toContain('set resume')
    await dispose()
  })

  it('renders an unreachable peer without blaming the target session', async () => {
    const interconnect = fakeInterconnect({
      send: vi.fn(async () => ({
        delivered: false,
        instance: 'self',
        reason: 'unreachable' as const,
      })),
    })
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_send')!
    const value = await tool.execute(
      { instanceId: 'peer', sessionId: 'sess-1', text: 'hi' },
      { signal: new AbortController().signal } as never,
    )
    const rendered = tool.output.render({ instanceId: 'peer', sessionId: 'sess-1', text: 'hi' }, value as never)
    const text = (rendered as { type: 'text'; text: string }[])[0]!.text
    expect(text).toContain('did not answer')
    expect(text).toContain('retrying may succeed')
    // An unreachable peer is a delivery outcome, not a liveness claim about the target.
    expect(text).not.toContain('no live session')
    await dispose()
  })

  it('forwards an explicit delivery mode to the service and reports it back', async () => {
    const interconnect = fakeInterconnect({
      send: vi.fn(async (): Promise<SendResult> => ({ delivered: true, instance: 'peer', delivery: 'steer' })),
    })
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_send')!
    const value = await tool.execute(
      { instanceId: 'peer', sessionId: 'sess-1', text: 'urgent', delivery: 'steer' },
      { signal: new AbortController().signal } as never,
    )
    // oxlint-disable-next-line typescript/unbound-method -- mock arrow, no `this`
    expect(interconnect.send).toHaveBeenCalledWith({
      instanceId: 'peer',
      sessionId: 'sess-1',
      text: 'urgent',
      delivery: 'steer',
      resume: true,
    })
    expect(value).toEqual({ delivered: true, instance: 'peer', delivery: 'steer' })
    await dispose()
  })

  it('omits the delivery key entirely when the caller passes no mode', async () => {
    const interconnect = fakeInterconnect()
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_send')!
    await tool.execute(
      { instanceId: 'peer', sessionId: 'sess-1', text: 'hi' },
      { signal: new AbortController().signal } as never,
    )
    // An explicit `delivery: undefined` would serialize into the wire payload and
    // fail the receiver's schema, so the key must be absent rather than undefined.
    // oxlint-disable-next-line typescript/unbound-method -- mock arrow, no `this`
    const mock = interconnect.send as unknown as { mock: { calls: [Record<string, unknown>][] } }
    expect('delivery' in mock.mock.calls[0]![0]).toBe(false)
    await dispose()
  })

  it('reports unreachable when the peer pongs nothing', async () => {
    const interconnect = fakeInterconnect({ ping: vi.fn(async () => undefined) })
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_ping')!
    const value = await tool.execute(
      { instanceId: 'peer' },
      { signal: new AbortController().signal } as never,
    )
    // The peer is configured, so the answer is "silent", not "no such peer".
    expect(value).toEqual({ reachable: false, configured: true })
    await dispose()
  })

  it('reports an id this instance does not configure as unconfigured, not unreachable', async () => {
    const interconnect = fakeInterconnect({
      ping: vi.fn(async () => undefined),
      peers: vi.fn(() => []),
    })
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_ping')!
    const value = await tool.execute(
      { instanceId: 'typo-peer' },
      { signal: new AbortController().signal } as never,
    )
    expect(value).toEqual({ reachable: false, configured: false })
    const rendered = tool.output.render({ instanceId: 'typo-peer' }, value as never)
    const text = (rendered as { text: string }[])[0]!.text
    expect(text).toContain('not configured')
    // No retry can help, so the retry advice must not appear for this case.
    expect(text).not.toContain('retrying may succeed')
    await dispose()
  })

  it('reports reachable with the peer instance when ping succeeds', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    const tool = ctx.tools.get('interconnect_ping')!
    const value = await tool.execute(
      { instanceId: 'peer' },
      { signal: new AbortController().signal } as never,
    )
    expect(value).toEqual({ reachable: true, instance: 'peer' })
    await dispose()
  })

  it('registers interconnect_list and returns the peer session rows', async () => {
    const interconnect = fakeInterconnect()
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_list')!
    expect(tool.name).toBe('interconnect_list')
    const value = await tool.execute(
      { instanceId: 'peer' },
      { signal: new AbortController().signal } as never,
    )
    // oxlint-disable-next-line typescript/unbound-method -- mock arrow, no `this`
    expect(interconnect.list).toHaveBeenCalledWith('peer')
    expect(value).toEqual({
      reachable: true,
      instance: 'peer',
      sessions: [
        { sessionId: 'sess-1', title: 'first', status: 'idle' },
        { sessionId: 'sess-2' },
      ],
    })
    await dispose()
  })

  it('omits absent title and status keys instead of sending explicit undefined', async () => {
    // The wire schema forbids additional/undefined properties, so an untitled
    // row must not carry the key at all.
    const interconnect = fakeInterconnect({
      list: vi.fn(async () => ({ instance: 'peer', sessions: [{ sessionId: 'bare' }] })),
    })
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_list')!
    const value = await tool.execute(
      { instanceId: 'peer' },
      { signal: new AbortController().signal } as never,
    ) as { sessions: Record<string, unknown>[] }
    expect('title' in value.sessions[0]!).toBe(false)
    expect('status' in value.sessions[0]!).toBe(false)
    await dispose()
  })

  it('reports unreachable from interconnect_list when the peer answers nothing', async () => {
    const interconnect = fakeInterconnect({ list: vi.fn(async () => undefined) })
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_list')!
    const value = await tool.execute(
      { instanceId: 'peer' },
      { signal: new AbortController().signal } as never,
    )
    expect(value).toEqual({ reachable: false, configured: true })
    await dispose()
  })

  it('lists the configured peers with their link state', async () => {
    const interconnect = fakeInterconnect({
      peers: vi.fn(() => [
        { instanceId: 'peer-a', origin: 'http://127.0.0.1:13080', link: 'up' as const },
        { instanceId: 'peer-b', origin: 'http://127.0.0.1:13081', link: 'down' as const },
      ]),
    })
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_peers')!
    expect(tool.name).toBe('interconnect_peers')
    const value = await tool.execute({}, { signal: new AbortController().signal } as never)
    expect(value).toEqual({
      peers: [
        { instanceId: 'peer-a', origin: 'http://127.0.0.1:13080', link: 'up' },
        { instanceId: 'peer-b', origin: 'http://127.0.0.1:13081', link: 'down' },
      ],
    })
    const rendered = tool.output.render({}, value as never)
    expect((rendered as { text: string }[])[0]!.text)
      .toBe('peer-a  http://127.0.0.1:13080  [up]\npeer-b  http://127.0.0.1:13081  [down]')
    await dispose()
  })

  it('renders an empty peer list as a configuration gap with its fix', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect({ peers: vi.fn(() => []) }))
    const tool = ctx.tools.get('interconnect_peers')!
    const rendered = tool.output.render({}, { peers: [] })
    const text = (rendered as { text: string }[])[0]!.text
    expect(text).toContain('no peers configured')
    expect(text).toContain('peers mapping')
    await dispose()
  })

  it('reports a healthy diagnosis through the doctor tool', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    const tool = ctx.tools.get('interconnect_doctor')!
    expect(tool.name).toBe('interconnect_doctor')
    const value = await tool.execute({}, { signal: new AbortController().signal } as never)
    expect(value).toMatchObject({ ok: true, instanceId: 'self', token: 'configured' })
    const text = (tool.output.render({}, value as never) as { text: string }[])[0]!.text
    expect(text).toContain('interconnect doctor: OK')
    expect(text).toContain('token: configured')
    expect(text).toContain('peer  fixed  http://127.0.0.1:13080  [up]')
    await dispose()
  })

  it('renders a failing diagnosis with the last error, retries and hints', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect({
      diagnose: vi.fn(async () => ({
        ok: false,
        instanceId: 'self',
        token: 'missing' as const,
        webServer: { available: false },
        requestTimeoutMs: 10000,
        delivery: 'followup' as const,
        allowResume: true,
        peers: [{
          instanceId: 'self',
          origin: 'self',
          link: 'down' as const,
          kind: 'self' as const,
          lastError: 'no listening webServer port',
          retries: 2,
          nextRetryAt: 1700000000000,
        }],
        hints: ['DSH_INTERCONNECT_TOKEN is not configured', 'peer "self" is a self route'],
      })),
    }))
    const tool = ctx.tools.get('interconnect_doctor')!
    const value = await tool.execute({}, { signal: new AbortController().signal } as never)
    const text = (tool.output.render({}, value as never) as { text: string }[])[0]!.text
    expect(text).toContain('interconnect doctor: issues found')
    expect(text).toContain('web server: not listening (headless)')
    expect(text).toContain('last error: no listening webServer port')
    expect(text).toContain('retries: 2')
    expect(text).toContain('hints:')
    await dispose()
  })

  it('mints a pairing code through the pair tool', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    const tool = ctx.tools.get('interconnect_pair')!
    const value = await tool.execute(
      { origin: 'http://127.0.0.1:13080' },
      { signal: new AbortController().signal } as never,
    )
    expect(value).toMatchObject({
      role: 'start',
      selfInstanceId: 'self',
      origin: 'http://127.0.0.1:13080',
      code: 'offer-code',
    })
    const text = (tool.output.render({}, value as never) as { text: string }[])[0]!.text
    expect(text).toContain('pairing code')
    expect(text).toContain('offer-code')
    await dispose()
  })

  it('joins with a code and returns a live-only warning when nothing persists', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    const tool = ctx.tools.get('interconnect_pair')!
    const value = await tool.execute(
      { code: 'offer-code', origin: 'http://127.0.0.1:13081' },
      { signal: new AbortController().signal } as never,
    )
    expect(value).toMatchObject({
      role: 'join',
      peer: { instanceId: 'peer', origin: 'http://127.0.0.1:13080' },
      code: 'response-code',
      persisted: false,
    })
    const text = (tool.output.render({}, value as never) as { text: string }[])[0]!.text
    expect(text).toContain('paired with peer')
    expect(text).toContain('response code')
    expect(text).toContain('live-only')
    await dispose()
  })

  it('renders a completed pairing without a response code', async () => {
    const interconnect = fakeInterconnect({
      acceptPairingCode: vi.fn(async () => ({
        role: 'complete' as const,
        peer: { instanceId: 'peer', origin: 'http://127.0.0.1:13080' },
        persisted: true,
      })),
    })
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_pair')!
    const value = await tool.execute(
      { code: 'response-code' },
      { signal: new AbortController().signal } as never,
    )
    expect(value).toMatchObject({ role: 'complete', persisted: true })
    const text = (tool.output.render({}, value as never) as { text: string }[])[0]!.text
    expect(text).toContain('paired with peer')
    expect(text).not.toContain('response code')
    await dispose()
  })

  it('registers interconnect_reply and dispatches the local-session reply to the service', async () => {
    const interconnect = fakeInterconnect()
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_reply')!
    expect(tool.name).toBe('interconnect_reply')
    const value = await tool.execute(
      { text: 'hi back' },
      { agent: { session: { id: 'local-sess' } }, signal: new AbortController().signal } as never,
    )
    // oxlint-disable-next-line typescript/unbound-method -- mock arrow, no `this`
    expect(interconnect.reply).toHaveBeenCalledWith({ sessionId: 'local-sess', text: 'hi back', resume: true })
    expect(value).toEqual({ delivered: true, instance: 'peer' })
    await dispose()
  })

  it('forwards an explicit delivery mode on a reply and reports it back', async () => {
    const interconnect = fakeInterconnect({
      reply: vi.fn(async (): Promise<SendResult> => ({ delivered: true, instance: 'peer', delivery: 'inject' })),
    })
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_reply')!
    const value = await tool.execute(
      { text: 'quiet reply', delivery: 'inject' },
      { agent: { session: { id: 'local-sess' } }, signal: new AbortController().signal } as never,
    )
    // oxlint-disable-next-line typescript/unbound-method -- mock arrow, no `this`
    expect(interconnect.reply).toHaveBeenCalledWith({
      sessionId: 'local-sess',
      text: 'quiet reply',
      delivery: 'inject',
      resume: true,
    })
    expect(value).toEqual({ delivered: true, instance: 'peer', delivery: 'inject' })
    await dispose()
  })

  it('omits the delivery key on a reply when the caller passes no mode', async () => {
    const interconnect = fakeInterconnect()
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_reply')!
    await tool.execute(
      { text: 'plain' },
      { agent: { session: { id: 'local-sess' } }, signal: new AbortController().signal } as never,
    )
    // oxlint-disable-next-line typescript/unbound-method -- mock arrow, no `this`
    const mock = interconnect.reply as unknown as { mock: { calls: [Record<string, unknown>][] } }
    expect('delivery' in mock.mock.calls[0]![0]).toBe(false)
    await dispose()
  })

  it('renders no-sender-known distinctly for a reply with no recorded sender', async () => {
    const interconnect = fakeInterconnect({
      reply: vi.fn(async () => ({
        delivered: false,
        instance: 'peer',
        reason: 'no-sender-known' as const,
      })),
    })
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_reply')!
    const args = { text: 'hello?' }
    const value = await tool.execute(args, { agent: { session: { id: 'local-sess' } }, signal: new AbortController().signal } as never)
    const rendered = tool.output.render(args, value as never)
    const text = (rendered as { text: string }[])[0]!.text
    expect(text).toContain('no sender identity is known to reply to')
    expect(value).toEqual({ delivered: false, instance: 'peer', reason: 'no-sender-known' })
    await dispose()
  })

  it('attaches the session identity as sender on interconnect_send', async () => {
    const interconnect = fakeInterconnect({
      selfSender: vi.fn((sessionId: string) => ({
        instanceId: 'me',
        sessionId,
      })),
    })
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_send')!
    // The executing agent is the session that sends, so its id becomes the
    // reply target the peer can use.
    const agent = { session: { id: 'sender-sess' } }
    await tool.execute(
      { instanceId: 'peer', sessionId: 'sess-1', text: 'hi' },
      { agent, signal: new AbortController().signal } as never,
    )
    // oxlint-disable-next-line typescript/unbound-method -- mock arrow, no `this`
    expect(interconnect.selfSender).toHaveBeenCalledWith('sender-sess')
    // oxlint-disable-next-line typescript/unbound-method -- mock arrow, no `this`
    expect(interconnect.send).toHaveBeenCalledWith({
      instanceId: 'peer',
      sessionId: 'sess-1',
      text: 'hi',
      sender: { instanceId: 'me', sessionId: 'sender-sess' },
      resume: true,
    })
    await dispose()
  })

  it('attaches no sender when no executing agent supplies a session', async () => {
    // `interconnect_reply` refuses this same precondition, and an empty session
    // id would become a reply target the peer can never reach.
    const interconnect = fakeInterconnect()
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_send')!
    await tool.execute(
      { instanceId: 'peer', sessionId: 'sess-1', text: 'hi' },
      { signal: new AbortController().signal } as never,
    )
    // oxlint-disable-next-line typescript/unbound-method -- mock arrow, no `this`
    const mock = interconnect.send as unknown as { mock: { calls: [Record<string, unknown>][] } }
    expect(mock.mock.calls[0]![0]).not.toHaveProperty('sender')
    // oxlint-disable-next-line typescript/unbound-method -- mock arrow, no `this`
    expect(interconnect.selfSender).not.toHaveBeenCalled()
    await dispose()
  })
})

describe('tool-interconnect rendering', () => {
  it('renders a delivered send with and without the delivery mode', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    const tool = ctx.tools.get('interconnect_send')!
    const args = { instanceId: 'peer', sessionId: 'sess-1', text: 'hi' }
    const plain = tool.output.render(args, { delivered: true, instance: 'peer' })
    expect((plain as { text: string }[])[0]!.text).toBe('delivered to peer')
    const steered = tool.output.render(args, { delivered: true, instance: 'peer', delivery: 'steer' })
    expect((steered as { text: string }[])[0]!.text).toBe('delivered to peer via steer')
    await dispose()
  })

  it.each([
    ['interconnect_send', 'delivered to'],
    ['interconnect_reply', 'replied to'],
  ] as const)('renders the effective mode for a downgraded steer in %s', async (name, verb) => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    const args = name === 'interconnect_send'
      ? { instanceId: 'peer', sessionId: 'sess-1', text: 'hi', delivery: 'steer' }
      : { text: 'hi', delivery: 'steer' }
    const receipt = { delivered: true, instance: 'peer', delivery: 'followup' }
    expect(ctx.tools.get(name)!.output.render(args, receipt)).toEqual([
      { type: 'text', text: `${verb} peer via followup` },
    ])
    await dispose()
  })

  it('renders ping reachable and a silent configured peer distinctly', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    const tool = ctx.tools.get('interconnect_ping')!
    const args = { instanceId: 'peer' }
    const reachable = tool.output.render(args, { reachable: true, instance: 'peer' })
    expect((reachable as { text: string }[])[0]!.text).toBe('reachable: peer')
    const unknown = tool.output.render(args, { reachable: true })
    expect((unknown as { text: string }[])[0]!.text).toBe('reachable: (unknown instance)')
    const silent = tool.output.render(args, { reachable: false, configured: true })
    const silentText = (silent as { text: string }[])[0]!.text
    expect(silentText).toContain('gave no usable answer')
    expect(silentText).toContain('retrying may succeed')
    const unconfigured = tool.output.render(args, { reachable: false, configured: false })
    const unconfiguredText = (unconfigured as { text: string }[])[0]!.text
    expect(unconfiguredText).toContain('not configured')
    expect(unconfiguredText).not.toContain('retrying may succeed')
    await dispose()
  })

  it('marks a full listing as possibly truncated', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    const tool = ctx.tools.get('interconnect_list')!
    const args = { instanceId: 'peer' }
    const rows = Array.from(
      { length: MAX_LISTED_SESSIONS },
      (_unused, index) => ({ sessionId: `s-${String(index)}` }),
    )
    const full = tool.output.render(args, { reachable: true, instance: 'peer', sessions: rows })
    const fullText = (full as { text: string }[])[0]!.text
    expect(fullText).toContain('possibly more live sessions')
    const short = tool.output.render(args, { reachable: true, instance: 'peer', sessions: rows.slice(1) })
    expect((short as { text: string }[])[0]!.text).not.toContain('possibly more live sessions')
    await dispose()
  })

  it('renders interconnect_list rows including absent title/status', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    const tool = ctx.tools.get('interconnect_list')!
    const args = { instanceId: 'peer' }
    const unconfigured = tool.output.render(args, { reachable: false, configured: false })
    const unconfiguredText = (unconfigured as { text: string }[])[0]!.text
    expect(unconfiguredText).toContain('not configured')
    expect(unconfiguredText).not.toContain('retrying may succeed')
    const empty = tool.output.render(args, { reachable: true, instance: 'peer', sessions: [] })
    expect((empty as { text: string }[])[0]!.text).toBe('no live sessions on peer')
    const rows = tool.output.render(args, {
      reachable: true,
      instance: 'peer',
      sessions: [
        { sessionId: 'sess-1', title: 'first', status: 'idle' },
        { sessionId: 'sess-2' },
      ],
    })
    expect((rows as { text: string }[])[0]!.text).toBe('sess-1 first [idle]\nsess-2')
    await dispose()
  })

  it('renders each interconnect_reply failure reason distinctly', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    const tool = ctx.tools.get('interconnect_reply')!
    const args = { text: 'hello?' }
    const delivered = tool.output.render(args, { delivered: true, instance: 'peer' })
    expect((delivered as { text: string }[])[0]!.text).toBe('replied to peer')
    const steered = tool.output.render(args, { delivered: true, instance: 'peer', delivery: 'inject' })
    expect((steered as { text: string }[])[0]!.text).toBe('replied to peer via inject')
    const owned = tool.output.render(args, { delivered: false, instance: 'peer', reason: 'session-owned-by-subagent' })
    expect((owned as { text: string }[])[0]!.text).toContain('parent agent owns delivery')
    const unreachable = tool.output.render(args, { delivered: false, instance: 'peer', reason: 'unreachable' })
    expect((unreachable as { text: string }[])[0]!.text).toContain('did not answer')
    const unconfigured = tool.output.render(args, { delivered: false, instance: 'peer', reason: 'peer-not-configured' })
    const unconfiguredText = (unconfigured as { text: string }[])[0]!.text
    expect(unconfiguredText).toContain('configures no peer')
    // Adding the peer is the fix, so a retry must not be suggested.
    expect(unconfiguredText).not.toContain('retrying may succeed')
    const refused = tool.output.render(args, { delivered: false, instance: 'peer', reason: 'resume-refused' })
    expect((refused as { text: string }[])[0]!.text).toContain('does not allow waking')
    const failed = tool.output.render(args, { delivered: false, instance: 'peer', reason: 'resume-failed' })
    expect((failed as { text: string }[])[0]!.text).toContain('could not wake')
    const notLive = tool.output.render(args, { delivered: false, instance: 'peer', reason: 'session-not-live' })
    expect((notLive as { text: string }[])[0]!.text).toContain('session is not live')
    await dispose()
  })
})

describe('tool-interconnect list and reply optionals', () => {
  it('renders an interconnect_list answer with no sessions or instance', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    const tool = ctx.tools.get('interconnect_list')!
    const rendered = tool.output.render({ instanceId: 'peer' }, { reachable: true })
    expect((rendered as { text: string }[])[0]!.text).toBe('no live sessions on (unknown instance)')
    await dispose()
  })

  it('defaults resume on for a reply and forwards an explicit false', async () => {
    const interconnect = fakeInterconnect()
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_reply')!
    const exec = { agent: { session: { id: 'local-sess' } }, signal: new AbortController().signal } as never
    await tool.execute({ text: 'default wake' }, exec)
    // oxlint-disable-next-line typescript/unbound-method -- mock arrow, no `this`
    const mock = interconnect.reply as unknown as { mock: { calls: [Record<string, unknown>][] } }
    expect(mock.mock.calls[0]![0].resume).toBe(true)
    await tool.execute({ text: 'leave asleep', resume: false }, exec)
    expect(mock.mock.calls[1]![0].resume).toBe(false)
    await dispose()
  })

  it('forwards an explicit resume on a reply', async () => {
    const interconnect = fakeInterconnect()
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_reply')!
    await tool.execute(
      { text: 'wake them', resume: true },
      { agent: { session: { id: 'local-sess' } }, signal: new AbortController().signal } as never,
    )
    // oxlint-disable-next-line typescript/unbound-method -- mock arrow, no `this`
    expect(interconnect.reply).toHaveBeenCalledWith({
      sessionId: 'local-sess',
      text: 'wake them',
      resume: true,
    })
    await dispose()
  })
})

describe('tool-interconnect Loader shape', () => {
  it('has the namespace-plugin export shape (no stray default) so the Loader keeps name/inject/apply', () => {
    // Postmortem 0001 guard: a stray `export default apply` would collapse the
    // module via unwrapExports (`exports.default ?? exports`), drop `inject`,
    // and crash at load. Guard the shape directly.
    expect('default' in toolInterconnect).toBe(false)
    expect(toolInterconnect.name).toBe('tool-interconnect')
    expect(toolInterconnect.inject).toEqual(['interconnect', 'tools'])

    const loader = Object.create(Loader.prototype) as Loader
    const unwrapped = loader.unwrapExports(toolInterconnect) as Record<string, unknown>
    expect(unwrapped).toBe(toolInterconnect)
    expect(unwrapped.name).toBe('tool-interconnect')
    expect(unwrapped.inject).toEqual(['interconnect', 'tools'])
    expect(typeof unwrapped.apply).toBe('function')
  })
})

describe('tool-interconnect reply without an executing agent', () => {
  it('answers no-sender-known when no agent executes the call', async () => {
    const { ctx, dispose } = await mounted(fakeInterconnect())
    const tool = ctx.tools.get('interconnect_reply')!
    const value = await tool.execute(
      { text: 'hi' },
      { signal: new AbortController().signal } as never,
    )
    expect(value).toEqual({ delivered: false, instance: 'unknown', reason: 'no-sender-known' })
    await dispose()
  })
})

describe('tool-interconnect cancellation', () => {
  it('rejects a pending call when the agent signal fires', async () => {
    const interconnect = fakeInterconnect({
      ping: vi.fn(() => new Promise<never>(() => {})), // never settles
    })
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_ping')!
    const controller = new AbortController()
    const pending = tool.execute(
      { instanceId: 'peer' },
      { signal: controller.signal } as never,
    )
    controller.abort()
    await expect(pending).rejects.toThrow(/aborted/)
    await dispose()
  })

  it('rejects immediately when the signal is already aborted', async () => {
    const interconnect = fakeInterconnect()
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_send')!
    const controller = new AbortController()
    controller.abort()
    await expect(tool.execute(
      { instanceId: 'peer', sessionId: 's', text: 'hi' },
      { signal: controller.signal } as never,
    )).rejects.toThrow(/aborted/)
    // A nullish abort reason falls back to a generic 'aborted' error.
    const controllerNull = new AbortController()
    controllerNull.abort(null)
    await expect(tool.execute(
      { instanceId: 'peer', sessionId: 's', text: 'hi' },
      { signal: controllerNull.signal } as never,
    )).rejects.toThrow(/aborted/)
    await dispose()
  })
})

describe('tool-interconnect service rejection', () => {
  it('propagates a service rejection through raceSignal', async () => {
    const interconnect = fakeInterconnect({
      send: vi.fn(async () => { throw new Error('link lost') }),
    })
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_send')!
    await expect(tool.execute(
      { instanceId: 'peer', sessionId: 's', text: 'hi' },
      { signal: new AbortController().signal } as never,
    )).rejects.toThrow('link lost')
    await dispose()
  })
})

describe('tool-interconnect raceSignal edge reasons', () => {
  it('uses the abort reason when it is not an Error', async () => {
    const interconnect = fakeInterconnect({
      ping: vi.fn(() => new Promise<never>(() => {})), // never settles
    })
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_ping')!
    const controller = new AbortController()
    const pending = tool.execute(
      { instanceId: 'peer' },
      { signal: controller.signal } as never,
    )
    controller.abort('plain-reason')
    await expect(pending).rejects.toThrow(/plain-reason/)
    await dispose()
  })

  it('wraps a non-Error service rejection', async () => {
    const interconnect = fakeInterconnect({
      list: vi.fn(async () => { throw 'string failure' }),
    })
    const { ctx, dispose } = await mounted(interconnect)
    const tool = ctx.tools.get('interconnect_list')!
    await expect(tool.execute(
      { instanceId: 'peer' },
      { signal: new AbortController().signal } as never,
    )).rejects.toThrow('string failure')
    await dispose()
  })
})
