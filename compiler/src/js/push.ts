/**
 * Send softjs output to a running MUX over telnet: log in, send each command,
 * wait for a marker that proves every command ran, and collect the output
 * (including the softjs-lock line, so dbrefs can be saved).
 *
 * Credentials come from the caller (the CLI reads SOFTJS_USER / SOFTJS_PASS
 * from the environment); nothing is stored.
 */
export interface PushOptions {
  host: string;
  port: number;
  user: string;
  password: string;
  /** Commands to send, one per line. @@ comment lines and blank lines are skipped. */
  lines: string[];
  /** Give up after this many ms without the end marker. Default 30000. */
  timeoutMs?: number;
  /** Pause between commands (for servers with a low command quota). Default 0. */
  delayMs?: number;
}

export interface PushResult {
  ok: boolean;
  /** Everything the server sent after login, telnet codes stripped. */
  output: string[];
  /** The softjs-lock line, if the script printed one. */
  lockLine?: string;
  /** Lines that look like errors (Huh?, I don't see that here., Permission denied., #-1). */
  problems: string[];
}

const PROBLEM = /^(Huh\?|I don't see that here\.|Permission denied\.|No match\.|I can't find|That's not a valid|#-1 )/;

export async function pushLines(opts: PushOptions): Promise<PushResult> {
  const conn = await Deno.connect({ hostname: opts.host, port: opts.port });
  const enc = new TextEncoder();
  const marker = `softjs-done-${crypto.randomUUID().slice(0, 8)}`;
  const output: string[] = [];
  let buf = "";
  let done = false;
  let resolveDone: () => void = () => {};
  const finished = new Promise<void>((r) => (resolveDone = r));

  const reader = (async () => {
    const chunk = new Uint8Array(8192);
    const dec = new TextDecoder();
    while (true) {
      let n: number | null;
      try {
        n = await conn.read(chunk);
      } catch {
        break;
      }
      if (n === null) break;
      buf += dec.decode(stripTelnet(chunk.subarray(0, n)), { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, i).replace(/\r$/, "").replace(/\x1b\[[0-9;]*m/g, "");
        buf = buf.slice(i + 1);
        output.push(line);
        if (line.includes(marker)) {
          done = true;
          resolveDone();
        }
      }
    }
    resolveDone();
  })();

  const send = async (text: string) => {
    await conn.write(enc.encode(text + "\r\n"));
  };
  await send(`connect ${quoteName(opts.user)} ${opts.password}`);
  for (const line of opts.lines) {
    if (!line.trim() || line.startsWith("@@")) continue;
    await send(line);
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
  }
  // @wait 0 queues behind everything the script queued (triggers, @tel ...).
  await send(`@wait 0=think ${marker}`);
  const timer = setTimeout(() => resolveDone(), opts.timeoutMs ?? 30000);
  await finished;
  clearTimeout(timer);
  try {
    await send("QUIT");
  } catch { /* already closed */ }
  try {
    conn.close();
  } catch { /* already closed */ }
  await reader;
  const lockLine = output.find((l) => l.startsWith("softjs-lock "));
  const problems = output.filter((l) => PROBLEM.test(l));
  return { ok: done && !problems.length, output, lockLine, problems };
}

function quoteName(name: string): string {
  return name.includes(" ") ? `"${name}"` : name;
}

/** Drop telnet negotiation (IAC sequences) from raw bytes. */
export function stripTelnet(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b !== 255) {
      out.push(b);
      continue;
    }
    const cmd = bytes[i + 1];
    if (cmd === 255) {
      out.push(255);
      i++;
    } else if (cmd === 250) {
      // Subnegotiation: skip to IAC SE.
      i += 2;
      while (i < bytes.length && !(bytes[i] === 255 && bytes[i + 1] === 240)) i++;
      i++;
    } else if (cmd !== undefined && cmd >= 251 && cmd <= 254) {
      i += 2;
    } else {
      i++;
    }
  }
  return new Uint8Array(out);
}
