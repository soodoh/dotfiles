// Ambient type declarations for T3 Code's injected workflow globals (Effect v4).
// Never import from "effect" or T3 inside workflow files; T3 injects these on globalThis.

declare namespace T3WorkflowTypes {
  export interface Effect<A = unknown, E = unknown, R = unknown> {
    readonly _A?: A;
    readonly _E?: E;
    readonly _R?: R;
    [Symbol.iterator](): Generator<Effect<A, E, R>, A, any>;
  }

  export type Option<A> =
    | { readonly _tag: "Some"; readonly value: A }
    | { readonly _tag: "None" };

  export interface SchemaCodec<A = unknown> {
    readonly Type: A;
  }

  /** Marks a `Struct` field as an optional key (`Schema.optional`). */
  export interface OptionalCodec<A = unknown> extends SchemaCodec<A | undefined> {
    readonly "~optional": true;
  }

  export interface AgentModelOption {
    readonly id: string;
    readonly value: string | boolean;
  }

  export interface AgentModel {
    readonly instanceId: string;
    readonly model: string;
    readonly options?: ReadonlyArray<AgentModelOption>;
  }

  export interface AgentThread {
    readonly threadId: string;
    readonly environment?: string;
  }

  export type WorkspaceStrategy =
    | { readonly type: "root"; readonly branch?: string }
    | {
        readonly type: "existing_worktree";
        readonly worktreePath: string;
        readonly branch?: string;
      }
    | {
        readonly type: "existing_worktree";
        readonly worktreePath: string;
        readonly branch?: string;
      }
    | {
        readonly type: "worktree";
        readonly baseRef?: string;
        readonly branch?: string;
        readonly startFromOrigin?: boolean;
      };

  export type RuntimeMode = "full-access" | "auto" | "auto-accept-edits" | "approval-required";
  export type InteractionMode = "default" | "plan";

  export interface IssueAddressByUrl {
    readonly project: string;
    readonly url: string;
  }

  export interface PullRequestAddressByUrl {
    readonly project: string;
    readonly url: string;
  }

  export interface IssueRow {
    readonly projectId: string;
    readonly tracker: string;
    readonly host: string;
    readonly scope: string;
    readonly key: string;
    readonly displayKey: string;
    readonly title: string;
    readonly state: string;
    readonly labels: ReadonlyArray<string>;
    readonly url: string;
    readonly createdAt: string;
    readonly updatedAt: string;
  }

  export interface PullRequestRow {
    readonly projectId: string;
    readonly host: string;
    readonly repository: string;
    readonly number: number;
    readonly title: string;
    readonly state: "open" | "closed" | "merged";
    readonly url: string;
    readonly headRefName?: string;
    readonly baseRefName?: string;
    readonly createdAt: string;
    readonly updatedAt: string;
  }

  export interface PullRequestStanding {
    readonly state: "open" | "closed" | "merged";
    readonly checks: "passing" | "failing" | "pending" | "none";
    readonly mergeability: "mergeable" | "conflicting" | "unknown";
    readonly url: string;
  }

  export interface TickPayload {
    readonly scheduledAt: string;
  }

  export interface AskChoiceObject {
    readonly value: string;
    readonly description?: string;
    readonly requireReason?: boolean;
  }

  export interface AskLink {
    readonly label: string;
    readonly url: string;
  }

  export interface AskAnswer {
    readonly choice: string;
    readonly reason?: string;
    readonly answeredAt?: string;
    readonly answeredBy?: string;
  }

  export interface WorkflowRunContext {
    readonly id: string;
  }

  export interface WorkflowEndInfo {
    readonly id: string;
    readonly outcome: "completed" | "stopped" | "skipped" | "cancelled";
    readonly reason?: string;
  }

  export interface WorkflowDefinition<P = unknown, R = unknown> {
    readonly name: string;
    readonly version: number;
    readonly _P?: P;
    readonly _R?: R;
  }

  export interface RunSummary {
    readonly id: string;
    readonly workflow: string;
    readonly key: string;
    readonly title: string;
    readonly status:
      | "running"
      | "waiting"
      | "paused"
      | "completed"
      | "stopped"
      | "skipped"
      | "cancelled";
    readonly detail: string | null;
    readonly tags: ReadonlyArray<string>;
    readonly subject: unknown;
    readonly startedAt: string;
    readonly endedAt: string | null;
  }

  export interface StoreEntry<A> {
    readonly get: Effect<Option<A>>;
    readonly set: (value: A) => Effect<void>;
    readonly delete: Effect<void>;
    readonly update: (fn: (current: Option<A>) => A | undefined) => Effect<Option<A>>;
  }
}

declare const Effect: {
  fn: <Args extends ReadonlyArray<unknown>, A>(
    body: (...args: Args) => Generator<T3WorkflowTypes.Effect<any, any, any>, A, any>,
  ) => (...args: Args) => T3WorkflowTypes.Effect<A>;
  gen: <A>(
    body: () => Generator<T3WorkflowTypes.Effect<any, any, any>, A, any>,
  ) => T3WorkflowTypes.Effect<A>;
  succeed: <A>(value: A) => T3WorkflowTypes.Effect<A>;
  fail: <E>(error: E) => T3WorkflowTypes.Effect<never, E>;
  sync: <A>(thunk: () => A) => T3WorkflowTypes.Effect<A>;
  try: <A>(thunk: () => A) => T3WorkflowTypes.Effect<A>;
  tryPromise: <A>(
    options:
      | (() => Promise<A>)
      | { readonly try: () => Promise<A>; readonly catch: (error: unknown) => unknown },
  ) => T3WorkflowTypes.Effect<A>;
  all: <A>(
    effects: ReadonlyArray<T3WorkflowTypes.Effect<A>>,
    options?: { readonly concurrency?: number },
  ) => T3WorkflowTypes.Effect<ReadonlyArray<A>>;
};

declare const Schema: {
  readonly String: T3WorkflowTypes.SchemaCodec<string>;
  readonly Number: T3WorkflowTypes.SchemaCodec<number>;
  readonly Boolean: T3WorkflowTypes.SchemaCodec<boolean>;
  readonly Void: T3WorkflowTypes.SchemaCodec<void>;
  readonly Null: T3WorkflowTypes.SchemaCodec<null>;
  readonly Unknown: T3WorkflowTypes.SchemaCodec<unknown>;
  Struct: <Fields extends Record<string, T3WorkflowTypes.SchemaCodec<any>>>(
    fields: Fields,
  ) => T3WorkflowTypes.SchemaCodec<
    {
      readonly [K in keyof Fields as Fields[K] extends T3WorkflowTypes.OptionalCodec<any>
        ? never
        : K]: Fields[K]["Type"];
    } & {
      readonly [K in keyof Fields as Fields[K] extends T3WorkflowTypes.OptionalCodec<any>
        ? K
        : never]?: Fields[K]["Type"];
    }
  >;
  Array: <A>(item: T3WorkflowTypes.SchemaCodec<A>) => T3WorkflowTypes.SchemaCodec<ReadonlyArray<A>>;
  Literals: <const L extends ReadonlyArray<string>>(
    literals: L,
  ) => T3WorkflowTypes.SchemaCodec<L[number]>;
  NullOr: <A>(item: T3WorkflowTypes.SchemaCodec<A>) => T3WorkflowTypes.SchemaCodec<A | null>;
  Union: <const M extends ReadonlyArray<T3WorkflowTypes.SchemaCodec<any>>>(
    members: M,
  ) => T3WorkflowTypes.SchemaCodec<M[number]["Type"]>;
  /** An optional key: `Struct` types it as `key?:`, as Effect's `Schema.optional` decodes it. */
  optional: <A>(item: T3WorkflowTypes.SchemaCodec<A>) => T3WorkflowTypes.OptionalCodec<A>;
  Record: <K extends string, V>(
    key: T3WorkflowTypes.SchemaCodec<K>,
    value: T3WorkflowTypes.SchemaCodec<V>,
  ) => T3WorkflowTypes.SchemaCodec<Record<K, V>>;
};

declare const Option: {
  isNone: <A>(opt: T3WorkflowTypes.Option<A>) => opt is { readonly _tag: "None" };
  isSome: <A>(opt: T3WorkflowTypes.Option<A>) => opt is { readonly _tag: "Some"; readonly value: A };
  getOrUndefined: <A>(opt: T3WorkflowTypes.Option<A>) => A | undefined;
  getOrElse: <A>(opt: T3WorkflowTypes.Option<A>, fallback: () => A) => A;
};

declare const Duration: Record<string, unknown>;

declare const Schedule: {
  exponential: (base: string) => unknown;
  spaced: (interval: string) => unknown;
};

declare const T3: {
  readonly Tick: T3WorkflowTypes.SchemaCodec<T3WorkflowTypes.TickPayload>;
  readonly WebhookRequest: T3WorkflowTypes.SchemaCodec<unknown>;
  readonly Issue: T3WorkflowTypes.SchemaCodec<T3WorkflowTypes.IssueRow>;
  readonly IssueDetail: T3WorkflowTypes.SchemaCodec<unknown>;
  readonly PullRequest: T3WorkflowTypes.SchemaCodec<T3WorkflowTypes.PullRequestRow>;
  readonly PullRequestStanding: T3WorkflowTypes.SchemaCodec<T3WorkflowTypes.PullRequestStanding>;

  workflow: <P, R = unknown>(
    name: string,
    options: {
      readonly version: number;
      readonly payload: T3WorkflowTypes.SchemaCodec<P>;
      readonly returns?: T3WorkflowTypes.SchemaCodec<R>;
      readonly triggers?: ReadonlyArray<unknown>;
      readonly resumeAfter?: ReadonlyArray<string>;
      readonly asks?: Record<string, string>;
      readonly concurrency?: number;
      readonly onEnd?: (
        payload: P,
        end: T3WorkflowTypes.WorkflowEndInfo,
      ) => T3WorkflowTypes.Effect<unknown>;
    },
    body: (
      payload: P,
      run: T3WorkflowTypes.WorkflowRunContext,
    ) => T3WorkflowTypes.Effect<R>,
  ) => T3WorkflowTypes.WorkflowDefinition<P, R>;

  step: {
    <A>(
      name: string,
      options: {
        readonly returns: T3WorkflowTypes.SchemaCodec<A>;
        readonly retry?: { readonly times: number; readonly schedule?: unknown };
      },
      effect: T3WorkflowTypes.Effect<A>,
    ): T3WorkflowTypes.Effect<A>;
    try: <A>(
      name: string,
      options: {
        readonly returns: T3WorkflowTypes.SchemaCodec<A>;
        readonly retry?: { readonly times: number; readonly schedule?: unknown };
      },
      effect: T3WorkflowTypes.Effect<A>,
    ) => T3WorkflowTypes.Effect<
      | { readonly outcome: "done"; readonly value: A }
      | { readonly outcome: "failed"; readonly reason: string }
    >;
  };

  agent: {
    <A = string>(
      name: string,
      options: {
        readonly brief: string;
        readonly project?: string;
        readonly thread?: T3WorkflowTypes.AgentThread;
        readonly returns?: T3WorkflowTypes.SchemaCodec<A>;
        readonly model?: T3WorkflowTypes.AgentModel;
        readonly workspace?: T3WorkflowTypes.WorkspaceStrategy;
        readonly runtimeMode?: T3WorkflowTypes.RuntimeMode;
        readonly interactionMode?: T3WorkflowTypes.InteractionMode;
        readonly title?: string;
        readonly environment?: string;
        readonly issue?: T3WorkflowTypes.IssueAddressByUrl | T3WorkflowTypes.IssueRow;
        readonly timeout?: string;
        readonly quiet?: string;
      },
    ): T3WorkflowTypes.Effect<{ readonly value: A; readonly thread: T3WorkflowTypes.AgentThread }>;
    try: <A = string>(
      name: string,
      options: {
        readonly brief: string;
        readonly project?: string;
        readonly thread?: T3WorkflowTypes.AgentThread;
        readonly returns?: T3WorkflowTypes.SchemaCodec<A>;
        readonly model?: T3WorkflowTypes.AgentModel;
        readonly workspace?: T3WorkflowTypes.WorkspaceStrategy;
        readonly runtimeMode?: T3WorkflowTypes.RuntimeMode;
        readonly interactionMode?: T3WorkflowTypes.InteractionMode;
        readonly title?: string;
        readonly environment?: string;
        readonly issue?: T3WorkflowTypes.IssueAddressByUrl | T3WorkflowTypes.IssueRow;
        readonly timeout?: string;
        readonly quiet?: string;
      },
    ) => T3WorkflowTypes.Effect<
      | {
          readonly outcome: "done";
          readonly value: A;
          readonly thread: T3WorkflowTypes.AgentThread;
        }
      | {
          readonly outcome: "failed";
          readonly reason: string;
          readonly thread?: T3WorkflowTypes.AgentThread;
        }
    >;
  };

  ask: (
    name: string,
    options: {
      readonly title: string;
      readonly choices: ReadonlyArray<string | T3WorkflowTypes.AskChoiceObject>;
      readonly kind?: string;
      readonly data?: unknown;
      readonly links?: ReadonlyArray<T3WorkflowTypes.AskLink>;
      readonly timeout?: string;
    },
  ) => T3WorkflowTypes.Effect<T3WorkflowTypes.Option<T3WorkflowTypes.AskAnswer>>;

  wait: <A>(
    name: string,
    options: {
      readonly returns: T3WorkflowTypes.SchemaCodec<A>;
      readonly timeout?: string;
      readonly channel?: string;
    },
  ) => T3WorkflowTypes.Effect<T3WorkflowTypes.Option<A>>;

  sleep: (name: string, duration: string) => T3WorkflowTypes.Effect<void>;

  invoke: <P, R>(
    name: string,
    definition: T3WorkflowTypes.WorkflowDefinition<P, R>,
    payload: P,
    options?: { readonly key?: string },
  ) => T3WorkflowTypes.Effect<
    | { readonly outcome: "completed"; readonly value: R }
    | { readonly outcome: "stopped" | "skipped" | "cancelled"; readonly reason?: string }
  >;

  within: <A>(
    pool: string,
    options: { readonly limit: number },
    body: T3WorkflowTypes.Effect<A>,
  ) => T3WorkflowTypes.Effect<A>;

  title: (text: string) => T3WorkflowTypes.Effect<void>;
  tags: (labels: ReadonlyArray<string>) => T3WorkflowTypes.Effect<void>;
  subject: (
    target:
      | string
      | T3WorkflowTypes.IssueRow
      | T3WorkflowTypes.PullRequestRow
      | { readonly threadId: string },
  ) => T3WorkflowTypes.Effect<void>;
  stop: (reason: string) => T3WorkflowTypes.Effect<never>;
  skip: (reason: string) => T3WorkflowTypes.Effect<never>;

  start: <P, R>(
    definition: T3WorkflowTypes.WorkflowDefinition<P, R>,
    payload: P,
    options: {
      readonly key: string;
      readonly subject?: string | T3WorkflowTypes.IssueRow | T3WorkflowTypes.PullRequestRow;
    },
  ) => T3WorkflowTypes.Effect<{ readonly runId: string }>;

  runs: (filter?: {
    readonly workflow?: string | T3WorkflowTypes.WorkflowDefinition<any, any>;
    readonly status?: T3WorkflowTypes.RunSummary["status"];
    readonly keyPrefix?: string;
    readonly kind?: string;
    readonly tag?: string;
    readonly subject?: string | T3WorkflowTypes.IssueRow | T3WorkflowTypes.PullRequestRow;
    readonly limit?: number;
    readonly before?: string;
  }) => T3WorkflowTypes.Effect<ReadonlyArray<T3WorkflowTypes.RunSummary>>;

  cancel: (runId: string, reason: string) => T3WorkflowTypes.Effect<void>;

  signal: (
    address:
      | { readonly runId: string; readonly wait: string }
      | { readonly workflow: string | T3WorkflowTypes.WorkflowDefinition<any, any>; readonly channel: string },
    value: unknown,
    options?: { readonly id?: string; readonly ttl?: string },
  ) => T3WorkflowTypes.Effect<"delivered" | "buffered">;

  signalAll: (
    address: {
      readonly channel: string;
      readonly workflow?: string | T3WorkflowTypes.WorkflowDefinition<any, any>;
    },
    value: unknown,
  ) => T3WorkflowTypes.Effect<number>;

  store: {
    entry: <A>(key: string, schema: T3WorkflowTypes.SchemaCodec<A>) => T3WorkflowTypes.StoreEntry<A>;
    entries: <A>(
      prefix: string,
      schema: T3WorkflowTypes.SchemaCodec<A>,
    ) => T3WorkflowTypes.Effect<ReadonlyArray<{ readonly key: string; readonly value: A }>>;
    transaction: <A>(effect: T3WorkflowTypes.Effect<A>) => T3WorkflowTypes.Effect<A>;
  };

  every: (interval: string) => unknown;
  daily: (time: string, options?: { readonly weekdays?: ReadonlyArray<number> }) => unknown;
  webhook: (name: string, options?: { readonly key?: (req: unknown) => string }) => unknown;

  issues: {
    opened: (options: {
      readonly project: string;
      readonly labels?: ReadonlyArray<string>;
      readonly query?: string;
    }) => unknown;
    list: (options: {
      readonly project: string;
      readonly state?: string;
      readonly labels?: ReadonlyArray<string>;
      readonly query?: string;
      readonly assignee?: string;
      readonly sort?: string;
      readonly limit?: number;
    }) => T3WorkflowTypes.Effect<ReadonlyArray<T3WorkflowTypes.IssueRow>>;
    read: (
      issue: T3WorkflowTypes.IssueAddressByUrl | T3WorkflowTypes.IssueRow,
    ) => T3WorkflowTypes.Effect<unknown>;
    comment: (
      issue: T3WorkflowTypes.IssueAddressByUrl | T3WorkflowTypes.IssueRow,
      body: string,
    ) => T3WorkflowTypes.Effect<void>;
    setState: (
      issue: T3WorkflowTypes.IssueAddressByUrl | T3WorkflowTypes.IssueRow,
      state: string,
    ) => T3WorkflowTypes.Effect<void>;
    create: (options: {
      readonly project: string;
      readonly title: string;
      readonly body?: string;
      readonly labels?: ReadonlyArray<string>;
      readonly assignees?: ReadonlyArray<string>;
    }) => T3WorkflowTypes.Effect<{
      readonly key: string;
      readonly displayKey: string;
      readonly url: string;
    }>;
  };

  pullRequests: {
    opened: (options: { readonly project: string; readonly query?: string }) => unknown;
    list: (options: {
      readonly project: string;
      readonly state?: string;
      readonly query?: string;
      readonly limit?: number;
    }) => T3WorkflowTypes.Effect<ReadonlyArray<T3WorkflowTypes.PullRequestRow>>;
    read: (
      pr: T3WorkflowTypes.PullRequestAddressByUrl | T3WorkflowTypes.PullRequestRow,
    ) => T3WorkflowTypes.Effect<unknown>;
    comment: (
      pr: T3WorkflowTypes.PullRequestAddressByUrl | T3WorkflowTypes.PullRequestRow,
      body: string,
    ) => T3WorkflowTypes.Effect<void>;
    act: (
      pr: T3WorkflowTypes.PullRequestAddressByUrl | T3WorkflowTypes.PullRequestRow,
      action: "merge" | "close" | "ready" | "update-branch",
      options?: { readonly mergeMethod?: "merge" | "squash" | "rebase" },
    ) => T3WorkflowTypes.Effect<void>;
    wait: (
      name: string,
      pr: T3WorkflowTypes.PullRequestAddressByUrl | T3WorkflowTypes.PullRequestRow,
      options: { readonly until: "checks" | "merged" | "closed"; readonly timeout?: string },
    ) => T3WorkflowTypes.Effect<T3WorkflowTypes.Option<T3WorkflowTypes.PullRequestStanding>>;
  };
};
