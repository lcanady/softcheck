import type {
  DbAccessor,
  FunctionFixtureCall,
  FunctionFixtureEntry,
  FunctionFixtureImpl,
  IAttribute,
  IDBOBJ,
  IDBObj,
  OutputAccessor,
  UrsaEvalContext,
} from "../engine/index.ts";
import {
  ensureFunctionFixtureSlot,
  findDollarPattern,
  getAttributeValue,
  runSoftcode,
  softcodeEngine,
} from "../engine/index.ts";

export interface ObjectSpec {
  id?: string;
  name: string;
  type?: "ROOM" | "PLAYER" | "THING" | "EXIT";
  flags?: string[];
  location?: string;
  parent?: string;
  zone?: string;
  owner?: string;
  moniker?: string;
  connected?: boolean;
  attrs?: Record<string, string>;
  state?: Record<string, unknown>;
}

export interface CapturedMessage {
  kind: "send" | "room" | "broadcast" | "cemit" | "atcmd";
  message: string;
  targetId?: string;
  roomId?: string;
  excludeId?: string;
  channel?: string;
}

export interface CommandCall {
  raw: string;
  name: string;
  switches: string[];
  args: string;
  actorId: string;
  executorId: string;
}

export type CommandFixtureHandler = (
  call: CommandCall,
  world: SoftcodeWorld,
) => void | string | Promise<void | string>;

export interface CommandFixtureStub {
  name: string;
  calls: CommandCall[];
  readonly called: boolean;
  readonly callCount: number;
  reset(): void;
}

export interface FunctionFixtureStub {
  name: string;
  calls: FunctionFixtureCall[];
  readonly called: boolean;
  readonly callCount: number;
  reset(): void;
}

export interface EvalOptions {
  actor?: string | IDBObj;
  executor?: string | IDBObj;
  caller?: string | IDBObj | null;
  args?: string[];
  registers?: Record<string, string>;
  maxDepth?: number;
  maxOutputLen?: number;
  timeoutMs?: number;
}

export interface RunCommandResult {
  matched: boolean;
  matchedObjectId?: string;
  matchedAttr?: string;
  captures: string[];
  output: string;
  messages: CapturedMessage[];
  commands: string[];
}

export class OutputCapture implements OutputAccessor {
  messages: CapturedMessage[] = [];

  send = (message: string, targetId?: string): void => {
    if (message.startsWith("\x00atcmd\x00")) {
      const cmd = message.slice("\x00atcmd\x00".length);
      this.messages.push({ kind: "atcmd", message: cmd, targetId });
      return;
    }
    this.messages.push({ kind: "send", message, targetId });
  };

  roomBroadcast = (
    message: string,
    roomId: string,
    excludeId?: string,
  ): void => {
    this.messages.push({ kind: "room", message, roomId, excludeId });
  };

  broadcast = (message: string): void => {
    if (message.startsWith("\x00cemit\x00")) {
      const rest = message.slice("\x00cemit\x00".length);
      const sep = rest.indexOf("\x00");
      const channel = sep >= 0 ? rest.slice(0, sep) : rest;
      const msg = sep >= 0 ? rest.slice(sep + 1) : "";
      this.messages.push({ kind: "cemit", channel, message: msg });
      return;
    }
    this.messages.push({ kind: "broadcast", message });
  };

  get sent(): CapturedMessage[] {
    return this.messages.filter((m) => m.kind === "send");
  }

  get rooms(): CapturedMessage[] {
    return this.messages.filter((m) => m.kind === "room");
  }

  get cemits(): CapturedMessage[] {
    return this.messages.filter((m) => m.kind === "cemit");
  }

  get commands(): string[] {
    return this.messages
      .filter((m) => m.kind === "atcmd")
      .map((m) => m.message);
  }

  sentTo(targetId: string): string[] {
    const norm = targetId.replace(/^#/, "");
    return this.messages
      .filter((m) => m.kind === "send" && m.targetId === norm)
      .map((m) => m.message);
  }

  roomMessages(roomId: string): string[] {
    const norm = roomId.replace(/^#/, "");
    return this.messages
      .filter((m) => m.kind === "room" && m.roomId === norm)
      .map((m) => m.message);
  }

  allText(): string[] {
    return this.messages
      .filter((m) => m.kind !== "atcmd")
      .map((m) => m.message);
  }

  clear(): void {
    this.messages = [];
  }
}

export class SoftcodeWorld {
  private objects = new Map<string, IDBOBJ>();
  private nextId = 1;
  private tags = new Map<string, string>();
  private playerTags = new Map<string, Map<string, string>>();
  private channels = new Map<string, Set<string>>();
  private mailCounts = new Map<string, number>();
  private userFns = new Map<string, string>();
  private fnFixtures = new Map<string, FunctionFixtureEntry>();
  private cmdFixtures = new Map<
    string,
    { handler: CommandFixtureHandler; calls: CommandCall[] }
  >();

  public readonly output = new OutputCapture();
  public masterRoomId = "";
  /**
   * TinyMUX evaluates what a player types (as that player) before matching
   * $-commands: "+say [add(1,2)] 100%" arrives as "+say 3 100". Turn this on to
   * model it; leave it off for servers that pass the text through untouched.
   */
  public evalInput = false;

  constructor(opts?: { masterRoomId?: string }) {
    if (opts?.masterRoomId) {
      this.masterRoomId = opts.masterRoomId.replace(/^#/, "");
    }
    for (const apply of defaultWorldSetup) apply(this);
  }

  // ── Object creation & management ──────────────────────────────────────────

  createObject(spec: ObjectSpec): IDBObj {
    const id = spec.id ? spec.id.replace(/^#/, "") : String(this.nextId++);
    if (/^\d+$/.test(id)) {
      const num = parseInt(id, 10);
      if (num >= this.nextId) this.nextId = num + 1;
    }

    const flags = new Set<string>(
      (spec.flags ?? []).map((f) => f.toLowerCase()),
    );
    if (spec.type === "ROOM") flags.add("room");
    if (spec.type === "PLAYER") flags.add("player");
    if (spec.type === "EXIT") flags.add("exit");
    if (spec.connected) flags.add("connected");

    const attributes: IAttribute[] = Object.entries(spec.attrs ?? {}).map((
      [name, value],
    ) => ({
      name: name.toUpperCase(),
      value,
      type: "softcode",
      setter: spec.owner ?? id,
    }));

    const stateData: Record<string, unknown> = {
      ...(spec.state ?? {}),
      name: spec.name,
      attributes,
    };
    if (spec.parent) stateData.parent = spec.parent.replace(/^#/, "");
    if (spec.zone) stateData.zone = spec.zone.replace(/^#/, "");
    if (spec.owner) stateData.owner = spec.owner.replace(/^#/, "");
    if (spec.moniker) stateData.moniker = spec.moniker;

    const raw: IDBOBJ = {
      id,
      location: spec.location ? spec.location.replace(/^#/, "") : undefined,
      flags: [...flags].join(" "),
      data: stateData as IDBOBJ["data"],
    };

    this.objects.set(id, raw);
    return this.hydrate(raw);
  }

  room(name: string, opts: Omit<ObjectSpec, "name" | "type"> = {}): IDBObj {
    return this.createObject({ ...opts, name, type: "ROOM" });
  }

  player(name: string, opts: Omit<ObjectSpec, "name" | "type"> = {}): IDBObj {
    return this.createObject({
      connected: true,
      ...opts,
      name,
      type: "PLAYER",
    });
  }

  thing(name: string, opts: Omit<ObjectSpec, "name" | "type"> = {}): IDBObj {
    return this.createObject({ ...opts, name, type: "THING" });
  }

  exit(name: string, opts: Omit<ObjectSpec, "name" | "type"> = {}): IDBObj {
    return this.createObject({ ...opts, name, type: "EXIT" });
  }

  /** Every object (for exporters such as the softjs SQLite mirror). */
  allObjects(): IDBObj[] {
    return [...this.objects.values()].map((r) => this.hydrate(r));
  }

  getObject(ref: string): IDBObj | null {
    const raw = this.resolveRaw(ref);
    return raw ? this.hydrate(raw) : null;
  }

  setAttr(ref: string, attrName: string, value: string): void {
    const raw = this.resolveRaw(ref);
    if (!raw) throw new Error(`Object not found: ${ref}`);
    const attrs = (raw.data?.attributes as IAttribute[] | undefined) ?? [];
    const upper = attrName.toUpperCase();
    const existing = attrs.find((a) => a.name.toUpperCase() === upper);
    if (existing) {
      existing.value = value;
    } else {
      attrs.push({ name: upper, value, type: "softcode", setter: raw.id });
    }
    if (!raw.data) raw.data = {};
    raw.data.attributes = attrs;
  }

  clearAttr(ref: string, attrName: string): void {
    const raw = this.resolveRaw(ref);
    if (!raw) throw new Error(`Object not found: ${ref}`);
    const attrs = (raw.data?.attributes as IAttribute[] | undefined) ?? [];
    const upper = attrName.toUpperCase();
    if (!raw.data) raw.data = {};
    raw.data.attributes = attrs.filter((a) => a.name.toUpperCase() !== upper);
  }

  getAttr(ref: string, attrName: string): Promise<string | null> {
    const raw = this.resolveRaw(ref);
    if (!raw) return Promise.resolve(null);
    return getAttributeValue(raw, attrName, (id) =>
      Promise.resolve(this.objects.get(id) ?? null));
  }

  setFlag(ref: string, flag: string): void {
    const raw = this.resolveRaw(ref);
    if (!raw) throw new Error(`Object not found: ${ref}`);
    const set = new Set(raw.flags.split(/\s+/).filter(Boolean));
    set.add(flag.toLowerCase());
    raw.flags = [...set].join(" ");
  }

  clearFlag(ref: string, flag: string): void {
    const raw = this.resolveRaw(ref);
    if (!raw) throw new Error(`Object not found: ${ref}`);
    const set = new Set(raw.flags.split(/\s+/).filter(Boolean));
    set.delete(flag.toLowerCase());
    raw.flags = [...set].join(" ");
  }

  move(ref: string, locationRef: string): void {
    const raw = this.resolveRaw(ref);
    const dest = this.resolveRaw(locationRef);
    if (!raw) throw new Error(`Object not found: ${ref}`);
    if (!dest) throw new Error(`Destination not found: ${locationRef}`);
    raw.location = dest.id;
  }

  setTag(name: string, objRef: string): void {
    const obj = this.resolveRaw(objRef);
    if (!obj) throw new Error(`Object not found: ${objRef}`);
    this.tags.set(name.toLowerCase(), obj.id);
  }

  setPlayerTag(playerRef: string, name: string, objRef: string): void {
    const player = this.resolveRaw(playerRef);
    const obj = this.resolveRaw(objRef);
    if (!player) throw new Error(`Player not found: ${playerRef}`);
    if (!obj) throw new Error(`Object not found: ${objRef}`);
    let map = this.playerTags.get(player.id);
    if (!map) {
      map = new Map();
      this.playerTags.set(player.id, map);
    }
    map.set(name.toLowerCase(), obj.id);
  }

  setChannel(name: string, memberRefs: string[] = []): void {
    const members = new Set<string>();
    for (const ref of memberRefs) {
      const raw = this.resolveRaw(ref);
      if (raw) members.add(raw.id);
    }
    this.channels.set(name, members);
  }

  setMailCount(playerRef: string, count: number): void {
    const raw = this.resolveRaw(playerRef);
    if (raw) this.mailCounts.set(raw.id, count);
  }

  /**
   * Define a game-level @function by softcode body (%0..%9 = args).
   * Equivalent to `functionFixture(name, body)`.
   */
  setUserFn(name: string, body: string): void {
    this.userFns.set(name.toUpperCase(), body);
    this.functionFixture(name, body);
  }

  // ── Function Fixtures (Mocha/Sinon-style) ─────────────────────────────────

  /**
   * Stub a softcode function for this world. Use it for functions the target
   * server provides but this engine doesn't (Rhost/MUX builtins, game
   * @functions defined elsewhere), or to override a builtin (e.g. `rand`).
   *
   * `impl` is a softcode body string (evaluated like `ulocal()`, `%0..%9` =
   * args) or a JS handler `(args, call) => string`. Defaults to returning "".
   * Returns a stub handle with `.calls`, `.called`, `.callCount`, `.reset()`.
   */
  functionFixture(
    name: string,
    impl: FunctionFixtureImpl = "",
  ): FunctionFixtureStub {
    const key = name.trim().toLowerCase();
    ensureFunctionFixtureSlot(key);
    const entry: FunctionFixtureEntry = { impl, calls: [] };
    this.fnFixtures.set(key, entry);
    return {
      name: key,
      get calls() {
        return entry.calls;
      },
      get called() {
        return entry.calls.length > 0;
      },
      get callCount() {
        return entry.calls.length;
      },
      reset() {
        entry.calls.length = 0;
      },
    };
  }

  /** Names of all function fixtures declared on this world. */
  functionFixtureNames(): string[] {
    return [...this.fnFixtures.keys()];
  }

  clearFunctionFixtures(): void {
    this.fnFixtures.clear();
  }

  // ── Command Fixtures (Mocha/Sinon-style) ──────────────────────────────────

  /**
   * Register a command fixture/stub for a command name (e.g. "@pemit", "+sheet", "say").
   * Returns a stub handle to inspect `.calls`, `.called`, `.callCount`, and `.reset()`.
   */
  commandFixture(
    name: string,
    handler: CommandFixtureHandler = () => {},
  ): CommandFixtureStub {
    const key = name.trim().toLowerCase();
    const entry = { handler, calls: [] as CommandCall[] };
    this.cmdFixtures.set(key, entry);
    return {
      name: key,
      get calls() {
        return entry.calls;
      },
      get called() {
        return entry.calls.length > 0;
      },
      get callCount() {
        return entry.calls.length;
      },
      reset() {
        entry.calls.length = 0;
      },
    };
  }

  clearCommandFixtures(): void {
    this.cmdFixtures.clear();
  }

  // ── DbAccessor ────────────────────────────────────────────────────────────

  readonly db: DbAccessor = {
    queryById: (id: string): Promise<IDBObj | null> => {
      const clean = id.replace(/^#/, "");
      const raw = this.objects.get(clean);
      return Promise.resolve(raw ? this.hydrate(raw) : null);
    },
    queryByName: (name: string): Promise<IDBObj | null> => {
      const lower = name.trim().toLowerCase();
      for (const raw of this.objects.values()) {
        if ((raw.data?.name ?? "").toLowerCase() === lower) {
          return Promise.resolve(this.hydrate(raw));
        }
      }
      return Promise.resolve(null);
    },
    lcon: (locationId: string): Promise<IDBObj[]> => {
      const clean = locationId.replace(/^#/, "");
      const out: IDBObj[] = [];
      for (const raw of this.objects.values()) {
        if (raw.location === clean) out.push(this.hydrate(raw));
      }
      return Promise.resolve(out);
    },
    lwho: (): Promise<IDBObj[]> => {
      const out: IDBObj[] = [];
      for (const raw of this.objects.values()) {
        const flags = raw.flags.toLowerCase().split(/\s+/);
        if (flags.includes("player") && flags.includes("connected")) {
          out.push(this.hydrate(raw));
        }
      }
      return Promise.resolve(out);
    },
    lattr: (objId: string): Promise<string[]> => {
      const raw = this.objects.get(objId.replace(/^#/, ""));
      const attrs = (raw?.data?.attributes as IAttribute[] | undefined) ?? [];
      return Promise.resolve(attrs.map((a) => a.name));
    },
    getAttribute: (obj: IDBObj, attrName: string): Promise<string | null> => {
      return getAttributeValue(obj, attrName, (id) =>
        Promise.resolve(this.objects.get(id) ?? null));
    },
    getTagById: (tagName: string): Promise<string | null> => {
      return Promise.resolve(this.tags.get(tagName.toLowerCase()) ?? null);
    },
    getPlayerTagById: (
      actorId: string,
      tagName: string,
    ): Promise<string | null> => {
      const map = this.playerTags.get(actorId.replace(/^#/, ""));
      return Promise.resolve(map?.get(tagName.toLowerCase()) ?? null);
    },
    lsearch: (opts): Promise<string[]> => {
      const results: string[] = [];
      for (const raw of this.objects.values()) {
        const flags = new Set(raw.flags.toLowerCase().split(/\s+/).filter(Boolean));
        if (opts.type) {
          if (opts.type === "ROOM" && !flags.has("room")) continue;
          if (opts.type === "PLAYER" && !flags.has("player")) continue;
          if (opts.type === "EXIT" && !flags.has("exit")) continue;
          if (
            opts.type === "THING" &&
            (flags.has("room") || flags.has("player") || flags.has("exit"))
          ) continue;
        }
        if (opts.owner && raw.data?.owner !== opts.owner.replace(/^#/, "")) {
          continue;
        }
        if (opts.flags) {
          const req = opts.flags.toLowerCase().split(/\s+/).filter(Boolean);
          if (!req.every((f) => flags.has(f))) continue;
        }
        if (opts.attr) {
          const attrs = (raw.data?.attributes as IAttribute[] | undefined) ?? [];
          const hit = attrs.find((a) =>
            a.name.toUpperCase() === opts.attr!.toUpperCase()
          );
          if (!hit) continue;
          if (opts.attrVal !== undefined && hit.value !== opts.attrVal) {
            continue;
          }
        }
        results.push(`#${raw.id}`);
      }
      return Promise.resolve(results);
    },
    children: (parentId: string): Promise<IDBObj[]> => {
      const clean = parentId.replace(/^#/, "");
      const out: IDBObj[] = [];
      for (const raw of this.objects.values()) {
        if (raw.data?.parent === clean) out.push(this.hydrate(raw));
      }
      return Promise.resolve(out);
    },
    lchannels: (): Promise<string> => {
      return Promise.resolve([...this.channels.keys()].join(" "));
    },
    channelsFor: (playerId: string): Promise<string> => {
      const clean = playerId.replace(/^#/, "");
      const joined: string[] = [];
      for (const [name, members] of this.channels.entries()) {
        if (members.has(clean)) joined.push(name);
      }
      return Promise.resolve(joined.join(" "));
    },
    mailCount: (playerId: string): Promise<number> => {
      return Promise.resolve(
        this.mailCounts.get(playerId.replace(/^#/, "")) ?? 0,
      );
    },
    queueLength: (): Promise<number> => Promise.resolve(0),
    getIdleSecs: (): Promise<number> => Promise.resolve(0),
    getUserFn: (name: string): Promise<string | null> => {
      return Promise.resolve(this.userFns.get(name.toUpperCase()) ?? null);
    },
    createObj: (name: string, _cost: number, actorId: string): Promise<string> => {
      const created = this.thing(name, { owner: actorId, location: actorId });
      return Promise.resolve(created.id);
    },
  };

  // ── Evaluation & Command Execution ────────────────────────────────────────

  async eval(code: string, opts: EvalOptions = {}): Promise<string> {
    const actor = this.resolveObjOrDefault(opts.actor, "1");
    const executor = opts.executor
      ? this.resolveObjOrDefault(opts.executor, actor.id)
      : actor;
    const caller = opts.caller === null
      ? null
      : opts.caller
      ? this.resolveObjOrDefault(opts.caller, actor.id)
      : null;

    const registers = new Map<string, string>();
    if (opts.registers) {
      for (const [k, v] of Object.entries(opts.registers)) {
        registers.set(k, v);
      }
    }

    const ctx: UrsaEvalContext = {
      enactor: actor.id,
      actor,
      executor,
      caller,
      args: opts.args ?? [],
      registers,
      iterStack: [],
      depth: 0,
      maxDepth: opts.maxDepth ?? 100,
      maxOutputLen: opts.maxOutputLen ?? 65_536,
      deadline: Date.now() + (opts.timeoutMs ?? 5_000),
      _engine: softcodeEngine,
      db: this.db,
      output: this.output,
      fnFixtures: this.fnFixtures,
    };

    const startIdx = this.output.messages.length;
    const res = await runSoftcode(code, ctx);
    await this.dispatchCapturedCommands(startIdx, actor.id, executor.id);
    return res;
  }

  /**
   * Simulate a player running a command in the world:
   * 1. Check `$pattern` attributes on inventory, room contents, room, and master room.
   * 2. If matched, evaluate the `$pattern` softcode with %0..%9 = captures.
   * 3. If not matched (or if it matches a registered commandFixture), check command fixtures.
   */
  async runCommand(
    actorRef: string | IDBObj,
    input: string,
    opts: { masterRoomId?: string } = {},
  ): Promise<RunCommandResult> {
    const actorObj = typeof actorRef === "string"
      ? this.getObject(actorRef)
      : actorRef;
    if (!actorObj) {
      throw new Error(`Actor not found: ${String(actorRef)}`);
    }
    const rawActor = this.objects.get(actorObj.id);
    if (!rawActor) {
      throw new Error(`Actor not in world: #${actorObj.id}`);
    }

    const startIdx = this.output.messages.length;
    const masterId = (opts.masterRoomId ?? this.masterRoomId).replace(/^#/, "");

    const dollarDb = {
      query: (filter: { location?: string }): Promise<IDBOBJ[]> => {
        const res: IDBOBJ[] = [];
        for (const obj of this.objects.values()) {
          if (filter.location && obj.location === filter.location) {
            res.push(obj);
          }
        }
        return Promise.resolve(res);
      },
      queryOne: (filter: { id?: string }): Promise<IDBOBJ | null> => {
        if (!filter.id) return Promise.resolve(null);
        return Promise.resolve(this.objects.get(filter.id) ?? null);
      },
    };

    if (this.evalInput && /[[%{\\]/.test(input)) {
      // A % that starts no substitution just disappears on the server.
      const cleaned = input.replace(/(?<!\\)%(?![#NnSOPAsopaL!0-9RBTMrtblwqQvVxXcCiI@=[\\%])/g, "");
      // softcheck's eval would split at ; (a command separator); typed input keeps it.
      const evaluated = (await this.eval(cleaned.replace(/;/g, "\u0001"), { actor: actorObj, executor: actorObj }))
        .replace(/\u0001/g, ";");
      if (!evaluated.startsWith("#-1 Expected")) input = evaluated;
    }
    const match = await findDollarPattern(rawActor, input, masterId, dollarDb);
    if (match) {
      const executor = this.hydrate(match.obj);
      const output = await this.eval(match.attr.value, {
        actor: actorObj,
        executor,
        args: match.captures,
      });
      if (output.trim()) {
        await this.tryCommandFixture(output, actorObj.id, executor.id);
      }
      const slice = this.output.messages.slice(startIdx);
      return {
        matched: true,
        matchedObjectId: match.obj.id,
        matchedAttr: match.attr.name,
        captures: match.captures,
        output,
        messages: slice,
        commands: slice.filter((m) => m.kind === "atcmd").map((m) => m.message),
      };
    }

    // Fallback: check direct command fixture
    const handled = await this.tryCommandFixture(
      input,
      actorObj.id,
      actorObj.id,
    );
    const slice = this.output.messages.slice(startIdx);
    return {
      matched: handled,
      captures: [],
      output: "",
      messages: slice,
      commands: slice.filter((m) => m.kind === "atcmd").map((m) => m.message),
    };
  }

  // ── Internal helpers ──────────────────────────────────────────────────────

  private async dispatchCapturedCommands(
    fromIndex: number,
    actorId: string,
    executorId: string,
  ): Promise<void> {
    const pending = this.output.messages
      .slice(fromIndex)
      .filter((m) => m.kind === "atcmd")
      .map((m) => m.message);

    for (const cmd of pending) {
      const customHandled = await this.tryCommandFixture(
        cmd,
        actorId,
        executorId,
      );
      if (customHandled) continue;
      await this.executeBuiltinAtCmd(cmd, actorId, executorId);
    }
  }

  private async tryCommandFixture(
    raw: string,
    actorId: string,
    executorId: string,
  ): Promise<boolean> {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    const spaceIdx = trimmed.search(/\s/);
    const head = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
    const args = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1);
    const parts = head.split("/");
    const name = parts[0].toLowerCase();
    const switches = parts.slice(1);

    const fixture = this.cmdFixtures.get(name);
    if (!fixture) return false;

    const call: CommandCall = {
      raw: trimmed,
      name,
      switches,
      args,
      actorId,
      executorId,
    };
    fixture.calls.push(call);
    const res = await fixture.handler(call, this);
    if (typeof res === "string" && res.length > 0) {
      this.output.send(res, actorId);
    }
    return true;
  }

  private async executeBuiltinAtCmd(
    cmd: string,
    actorId: string,
    executorId: string,
  ): Promise<void> {
    const trimmed = cmd.trim();
    if (trimmed.startsWith("&")) {
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) return;
      const lhs = trimmed.slice(1, eqIdx).trim();
      const val = trimmed.slice(eqIdx + 1);
      const spIdx = lhs.search(/\s+/);
      if (spIdx === -1) return;
      const attrName = lhs.slice(0, spIdx).trim();
      const objRef = lhs.slice(spIdx + 1).trim();
      const target = await this.resolveTarget(objRef, actorId, executorId);
      if (target) this.setAttr(target.id, attrName, val);
      return;
    }

    const spaceIdx = trimmed.search(/\s/);
    const head = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx))
      .toLowerCase();
    const base = head.split("/")[0];
    const body = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1);

    if (base === "@set") {
      const slash = body.indexOf("/");
      const colon = slash !== -1 ? body.indexOf(":", slash) : -1;
      if (slash !== -1 && colon !== -1) {
        const targetRef = body.slice(0, slash).trim();
        const attrName = body.slice(slash + 1, colon).trim();
        const val = body.slice(colon + 1);
        const target = await this.resolveTarget(targetRef, actorId, executorId);
        if (target) this.setAttr(target.id, attrName, val);
        return;
      }
      const eq = body.indexOf("=");
      if (eq !== -1) {
        const targetRef = body.slice(0, eq).trim();
        const flag = body.slice(eq + 1).trim();
        const target = await this.resolveTarget(targetRef, actorId, executorId);
        if (target) {
          if (flag.startsWith("!")) this.clearFlag(target.id, flag.slice(1));
          else this.setFlag(target.id, flag);
        }
      }
    } else if (base === "@pemit" || base === "@npemit") {
      const eq = body.indexOf("=");
      if (eq === -1) return;
      const targetRef = body.slice(0, eq).trim();
      const msg = body.slice(eq + 1);
      const target = await this.resolveTarget(targetRef, actorId, executorId);
      // TinyMUX sends nothing for an empty message (notify_check returns early).
      if (target && msg !== "") this.output.send(msg, target.id);
    } else if (base === "@emit") {
      const exec = this.objects.get(executorId);
      if (exec?.location) this.output.roomBroadcast(body, exec.location);
    } else if (base === "@remit") {
      const eq = body.indexOf("=");
      if (eq === -1) return;
      const roomRef = body.slice(0, eq).trim();
      const msg = body.slice(eq + 1);
      const room = await this.resolveTarget(roomRef, actorId, executorId);
      if (room) this.output.roomBroadcast(msg, room.id);
    } else if (base === "@oemit") {
      const eq = body.indexOf("=");
      if (eq === -1) return;
      const targetRef = body.slice(0, eq).trim();
      const msg = body.slice(eq + 1);
      const target = await this.resolveTarget(targetRef, actorId, executorId);
      if (target?.location) {
        this.output.roomBroadcast(msg, target.location, target.id);
      }
    } else if (base === "@trigger") {
      const eq = body.indexOf("=");
      const spec = (eq === -1 ? body : body.slice(0, eq)).trim();
      const rawArgs = eq === -1 ? [] : body.slice(eq + 1).split(",");
      const slash = spec.indexOf("/");
      if (slash === -1) return;
      const objRef = spec.slice(0, slash).trim();
      const attrName = spec.slice(slash + 1).trim();
      const target = await this.resolveTarget(objRef, actorId, executorId);
      if (!target) return;
      const attrVal = await this.getAttr(target.id, attrName);
      if (attrVal !== null) {
        await this.eval(attrVal, {
          actor: actorId,
          executor: target.id,
          args: rawArgs,
        });
      }
    } else if (base === "@force") {
      // @force target=cmd — run cmd as the target object
      const eq = body.indexOf("=");
      if (eq === -1) return;
      const targetRef = body.slice(0, eq).trim();
      const forcedCmd = body.slice(eq + 1);
      const target = await this.resolveTarget(targetRef, actorId, executorId);
      if (!target) return;
      const trimmedCmd = forcedCmd.trim();
      if (trimmedCmd.startsWith("@") || trimmedCmd.startsWith("&")) {
        await this.executeBuiltinAtCmd(trimmedCmd, target.id, target.id);
      } else {
        await this.runCommand(target.id, trimmedCmd);
      }
    } else if (base === "@edit") {
      // @edit obj/attr=from,to — replace occurrences of from with to in attr
      const eq = body.indexOf("=");
      if (eq === -1) return;
      const spec = body.slice(0, eq).trim();
      const repl = body.slice(eq + 1);
      const slash = spec.indexOf("/");
      if (slash === -1) return;
      const objRef = spec.slice(0, slash).trim();
      const attrName = spec.slice(slash + 1).trim();
      const comma = repl.indexOf(",");
      if (comma === -1) return;
      const from = repl.slice(0, comma);
      const to = repl.slice(comma + 1);
      const target = await this.resolveTarget(objRef, actorId, executorId);
      if (!target) return;
      const cur = await this.getAttr(target.id, attrName);
      if (cur === null) return;
      this.setAttr(target.id, attrName, cur.split(from).join(to));
    } else if (base === "@mvattr") {
      // @mvattr obj/old=new — rename/move attribute (copy then clear old)
      const eq = body.indexOf("=");
      if (eq === -1) return;
      const spec = body.slice(0, eq).trim();
      const newName = body.slice(eq + 1).trim();
      const slash = spec.indexOf("/");
      if (slash === -1) return;
      const objRef = spec.slice(0, slash).trim();
      const oldName = spec.slice(slash + 1).trim();
      if (!newName) return;
      const target = await this.resolveTarget(objRef, actorId, executorId);
      if (!target) return;
      const val = await this.getAttr(target.id, oldName);
      if (val === null) return;
      this.setAttr(target.id, newName, val);
      this.clearAttr(target.id, oldName);
    }
  }

  private async resolveTarget(
    ref: string,
    actorId: string,
    executorId: string,
  ): Promise<IDBObj | null> {
    const r = ref.trim();
    const low = r.toLowerCase();
    if (low === "me") return this.getObject(executorId);
    if (low === "enactor") return this.getObject(actorId);
    if (low === "here") {
      const exec = this.getObject(executorId);
      return exec?.location ? this.getObject(exec.location) : null;
    }
    if (r.startsWith("#")) {
      const id = r.slice(1);
      return await this.db.queryById(id) ??
        (await this.db.getPlayerTagById(actorId, id)
          .then((tid) => tid ? this.db.queryById(tid) : null)) ??
        (await this.db.getTagById(id)
          .then((tid) => tid ? this.db.queryById(tid) : null));
    }
    return this.db.queryByName(r);
  }

  private resolveObjOrDefault(
    ref: string | IDBObj | undefined,
    fallbackId: string,
  ): IDBObj {
    if (ref && typeof ref !== "string") return ref;
    if (typeof ref === "string") {
      const found = this.getObject(ref);
      if (found) return found;
      return {
        id: ref.replace(/^#/, ""),
        name: `Obj#${ref.replace(/^#/, "")}`,
        flags: new Set<string>(),
        state: {},
        contents: [],
      };
    }
    return this.getObject(fallbackId) ?? {
      id: fallbackId,
      name: `Obj#${fallbackId}`,
      flags: new Set<string>(),
      state: {},
      contents: [],
    };
  }

  private resolveRaw(ref: string): IDBOBJ | null {
    const clean = ref.trim().replace(/^#/, "");
    const byId = this.objects.get(clean);
    if (byId) return byId;
    const low = ref.trim().toLowerCase();
    for (const raw of this.objects.values()) {
      if ((raw.data?.name ?? "").toLowerCase() === low) return raw;
    }
    return null;
  }

  private hydrate(raw: IDBOBJ): IDBObj {
    const flags = new Set(
      raw.flags.split(/\s+/).map((f) => f.toLowerCase()).filter(Boolean),
    );
    return {
      id: raw.id,
      name: raw.data?.name,
      flags,
      location: raw.location,
      state: (raw.data ?? {}) as Record<string, unknown>,
      contents: [],
    };
  }
}

// ── Default world setup (applied to every new SoftcodeWorld) ─────────────────

const defaultWorldSetup: Array<(world: SoftcodeWorld) => void> = [];

/**
 * Register setup applied to every SoftcodeWorld created afterwards (used by
 * the CLI to auto-apply a softcheck.fixtures.json). Returns an undo function.
 */
export function addDefaultWorldSetup(
  fn: (world: SoftcodeWorld) => void,
): () => void {
  defaultWorldSetup.push(fn);
  return () => {
    const i = defaultWorldSetup.indexOf(fn);
    if (i !== -1) defaultWorldSetup.splice(i, 1);
  };
}
