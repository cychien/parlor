import {
  CHAT_ACTIVITY_TAG,
  CHAT_AGENT_WARM_TAG,
  CHAT_AGENTS_CHECK_TAG,
  CHAT_CHANNEL,
  CHAT_TAG,
  type ClaimedTurn,
  type HeartbeatAnswer,
  HOST_PROTOCOL,
  type HostFrame,
  type HostStreamBatch,
  type HostWelcome,
  type PushedTurn,
} from "@parlor/chat";
import { type ChatHostActionMap, MAX_STREAM_BODY_BYTES } from "@parlor/chat/server";
import {
  createActionClient,
  createPluginClient,
  type PluginClient,
} from "@parlor/client";
import type { TurnId } from "@parlor/core";
import { BUILD_HEADER } from "@parlor/sync";
import { createSyncClient, socketsAt, type SyncClient } from "@parlor/sync/client";

import type { AppGrant, HostKeys } from "./grants.js";
import { logEvent } from "./log.js";
import { revokeGrant } from "./revoke.js";

export const RECONNECT_MAX_MS = 4_000;
export const ACTIVE_POLL_MS = 2_000;
export const IDLE_POLL_MS = 15_000;

const USER_ACTIVE_WINDOW_MS = 2 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

export interface HostApi {
  readonly calls: PluginClient<ChatHostActionMap>;
  /** At most one post in flight per turn; frames produced meanwhile coalesce into the next. */
  stream(batch: HostStreamBatch): void;
  heartbeat(): Promise<void>;
}

export interface AppLinkDeps {
  readonly keys: HostKeys;
  readonly hostVersion: string;
  readonly hostName: string;
  readonly platform: string;
  readonly fetch: typeof fetch;
  /**
   * What the link sends on its own, its greeting, heartbeats and sync, waits for it outside
   * its timeout, unless a turn runs here. Defaults to always awake.
   */
  readonly awake?: (() => Promise<void>) | undefined;
  /** A turn may be waiting: claim until not_found, then ask for running turns' signals. */
  readonly onWake: (link: AppLink) => void;
  /** A tab asked this computer to look again for the agents installed on it. */
  readonly onAgentsCheck?: ((link: AppLink) => void) | undefined;
  /** A tab may soon start a thread with this agent here, so it may start now. */
  readonly onWarm?: ((link: AppLink, agentId: string) => void) | undefined;
  /** The app claimed a turn for this computer and pushed it, saving the claim. */
  readonly onPushed?: ((link: AppLink, turn: ClaimedTurn) => void) | undefined;
  /** Whether a turn runs on this link, which keeps a poll deployment's `/sync` at the active interval. */
  readonly busy?: (() => boolean) | undefined;
  /** Any 401, or the stream closed for revocation. */
  readonly onRevoked: (grant: AppGrant) => void;
  /** No shared protocol: shown locally ("update Parlor Host"); the link stays down. */
  readonly onIncompatible: (
    grant: AppGrant,
    welcome: Extract<HostWelcome, { readonly accepted: false }>,
  ) => void;
}

/**
 * `idle` until started; `serving` wakes the host for turns; `draining` stays up for the
 * turns it runs but wakes nobody (a newer service took over the claiming); `closed` is final.
 */
export type LinkMode = "idle" | "serving" | "draining" | "closed";

/** The host's whole conversation with one app, each request carrying a fresh assertion. */
export interface AppLink {
  readonly grant: AppGrant;
  readonly api: HostApi;
  /** Set once `hostHello` was welcomed; every other call waits for it. */
  readonly protocol: number | undefined;
  /** Settles once the first `hostHello` was answered or failed, or the link closed first. */
  readonly greeted: Promise<void>;
  readonly mode: LinkMode;
  start(): void;
  /** Stops waking the host and keeps everything else, so running turns finish on this link. */
  drain(): void;
  /** With `revoke`, a refused revoke throws and leaves the link running. */
  stop(options?: { readonly revoke?: boolean | undefined }): Promise<void>;
}

type Accepted = Extract<HostWelcome, { readonly accepted: true }>;

const RETRY_BASE_MS = 250;
const MAX_BATCH_BYTES = (MAX_STREAM_BODY_BYTES * 3) / 4;

class LinkDown extends Error {
  override readonly name = "LinkDown";
}

interface TurnStream {
  pending: HostFrame[];
  posting: Promise<void> | undefined;
}

/** The agents tabs asked this computer, of all the user's, to start. */
function warmedHere(
  events: readonly { readonly tags: readonly (readonly (string | number)[])[] }[],
  hostId: string,
): Set<string> {
  const agents = new Set<string>();
  for (const event of events) {
    for (const [head, host, agentId] of event.tags) {
      if (head === CHAT_AGENT_WARM_TAG && host === hostId && typeof agentId === "string")
        agents.add(agentId);
    }
  }
  return agents;
}

function coalesce(frames: readonly HostFrame[]): HostFrame[] {
  const merged: HostFrame[] = [];
  for (const frame of frames) {
    const last = merged.at(-1);
    if (
      last?.type === "delta" &&
      frame.type === "delta" &&
      last.itemId === frame.itemId &&
      last.offset + last.text.length === frame.offset
    ) {
      merged[merged.length - 1] = { ...last, text: last.text + frame.text };
    } else {
      merged.push(frame);
    }
  }
  return merged;
}

function batches(frames: readonly HostFrame[]): HostFrame[][] {
  const out: HostFrame[][] = [];
  let current: HostFrame[] = [];
  let bytes = 0;
  for (const frame of frames) {
    const size = JSON.stringify(frame).length;
    if (current.length > 0 && bytes + size > MAX_BATCH_BYTES) {
      out.push(current);
      current = [];
      bytes = 0;
    }
    current.push(frame);
    bytes += size;
  }
  if (current.length > 0) out.push(current);
  return out;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class RequestTimeout extends Error {
  override readonly name = "RequestTimeout";
  constructor(ms: number) {
    super(`The app did not answer within ${ms} ms.`);
  }
}

function untilHeaders(inner: typeof fetch, ms: number): typeof fetch {
  return async (input, init) => {
    const own = new AbortController();
    const timer = setTimeout(() => own.abort(new RequestTimeout(ms)), ms);
    const signal = init?.signal ? AbortSignal.any([init.signal, own.signal]) : own.signal;
    try {
      return await inner(input, { ...init, signal });
    } finally {
      clearTimeout(timer);
    }
  };
}

/** The turn a `chat` channel frame pushes to this computer; the channel's other frames are for tabs. */
function pushedTurnOf(data: string): ClaimedTurn | undefined {
  try {
    const frame = JSON.parse(data) as Partial<PushedTurn>;
    return frame.type === "claimed" && frame.turn ? frame.turn : undefined;
  } catch {
    return undefined;
  }
}

function adaptivePoll(advertised: boolean, busy: () => boolean) {
  let activeUntil = 0;
  const idle = () => advertised && !busy() && Date.now() >= activeUntil;
  return {
    pollEveryMs: () => (idle() ? IDLE_POLL_MS : ACTIVE_POLL_MS),
    touch: () => {
      const wasIdle = idle();
      activeUntil = Date.now() + USER_ACTIVE_WINDOW_MS;
      return wasIdle;
    },
  };
}

export function createAppLink(grant: AppGrant, deps: AppLinkDeps): AppLink {
  const origin = grant.appOrigin.replace(/\/+$/, "");
  let welcome: Accepted | undefined;
  let mode: LinkMode = "idle";
  const modeNow = (): LinkMode => mode;
  let revoked = false;
  let sync: SyncClient | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  const streams = new Map<TurnId, TurnStream>();

  let admit: () => void = () => undefined;
  let refuse: (error: Error) => void = () => undefined;
  const welcomed = new Promise<void>((resolve, reject) => {
    admit = resolve;
    refuse = reject;
  });
  welcomed.catch(() => undefined);
  let finishGreeting: () => void = () => undefined;
  const greeted = new Promise<void>((resolve) => (finishGreeting = resolve));

  const signedFetch: typeof fetch = async (input, init) => {
    if (mode === "closed") throw new LinkDown("This app's link is closed.");
    const request = new Request(input, init);
    const method = request.method === "GET" ? "GET" : "POST";
    const assertion = await deps.keys.assert(origin, { method, url: request.url });
    const headers = new Headers(request.headers);
    headers.set("authorization", `ParlorHost ${assertion}`);
    const response = await deps.fetch(new Request(request, { headers }));
    sync?.observeBuild(response.headers.get(BUILD_HEADER));
    logEvent("http_request", {
      method,
      path: new URL(request.url).pathname,
      status: response.status,
    });
    if (response.status === 401 && !revoked && modeNow() !== "closed") {
      revoked = true;
      queueMicrotask(() => deps.onRevoked(grant));
    }
    return response;
  };

  const awake = deps.awake ?? (() => Promise.resolve());
  /** A computer kept running in the dark, lid closed, still serves the turn it runs. */
  const reachable = () => (deps.busy?.() ? Promise.resolve() : awake());

  const timedFetch = untilHeaders(signedFetch, REQUEST_TIMEOUT_MS);

  const plugin = createPluginClient<ChatHostActionMap>(
    createActionClient({ baseUrl: origin, fetch: timedFetch }),
    "chat",
  );

  const drained = async (turnId: TurnId | undefined) => {
    if (turnId === undefined) return;
    while (true) {
      const posting = streams.get(turnId)?.posting;
      if (!posting) return;
      await posting;
    }
  };

  const invoke: PluginClient<ChatHostActionMap>["invoke"] = async (
    name,
    input,
    options,
  ) => {
    if (name !== "hostHello") await welcomed;
    if (name === "hostAppend" || name === "hostFinish") {
      await drained((input as { readonly turnId?: TurnId }).turnId);
    }
    return plugin.invoke(name, input, options);
  };
  const calls: PluginClient<ChatHostActionMap> = {
    invoke,
    call: async (name, input, options) => (await invoke(name, input, options)).data,
  };

  const post = (path: string, body: unknown) =>
    timedFetch(`${origin}/_parlor/chat/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  /** What the app handed out for heartbeats that carry no credential, once it has. */
  let beat: string | undefined;
  /** One heartbeat at a time: ticks that come while one waits, as in a dark wake, join it. */
  let beating: Promise<void> | undefined;
  const unsignedFetch = untilHeaders(async (input, init) => {
    if (mode === "closed") throw new LinkDown("This app's link is closed.");
    const request = new Request(input, init);
    const response = await deps.fetch(request);
    logEvent("http_request", {
      method: request.method,
      path: new URL(request.url).pathname,
      status: response.status,
    });
    return response;
  }, REQUEST_TIMEOUT_MS);
  /** True unless the app no longer knows the token, as after it restarted. */
  const beatWith = async (token: string): Promise<boolean> => {
    const response = await unsignedFetch(`${origin}/_parlor/chat/beat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    await response.body?.cancel();
    return response.status !== 404;
  };
  const beatOf = async (response: Response): Promise<string | undefined> => {
    if (response.status !== 200) {
      await response.body?.cancel();
      return undefined;
    }
    const answer = (await response.json().catch(() => undefined)) as
      | Partial<HeartbeatAnswer>
      | undefined;
    return typeof answer?.beat === "string" && answer.beat !== ""
      ? answer.beat
      : undefined;
  };

  const flush = async (turnId: TurnId, stream: TurnStream) => {
    while (stream.pending.length > 0) {
      if (mode === "closed") break;
      const frames = coalesce(stream.pending);
      stream.pending = [];
      for (const chunk of batches(frames)) {
        await post("stream", { turnId, frames: chunk }).catch(() => undefined);
      }
    }
    stream.posting = undefined;
    if (stream.pending.length === 0) streams.delete(turnId);
  };

  const api: HostApi = {
    calls,
    stream(batch) {
      if (mode === "closed" || batch.frames.length === 0) return;
      let stream = streams.get(batch.turnId);
      if (!stream) {
        stream = { pending: [], posting: undefined };
        streams.set(batch.turnId, stream);
      }
      stream.pending.push(...batch.frames);
      if (!stream.posting) stream.posting = flush(batch.turnId, stream);
    },
    heartbeat() {
      beating ??= (async () => {
        await welcomed;
        await reachable();
        if (beat !== undefined) {
          if (await beatWith(beat)) return;
          beat = undefined;
        }
        beat = await beatOf(await post("heartbeat", {}));
      })().finally(() => (beating = undefined));
      return beating;
    },
  };

  const close = () => {
    mode = "closed";
    sync?.stop();
    sync = undefined;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
    refuse(new LinkDown("This app's link is closed."));
    finishGreeting();
  };

  const hello = async (): Promise<HostWelcome | undefined> => {
    for (let attempt = 0; ; attempt += 1) {
      if (mode !== "serving" && mode !== "draining") return undefined;
      await reachable();
      if (modeNow() !== "serving" && modeNow() !== "draining") return undefined;
      try {
        return await plugin.call("hostHello", {
          protocols: { min: 1, max: HOST_PROTOCOL },
          hostVersion: deps.hostVersion,
          name: deps.hostName,
          platform: deps.platform,
          agents: [],
        });
      } catch {
        finishGreeting();
        if (revoked || modeNow() === "closed") return undefined;
        await sleep(Math.min(RETRY_BASE_MS * 2 ** attempt, RECONNECT_MAX_MS));
      }
    }
  };

  const link: AppLink = {
    grant,
    api,
    greeted,
    get protocol() {
      return welcome?.protocol;
    },
    get mode() {
      return mode;
    },
    start() {
      if (mode !== "idle") return;
      mode = "serving";
      void hello().then((answer) => {
        if (!answer || modeNow() === "closed") return;
        if (!answer.accepted) {
          close();
          logEvent("link_closed", { appOrigin: origin, reason: "incompatible" });
          deps.onIncompatible(grant, answer);
          return;
        }
        welcome = answer;
        admit();
        finishGreeting();
        const polling = adaptivePoll(
          answer.userActivity === true,
          () => deps.busy?.() ?? false,
        );
        sync = createSyncClient({
          request: (path, init) => signedFetch(`${origin}${path}`, init),
          ready: reachable,
          connect: socketsAt(origin),
          coalesceMs: 0,
          reconnectMaxMs: RECONNECT_MAX_MS,
          pollEveryMs: polling.pollEveryMs,
          onEvents: (events) => {
            const heads = events.flatMap((event) => event.tags.map((tag) => tag[0]));
            if (heads.some((head) => head === CHAT_TAG || head === CHAT_ACTIVITY_TAG)) {
              if (polling.touch()) sync?.reconnectNow();
            }
            if (modeNow() === "serving" && heads.includes(CHAT_TAG)) deps.onWake(link);
            if (modeNow() === "serving" && heads.includes(CHAT_AGENTS_CHECK_TAG))
              deps.onAgentsCheck?.(link);
            if (modeNow() === "serving") {
              for (const agentId of warmedHere(events, grant.hostId))
                deps.onWarm?.(link, agentId);
            }
          },
          channels: [
            {
              event: CHAT_CHANNEL,
              opened: () => undefined,
              closed: () => undefined,
              receive: (data) => {
                const turn = pushedTurnOf(data);
                if (turn && modeNow() === "serving") deps.onPushed?.(link, turn);
              },
            },
          ],
          onUnauthorized: () => undefined,
          onError: () => undefined,
        });
        sync.start();
        // A socket the app takes as this computer being there says it already.
        heartbeat = setInterval(() => {
          if (sync?.presence) return;
          void api.heartbeat().catch(() => undefined);
        }, answer.heartbeatMs);
        heartbeat.unref();
        if (modeNow() === "serving") deps.onWake(link);
      });
    },
    drain() {
      if (mode === "serving") mode = "draining";
    },
    async stop(options = {}) {
      if (options.revoke && !grant.dev) {
        await revokeGrant({
          appOrigin: origin,
          appName: grant.appName,
          assert: (request) => deps.keys.assert(origin, request),
          fetch: deps.fetch,
        });
      }
      close();
    },
  };
  return link;
}
