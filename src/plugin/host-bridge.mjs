/**
 * DSH host bridge for the associative-memory provider shell (provider-private, 2026-12-30).
 *
 * fish 1.3.5 gives a provider a fishMemory service and a descriptor with
 * read-only `sessionContext` / `beforeMemoryStep` / `contextForStep`, but the
 * provider has no host injection or tool dispatch hook of its own. This module
 * wires the DSH side without touching fish config or memory.backend:
 *
 *   - wraps `provider.registerConsumer(descriptor)` synchronously to remember
 *     the real descriptor + handle (and removes it on handle.dispose);
 *   - subscribes to `agent/pre-step`: after the host's decision is ready it
 *     calls `descriptor.beforeMemoryStep` (fish binds the session and calls the
 *     not-yet-wired handle.ingest placeholder), then
 *     `handle.internal.projectForStep`, and injects the returned provider text
 *     as a user message sourced `plugin:dsh-fish-associative-memory` (fish skips that
 *     prefix when ingesting, so it is never fed back). Any failure returns the
 *     original decision unchanged;
 *   - FM-04: BEFORE calling projectForStep it re-asks the HOST for the current
 *     turn's effective prefetch switch and audience verdict. Only an explicit
 *     prefetch=true plus an audience object with ownerOnly===true allows the
 *     automatic projection. A missing/throwing/invalid policy or verdict
 *     skips the injection (fail closed); the host's beforeMemoryStep (session
 *     binding + ingest) still runs.
 *   - registers the `assocmem_touch` DSH tool (fish's own approvedTools
 *     whitelist still decides whether the model sees it), forwarding to the
 *     gated `handle.internal.assocmem_touch` with the execution's session id
 *     and the descriptor's read-only sessionContext.
 *
 * No I/O, no timers, no dependencies; everything is in-memory host glue.
 */

import { randomUUID } from 'node:crypto';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Normalize a Cordis tool/on/inject registration return into a disposer. */
function toDisposer(handle) {
  return () => {
    try {
      const result = typeof handle === 'function' ? handle() : handle?.dispose?.();
      if (result && typeof result.then === 'function') Promise.resolve(result).catch(() => {});
    } catch { /* best effort */ }
  };
}

/** Session id from a host pre-step payload or a tool execution context. */
export function sessionIdOf(value) {
  const candidates = [
    value?.agent?.session?.header?.id,
    value?.agent?.session?.id,
    value?.session?.header?.id,
    value?.session?.id,
    value?.sessionId,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return null;
}

/** Latest human (non-plugin) text in the decision's messages, bounded. */
export function latestHumanText(messages, acceptHuman = null) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || message.role !== 'user') continue;
    const kind = String(message.source?.kind || '');
    if (kind.startsWith('plugin:')) continue;
    if (typeof acceptHuman === 'function') {
      try { if (acceptHuman(message) !== true) continue; } catch { continue; }
    }
    if (!Array.isArray(message.content)) continue;
    const text = message.content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim();
    if (text.length > 0) return text.slice(0, 4000);
  }
  return '';
}

function jsonSafe(value) {
  try {
    return JSON.parse(JSON.stringify(value ?? {}));
  } catch {
    return { ok: false, code: 'UNAVAILABLE', detail: 'non-serializable result' };
  }
}

function touchResultSchema() {
  return {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      applied: { type: 'boolean' },
      replayed: { type: 'boolean' },
      code: { type: 'string' },
      detail: { type: 'string' },
      reason: { type: 'string' },
      recordId: { type: 'string' },
      touchId: { type: 'string' },
      via: { type: 'string' },
      attestation: { type: 'string' },
      curiosityState: { type: 'string' },
      errors: { type: 'array', items: { type: 'string' } },
    },
    required: ['ok'],
  };
}

/**
 * Build the DSH tool definition. `getConsumer(sessionId)` returns the
 * registered `{descriptor, handle}` or null.
 */
export function buildTouchTool(getConsumer) {
  return {
    name: 'assocmem_touch',
    description:
      '记一次对已经展示过的记忆的 curiosity touch（成功才续期；via=explore 需要本轮的 inquiry/evidence；'
      + 'via=self_recall 只接受本轮凭线索想起的记录）。只由宿主按会话授权调用。',
    parameters: {
      type: 'object',
      properties: {
        recordId: { type: 'string', description: '被 touch 的记忆记录 id' },
        via: { type: 'string', enum: ['explore', 'self_recall'], description: '线索探索或自己想起' },
        success: { type: 'boolean', description: '是否确实使用了这条记忆' },
        sourceRef: { type: 'string', description: '成功时必须给出来源引用' },
        inquiryId: { type: 'string', description: '本轮 inquiry id（explore 时）' },
        evidenceId: { type: 'string', description: '本轮 evidence id（explore 时）' },
        associationId: { type: 'string', description: '本轮联想候选 id（可选）' },
        attemptId: { type: 'string', description: '幂等尝试 id；省略时用宿主调用 id' },
      },
      required: ['recordId', 'via', 'success', 'sourceRef'],
    },
    output: {
      schema: touchResultSchema(),
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value ?? { ok: false }) }];
      },
    },
    async execute(args = {}, exec = {}) {
      try {
        const sessionId = sessionIdOf(exec);
        if (!sessionId) {
          return { ok: false, code: 'NOT_OWNER', reason: 'no session id', applied: false, replayed: false };
        }
        const consumer = getConsumer(sessionId);
        if (!consumer) {
          return { ok: false, code: 'NOT_OWNER', reason: 'no associative-memory consumer', applied: false, replayed: false };
        }
        let context = null;
        try {
          context = typeof consumer.descriptor.sessionContext === 'function'
            ? consumer.descriptor.sessionContext(sessionId)
            : null;
        } catch {
          context = null;
        }
        if (context?.channelId !== 'owner:desk') {
          return { ok: false, code: 'NOT_OWNER', reason: 'unverified-fish-context', applied: false, replayed: false };
        }
        const input = {
          ...(isPlainObject(args) ? args : {}),
          sessionId,
          ...(context === null ? {} : { context }),
        };
        if (typeof input.attemptId !== 'string' || input.attemptId.length === 0) {
          input.attemptId = String(exec?.callId || randomUUID());
        }
        const out = await consumer.handle.internal.assocmem_touch(input);
        return jsonSafe(out);
      } catch (error) {
        return {
          ok: false,
          code: 'UNAVAILABLE',
          detail: String(error?.message || error),
          applied: false,
          replayed: false,
        };
      }
    },
  };
}

/**
 * Opt-in P0 tool. It does not tell Fish what to remember: Fish supplies its
 * own curiosity verdict and words. The owner/session gate and Write Gate
 * decide eligibility, never a keyword/importance classifier. No generic
 * write or owner-anchor action is exposed by this tool.
 */
export function buildSubjectiveChoiceTool(getConsumer, audienceAllowed) {
  const string = { type: 'string' };
  return {
    name: 'assocmem_choose',
    description: '仅当你自己想留下、理解或继续探索某段经历时使用。可先 open_question，随后 appraise_and_commit，明确说出自己的 curious=true/false 与 herWords。没有记忆配额，也不必因为主人说了一件事就记住；不要假称好奇。不能代主人设锚点，敏感记忆仍须主人确认。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['open_question', 'appraise_and_commit'] },
        questionId: string,
        shortTermId: {type:'string',description:'可选：从 assocmem_recent 主动选择的短期候选，仅用于 appraise_and_commit'},
        herWords: { type: 'string', description: '你的原话，而不是复述整段会话' },
        whyInteresting: string,
        whyNow: string,
        gap: { type:'object', properties:{known:{type:'array',items:string},missing:string,guesses:{type:'array',items:string}},required:['known','missing','guesses'],additionalProperties:false },
        curious: { type:'boolean', description:'你是否真的愿意记住或继续探索' },
        decision: { type:'string', enum:['commit','skip','park','retry'] },
        candidate: { type:'object', properties:{kind:{type:'string',enum:['episodic','semantic','procedural','prospective']},gist:string},required:['kind','gist'],additionalProperties:false },
        domain: {type:'string',enum:['shared','task','self','world']},
        resolved: {type:'boolean'},
      },
      required: ['action','herWords'],
      additionalProperties: false,
    },
    output: {
      schema: { type:'object', properties:{ ok:{type:'boolean'}, code:string, detail:string, questionId:string, recordId:{type:['string','null']}, cardId:string, pending:{type:'boolean'}, replayed:{type:'boolean'} }, required:['ok'] },
      render(_args,value){return [{type:'text',text:JSON.stringify(value??{ok:false})}];},
    },
    async execute(args={}, exec={}) {
      try {
        const sessionId=sessionIdOf(exec);
        const consumer=getConsumer(sessionId);
        if (!consumer || typeof audienceAllowed!=='function'
            || await audienceAllowed(exec,sessionId,consumer)!==true
            || getConsumer(sessionId)!==consumer) return {ok:false, code:'NOT_OWNER'};
        const context=consumer.descriptor.sessionContext?.(sessionId);
        if (context?.channelId!=='owner:desk') return {ok:false, code:'NOT_OWNER'};
        if (!isPlainObject(args) || !['open_question','appraise_and_commit'].includes(args.action)
            || typeof args.herWords!=='string' || args.herWords.length>8000) return {ok:false,code:'INVALID'};
        const request={opKey:'assocmem-choose:'+String(exec.callId || randomUUID()),herWords:args.herWords};
        // Forward only explicitly supported fields. No identity, scores,
        // confidence, anchorKind, evidence or owner confirmation from args.
        const fields=args.action==='open_question'
          ? ['whyInteresting','whyNow','gap']
          : ['questionId','curious','decision','candidate','domain','resolved'];
        if (args.action==='appraise_and_commit' && typeof args.curious!=='boolean') return {ok:false,code:'INVALID',detail:'explicit curiosity decision required'};
        for (const field of fields) if (Object.hasOwn(args,field)) request[field]=args[field];
        if(args.shortTermId!==undefined){
          if(args.action!=='appraise_and_commit'||typeof args.shortTermId!=='string'||!consumer.handle.internal?.shortTerm?.choose)return {ok:false,code:'INVALID'};
          return jsonSafe(await consumer.handle.internal.shortTerm.choose({sessionId,context,id:args.shortTermId,request}));
        }
        return jsonSafe(await consumer.handle.write({sessionId,context,action:args.action,request}));
      } catch (error) {
        return {ok:false,code:'UNAVAILABLE',detail:String(error?.message||error)};
      }
    },
  };
}

/** Voluntary review of volatile recent experiences. Profile cues never
 * imply that a record should be written or automatically change confidence. */
export function buildShortTermTool(getConsumer,audienceAllowed){
  return {
    name:'assocmem_recent',
    description:'仅当你自己愿意回顾最近经历时使用。list 可按虚拟性格关注顺序 attention 或纯时间 recent 查看；性格提示不是命令。可用 get 查看候选或 discard/clear 放下它们。若你自己想保留，先 open_question 再 assocmem_choose(appraise_and_commit, shortTermId)，写出自己的判断。未选择内容自动过期，不是长期记忆。',
    parameters:{type:'object',properties:{action:{type:'string',enum:['list','get','discard','clear']},id:{type:'string'},query:{type:'string'},order:{type:'string',enum:['attention','recent']},limit:{type:'integer',minimum:1,maximum:32},offset:{type:'integer',minimum:0}},required:['action'],additionalProperties:false},
    output:{schema:{type:'object',properties:{ok:{type:'boolean'},items:{type:'array',items:{type:'object'}},item:{type:'object'},profile:{type:'object'},code:{type:'string'},discarded:{type:['boolean','integer']},total:{type:'integer'},nextOffset:{type:['integer','null']}},required:['ok']},
      render(_args,value){return [{type:'text',text:JSON.stringify(value??{ok:false})}];}},
    async execute(args={},exec={}){
      try{
        const sessionId=sessionIdOf(exec),consumer=getConsumer(sessionId);
        if(!consumer||typeof audienceAllowed!=='function'||await audienceAllowed(exec,sessionId,consumer)!==true||getConsumer(sessionId)!==consumer)return {ok:false,code:'NOT_OWNER'};
        const context=consumer.descriptor.sessionContext?.(sessionId);
        if(context?.channelId!=='owner:desk')return {ok:false,code:'NOT_OWNER'};
        if(!isPlainObject(args)||!['list','get','discard','clear'].includes(args.action))return {ok:false,code:'INVALID'};
        const port=consumer.handle.internal?.shortTerm;
        if(!port)return {ok:false,code:'UNAVAILABLE'};
        return jsonSafe(await port[args.action]({sessionId,context,id:args.id,query:args.query,order:args.order,limit:args.limit,offset:args.offset}));
      }catch{return {ok:false,code:'UNAVAILABLE'};}
    },
  };
}

/**
 * Install the host bridge on a provider instance.
 *
 * @param {object} ctx Cordis plugin context (on/inject/tools/logger optional)
 * @param {object} provider createAssociativeMemoryProvider() result
 * @param {{
 *   logger?: { warn?: Function, info?: Function },
 *   hostPolicy?: {
 *     prefetchEnabled?: boolean | ((payload: object, info: { sessionId: string }) => boolean|Promise<boolean>),
 *     audienceVerdict?: (payload: object, info: { sessionId: string, tool: string }) =>
 *       ({ ownerOnly?: boolean, room?: string } | Promise<{ ownerOnly?: boolean, room?: string }>),
 *   },
 * }} [options]
 */
export function installHostBridge(ctx, provider, options = {}) {
  const logger = options.logger ?? ctx?.logger;
  const warn = (message) => {
    try { logger?.warn?.(`associative-memory bridge: ${message}`); } catch { /* ignore */ }
  };
  let closed = false;
  const disposers = [];
  const consumers = new Set();
  // FM-04: host-owned injection policy. No policy => no automatic injection:
  // the provider's owner:desk Session Gate is not an audience verdict.
  const hostPolicy = isPlainObject(options?.hostPolicy) ? options.hostPolicy : null;
  // An explicit top-level switch/verdict (e.g. plugin config prefetchEnabled
  // or audienceVerdict) always wins over the default host policy. This matters
  // for an explicit prefetch=false with no audience verdict: it must not be
  // overridden by the default fish policy's (true) prefetch reading.
  const prefetchSource = options?.prefetchEnabled !== undefined
    ? options.prefetchEnabled
    : (hostPolicy === null ? undefined : (hostPolicy.prefetchEnabled ?? hostPolicy.prefetch));
  const audienceSource = typeof options?.audienceVerdict === 'function'
    ? options.audienceVerdict
    : (hostPolicy === null ? undefined : (hostPolicy.audienceVerdict ?? hostPolicy.audience));
  /** sessionId -> last injected `${turnId}\0${text}` key (bounded FIFO). */
  const lastProjection = new Map();
  const stats = {
    preSteps: 0, nonEnter: 0, missingSession: 0, noConsumer: 0,
    beforeErrors: 0, projectErrors: 0, projectNotOk: 0, emptyText: 0,
    deduped: 0, injected: 0, lastTurnId: null,
    injectionBlocked: 0, prefetchBlocked: 0, audienceBlocked: 0,
    audienceUnavailable: 0, hostPolicyMissing: 0, lastBlockedReason: null,
  };

  /**
   * Ask the host, per turn, whether automatic projection is allowed.
   * Fail closed on anything that is not an explicit yes: the provider's
   * owner:desk channel only proves the ledger channel, not the audience.
   */
  async function hostInjectionVerdict(payload, sessionId, consumer) {
    const identity = consumer.identity;
    let perConsumer = null;
    if (typeof options.hostPolicyForConsumer === 'function') {
      try { perConsumer = await options.hostPolicyForConsumer(identity); }
      catch { return { allowed: false, reason: 'host-policy-missing' }; }
      if (!isPlainObject(perConsumer)) return { allowed: false, reason: 'host-policy-missing' };
    }
    const prefetch = options.prefetchEnabled !== undefined ? options.prefetchEnabled
      : perConsumer ? perConsumer.prefetchEnabled ?? perConsumer.prefetch : prefetchSource;
    const audience = typeof options.audienceVerdict === 'function' ? options.audienceVerdict
      : perConsumer ? perConsumer.audienceVerdict ?? perConsumer.audience : audienceSource;
    const info = { sessionId, consumer: identity };
    if (prefetch === undefined && audience === undefined) {
      return { allowed: false, reason: 'host-policy-missing' };
    }
    let enabled;
    try {
      enabled = typeof prefetch === 'function'
        ? await prefetch(payload, info)
        : prefetch;
    } catch {
      return { allowed: false, reason: 'prefetch-unavailable' };
    }
    if (enabled !== true) return { allowed: false, reason: 'prefetch-off' };
    if (typeof audience !== 'function') {
      return { allowed: false, reason: 'audience-unavailable' };
    }
    let verdict;
    try {
      verdict = await audience(payload, { ...info, tool: 'her_recall' });
    } catch {
      return { allowed: false, reason: 'audience-unavailable' };
    }
    if (!verdict || typeof verdict !== 'object' || verdict.ownerOnly !== true) {
      return { allowed: false, reason: 'audience-not-owner-only' };
    }
    return { allowed: true, reason: null, ownerOnly: true };
  }

  // A voluntary choice need not enable automatic prefetch, but still
  // requires a fresh, trusted owner-only audience decision.
  async function hostChoiceAllowed(payload, sessionId, consumer) {
    try {
      let policy = null;
      if (typeof options.hostPolicyForConsumer === 'function') {
        policy = await options.hostPolicyForConsumer(consumer.identity);
        if (!isPlainObject(policy)) return false;
      }
      const audience = typeof options.audienceVerdict === 'function' ? options.audienceVerdict
        : policy ? policy.audienceVerdict ?? policy.audience : audienceSource;
      if (typeof audience !== 'function') return false;
      const verdict=await audience(payload,{sessionId,consumer:consumer.identity,tool:'assocmem_choose'});
      return verdict?.ownerOnly===true;
    } catch { return false; }
  }

  // Capture the real fish descriptor + handle while keeping registerConsumer
  // synchronous and returning the exact handle fish expects.
  if (!provider.__hostBridgeWrapped) {
    const registerConsumer = provider.registerConsumer.bind(provider);
    provider.registerConsumer = (descriptor) => {
      const handle = registerConsumer(descriptor);
      const consumer = { descriptor, handle, identity: Object.freeze({ id: descriptor.id, ownerId: descriptor.ownerId }) };
      if (handle && typeof handle === 'object' && typeof handle.dispose === 'function') {
        const dispose = handle.dispose.bind(handle);
        try {
          handle.dispose = (...args) => {
            consumers.delete(consumer);
            return dispose(...args);
          };
        } catch { /* frozen handle: fall back to status().connected checks */ }
      }
      consumers.add(consumer);
      return handle;
    };
    try {
      Object.defineProperty(provider, '__hostBridgeWrapped', {
        enumerable: false, configurable: true, value: true,
      });
    } catch { /* ignore */ }
  }

  function getConsumer(sessionId) {
    if (closed || typeof sessionId !== 'string' || sessionId.length === 0) return null;
    let match = null;
    for (const consumer of consumers) {
      // A descriptor must not change identities after registration.
      if (consumer.descriptor.id !== consumer.identity.id
          || consumer.descriptor.ownerId !== consumer.identity.ownerId) continue;
      let owns = false;
      try {
        owns = typeof consumer.descriptor?.ownsSession === 'function'
          && consumer.descriptor.ownsSession(sessionId) === true;
      } catch {
        owns = false;
      }
      if (!owns) continue;
      let connected = false;
      try {
        connected = consumer.handle?.status?.().connected === true;
      } catch {
        connected = false;
      }
      if (!connected) continue;
      if (match !== null) return null; // same session ID claimed by multiple Fish
      match = consumer;
    }
    if (match === null) return null;
    try {
      // Reject every external work session before invoking beforeMemoryStep.
      // Fish-owned work attributes remain untouched; authority is its own
      // session context, not a caller's cwd, directory name or "work" mode.
      return match.descriptor.sessionContext?.(sessionId)?.channelId === 'owner:desk'
        ? match : null;
    } catch { return null; }
  }

  async function onPreStep(payload, next) {
    const decision = typeof next === 'function' ? await next() : payload?.decision;
    if (closed) return decision;
    stats.preSteps += 1;
    try {
      if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) {
        stats.nonEnter += 1;
        return decision;
      }
      if (!payload || typeof payload !== 'object') return decision;
      const sessionId = sessionIdOf(payload);
      if (!sessionId) {
        stats.missingSession += 1;
        return decision;
      }
      const consumer = getConsumer(sessionId);
      if (!consumer) {
        stats.noConsumer += 1;
        return decision;
      }
      const stepPayload = { ...payload, decision };
      const query = latestHumanText(decision.messages,
        (message) => consumer.descriptor.acceptHuman(message, sessionId));
      if (query.length > 0) {
        stepPayload.query = query;
        stepPayload.cue = query;
      }
      try {
        if (typeof consumer.descriptor.beforeMemoryStep === 'function') {
          await consumer.descriptor.beforeMemoryStep(stepPayload);
        }
      } catch (error) {
        stats.beforeErrors += 1;
        warn(`beforeMemoryStep failed: ${String(error?.message || error)}`);
      }
      // No accepted original Fish input: external/host-only messages cannot
      // serve as a memory cue. Binding/ingest may still have run on Fish's own
      // session through its trusted descriptor.
      if (query.length === 0 || getConsumer(sessionId) !== consumer) return decision;
      // FM-04: reuse the host's per-turn prefetch switch + audience verdict
      // before any provider projection runs (or marks records as shown).
      const hostGate = await hostInjectionVerdict(payload, sessionId, consumer);
      if (!hostGate.allowed) {
        stats.injectionBlocked += 1;
        stats.lastBlockedReason = hostGate.reason;
        if (hostGate.reason === 'host-policy-missing') stats.hostPolicyMissing += 1;
        else if (hostGate.reason === 'prefetch-off' || hostGate.reason === 'prefetch-unavailable') {
          stats.prefetchBlocked += 1;
        } else if (hostGate.reason === 'audience-not-owner-only') stats.audienceBlocked += 1;
        else stats.audienceUnavailable += 1;
        return decision;
      }
      let out = null;
      try {
        if (typeof consumer.handle?.internal?.projectForStep === 'function') {
          out = await consumer.handle.internal.projectForStep(stepPayload);
        }
      } catch (error) {
        stats.projectErrors += 1;
        warn(`projectForStep failed: ${String(error?.message || error)}`);
      }
      stats.lastTurnId = out?.turnId ?? null;
      if (!out || out.ok !== true) {
        stats.projectNotOk += 1;
        return decision;
      }
      if (typeof out.text !== 'string' || out.text.length === 0) {
        stats.emptyText += 1;
        return decision;
      }
      // The consumer, audience, prefetch and handle may have changed while
      // projection was outstanding. Recheck immediately before injection.
      const finalGate = await hostInjectionVerdict(payload, sessionId, consumer);
      if (!finalGate.allowed || getConsumer(sessionId) !== consumer
          || (typeof consumer.handle.internal?.validateProjection === 'function'
              && consumer.handle.internal.validateProjection(out) !== true)) {
        stats.injectionBlocked += 1;
        stats.lastBlockedReason = finalGate.reason ?? 'stale-fish-projection';
        return decision;
      }
      const namespaceSession = JSON.stringify([consumer.identity.id, consumer.identity.ownerId, sessionId]);
      const key = `${out.turnId ?? ''}\u0000${out.text}`;
      if (lastProjection.get(namespaceSession) === key) {
        stats.deduped += 1;
        return decision;
      }
      lastProjection.delete(namespaceSession);
      lastProjection.set(namespaceSession, key);
      if (lastProjection.size > 128) {
        lastProjection.delete(lastProjection.keys().next().value);
      }
      stats.injected += 1;
      const injected = {
        id: randomUUID(),
        role: 'user',
        source: {
          kind: 'plugin:dsh-fish-associative-memory',
          form: 'memory-projection',
          provider: typeof provider.manifest?.provider === 'string' ? provider.manifest.provider : 'associative-memory-m1',
          ...(typeof out.turnId === 'string' && out.turnId.length > 0 ? { turnId: out.turnId } : {}),
        },
        content: [{ type: 'text', text: out.text }],
      };
      const messages = [...decision.messages];
      let insertAt = messages.length;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i];
        if (message?.role === 'user' && !String(message.source?.kind || '').startsWith('plugin:dsh-fish')) {
          insertAt = i + 1;
          break;
        }
      }
      messages.splice(insertAt, 0, injected);
      return { ...decision, messages };
    } catch (error) {
      warn(`pre-step bridge failed: ${String(error?.message || error)}`);
      return decision;
    }
  }

  try {
    const on = ctx?.on;
    stats.onType = typeof on;
    if (typeof on === 'function') {
      const hookHandle = ctx.on('agent/pre-step', onPreStep);
      stats.hookRegistered = true;
      stats.hookDisposerType = typeof hookHandle;
      disposers.push(toDisposer(hookHandle));
    }
  } catch (error) {
    warn(`agent/pre-step hook failed: ${String(error?.message || error)}`);
  }

  try {
    const registerTools = (scope) => {
      try {
        const tools = scope && typeof scope.get === 'function'
          ? (scope.get('tools') ?? scope.tools)
          : (scope ?? ctx?.tools);
        if (!tools || typeof tools.register !== 'function') return;
        disposers.push(toDisposer(tools.register(buildTouchTool(getConsumer))));
        if (options.subjectiveEncoding === true) {
          disposers.push(toDisposer(tools.register(buildSubjectiveChoiceTool(getConsumer, hostChoiceAllowed))));
          if(options.shortTermMemory===true)disposers.push(toDisposer(tools.register(buildShortTermTool(getConsumer,hostChoiceAllowed))));
        }
      } catch (error) {
        warn(`tool registration failed: ${String(error?.message || error)}`);
      }
    };
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['tools'], registerTools);
    } else if (ctx?.tools) {
      registerTools({ get: (key) => (key === 'tools' ? ctx.tools : undefined) });
    }
  } catch (error) {
    warn(`tools inject failed: ${String(error?.message || error)}`);
  }

  function close() {
    if (closed) return;
    closed = true;
    consumers.clear();
    lastProjection.clear();
    for (const dispose of disposers.reverse()) {
      try { dispose(); } catch { /* best effort */ }
    }
  }

  return {
    close,
    getConsumer,
    /** Provider-private: real consumers captured from registerConsumer (settings UI bridge only). */
    listConsumers: () => [...consumers],
    /** test-only observation; not part of the plugin surface */
    __debug: () => ({
      closed, consumers: consumers.size, lastProjection: lastProjection.size,
      stats: { ...stats },
    }),
  };
}

export const __internals = { sessionIdOf, latestHumanText, buildTouchTool, installHostBridge };
