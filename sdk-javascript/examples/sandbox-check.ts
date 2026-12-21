// Sandbox check (read-only): profile, funds, one quote and up to three live ticks.
//
// Run it once after your first sandbox login to see that the switch, the login and the stream all
// work. It places no order.
//
// Set-up (see docs/sandbox.md): get sandbox access from TradeSmart, then log in:
//
//   npx tradesmart login --sandbox
//
// and run `node sandbox-check.ts`. The script asks for the sandbox itself
// (`config: { environment: "sandbox" }`), so it reads only the TRADESMART_SANDBOX_* variables or
// the saved sandbox login, never your production login.
//
// Exit codes: 0 once the sandbox answered the reads and the stream connected (a quiet sandbox that
// sends fewer than three ticks in 30 seconds is not a failure: the script says how many arrived);
// 1 on any SDK error, including no usable sandbox login; and 1 when NSE RELIANCE-EQ is not found,
// on purpose: the sandbox shares production's script master, so a missing symbol means a broken
// setup.
import {
  Exchange,
  TradeSmart,
  TradeSmartError,
  TradeSmartStream,
  type TouchlineAck,
  type TouchlineFeed,
} from "tradesmart";

const TICKS_WANTED = 3;
const TICK_WAIT_SECONDS = 30;

/** The key and only the fields the message carries (a feed holds just what changed). */
function fields(message: TouchlineAck | TouchlineFeed): string {
  const parts = [`${message.exchange ?? "?"}|${message.token ?? "?"}`];
  if (message.lastPrice !== null) parts.push(`last=${message.lastPrice.toString()}`);
  if (message.volume !== null) parts.push(`volume=${message.volume.toString()}`);
  return parts.join(" ");
}

async function main(): Promise<number> {
  let client: TradeSmart;
  try {
    client = TradeSmart.fromEnv({ config: { environment: "sandbox" } });
  } catch (error) {
    // No sandbox login, or it expired at 06:00 IST.
    if (!(error instanceof TradeSmartError)) throw error;
    console.error(`No usable sandbox login, nothing was sent: ${error.message}`);
    return 1;
  }

  try {
    console.log(`Environment: ${client.environment}`);
    let token: string;
    try {
      console.log(`Profile:     ${(await client.profile()).uname ?? "unknown"}`);
      console.log(`Cash:        ${(await client.margins()).cash?.toString() ?? "not reported"}`);
      const matches = await client.searchInstruments("RELIANCE-EQ");
      const match = matches.find(
        (m) => m.exchange === Exchange.NSE && m.tradingsymbol === "RELIANCE-EQ" && m.token !== null,
      );
      if (match?.token == null) {
        console.error("NSE RELIANCE-EQ was not found in the sandbox.");
        return 1;
      }
      token = match.token;
      const quote = await client.quote(Exchange.NSE, token);
      console.log(`RELIANCE-EQ: last price ${quote.lastPrice?.toString() ?? "n/a"}`);
    } catch (error) {
      // A refusal, a network failure or a timeout.
      if (!(error instanceof TradeSmartError)) throw error;
      console.error(`Request failed: ${error.message}`);
      return 1;
    }

    const ticks: string[] = [];
    const errors: Error[] = [];
    let finish: () => void = () => undefined;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });

    // The sandbox client's stream: it connects to the sandbox WebSocket.
    const stream = TradeSmartStream.fromClient(client, {
      onTouchline: (message) => {
        if (message.t === "tk") {
          // The subscription's snapshot, not a tick.
          console.log(`Snapshot:    ${fields(message)}`);
          return;
        }
        ticks.push(fields(message));
        console.log(`Tick ${String(ticks.length)}:      ${ticks[ticks.length - 1] ?? ""}`);
        if (ticks.length >= TICKS_WANTED) finish();
      },
      onError: (error) => {
        errors.push(error);
        finish();
      },
    });
    const timer = setTimeout(finish, TICK_WAIT_SECONDS * 1000);
    try {
      await stream.connect();
      await stream.subscribeTouchline(`NSE|${token}`);
      await done;
    } catch (error) {
      // Login rejected, network failure, timeout, ...
      if (!(error instanceof TradeSmartError)) throw error;
      console.error(`Stream failed: ${error.message}`);
      return 1;
    } finally {
      clearTimeout(timer);
      await stream.close();
    }

    const failure = errors[0];
    if (failure !== undefined) {
      console.error(`Stream error: ${failure.message}`);
      return 1;
    }
    if (ticks.length < TICKS_WANTED) {
      console.log(
        `${String(ticks.length)} of ${String(TICKS_WANTED)} ticks arrived in ${String(TICK_WAIT_SECONDS)} s ` +
          "(the sandbox may be quiet; that is not a failure).",
      );
    }
    console.log("Sandbox check passed.");
    return 0;
  } finally {
    await client.close();
  }
}

process.exitCode = await main();
