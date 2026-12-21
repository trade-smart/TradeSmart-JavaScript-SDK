// `runCli`: the whole command line behind one function with injected I/O (so tests drive it
// without a terminal), the JavaScript twin of Python's `main()`. It never prints a token, secret
// key, checksum or auth code. Exit codes: 0 success, 1 failed or cancelled, 2 usage or
// configuration error.
import { type Environment } from "../config.js";
import { selectedByVariable, VARIABLE, VARIABLE_NOTE } from "../environments.js";
import { ConfigurationError } from "../errors.js";
import { PROG, parseCli, type Command } from "./args.js";
import { CliCancelled, errnoReason, type CliIo, type ExitCode } from "./io.js";
import {
  backticked,
  foreignKeyFile,
  forgetCommand,
  login,
  otherEnvironmentKeys,
  pathArg,
  tokenFileOf,
  type ChosenBy,
  type Printed,
} from "./login.js";
import {
  KeyFileError,
  keyFilePath,
  deleteKeyFile,
  forgetKeys,
  notAKeyFile,
  savedClientIds,
} from "../token-store/key-file.js";
import { deleteTokenFile, refuseLogout, TokenFileError } from "../token-store/token-file.js";

type LogoutCommand = Extract<Command, { command: "logout" }>;

/** Delete the token file and say so; a file that is not a token file is left alone. */
async function removeLogin(io: CliIo, path: string): Promise<ExitCode> {
  try {
    const removed = await deleteTokenFile(path);
    io.stdout(removed ? `Removed the saved login at ${path}.` : `No saved login at ${path}.`);
    return 0;
  } catch (error) {
    if (error instanceof TokenFileError) {
      io.stderr(`Nothing removed: ${error.message}, so it was left as it is.`);
    } else {
      io.stderr(`Could not remove the saved login at ${path} (${errnoReason(error)}).`);
    }
    return 1;
  }
}

/** Remove the saved keys of `clientId`, or the whole file when `undefined`; say which. */
async function forgetSavedKeys(
  io: CliIo,
  keysPath: string,
  clientId: string | undefined,
  forget: Printed,
): Promise<ExitCode> {
  if (clientId !== undefined) {
    try {
      const forgotten = await forgetKeys(keysPath, clientId);
      io.stdout(
        forgotten
          ? `Forgot the saved keys for ${clientId} in ${keysPath}.`
          : `No saved keys for ${clientId} in ${keysPath}.`,
      );
      return 0;
    } catch (error) {
      if (error instanceof KeyFileError && foreignKeyFile(keysPath)) {
        io.stderr(
          `Cannot forget the keys of ${clientId}: ${notAKeyFile(keysPath)}, so it was left as it is.`,
        );
      } else if (error instanceof KeyFileError) {
        io.stderr(
          `Cannot forget the keys of ${clientId}: ${error.message}. Run ` +
            `${backticked(forget, undefined, io.platform)} ` +
            "(without --client-id) to remove the whole file.",
        );
      } else {
        io.stderr(`Could not update the saved keys at ${keysPath} (${errnoReason(error)}).`);
      }
      return 1;
    }
  }
  let ids: string[] | null;
  try {
    ids = await savedClientIds(keysPath);
  } catch (error) {
    if (!(error instanceof KeyFileError)) throw error;
    ids = null; // unusable: removed below without reading or showing it
  }
  let removed: boolean;
  try {
    removed = await deleteKeyFile(keysPath);
  } catch (error) {
    if (error instanceof KeyFileError) {
      // Another program's credentials.json beside the token file: never ours to delete.
      io.stderr(`No saved keys removed: ${error.message}, so it was left as it is.`);
    } else {
      io.stderr(`Could not remove the saved keys at ${keysPath} (${errnoReason(error)}).`);
    }
    return 1;
  }
  if (!removed) io.stdout(`No saved keys at ${keysPath}.`);
  else if (ids === null) io.stdout(`Removed the unreadable saved keys file ${keysPath}.`);
  else {
    io.stdout(`Forgot the saved keys of every client id (${ids.join(", ")}): removed ${keysPath}.`);
  }
  return 0;
}

async function logout(
  io: CliIo,
  command: LogoutCommand,
  environment: Environment,
  chosenBy: ChosenBy,
): Promise<ExitCode> {
  const path = tokenFileOf(io, command.tokenFile, environment);
  // Never remove the other environment's login (sdk-behaviour 6.8); nothing is removed, keys included.
  const refusal = refuseLogout(path, environment, {
    pathArg: pathArg(path, io.platform),
    variableSet: chosenBy.variableSet,
  });
  if (refusal !== null) {
    io.stderr(refusal);
    return 1;
  }
  let status = await removeLogin(io, path);
  if (command.forgetKeys) {
    const keysPath = keyFilePath(path, environment);
    const clientId = command.clientId?.trim();
    const problem = clientId === undefined ? null : otherEnvironmentKeys(keysPath, environment);
    if (problem !== null) {
      // Forgetting one id would rewrite that file under this name.
      io.stderr(`Cannot forget the keys of ${clientId ?? ""}: ${problem}`);
      return 1;
    }
    const forgot = await forgetSavedKeys(
      io,
      keysPath,
      clientId,
      forgetCommand(io, path, environment),
    );
    status = Math.max(status, forgot) as ExitCode;
  }
  return status;
}

/**
 * The command's environment: `--sandbox`, else `TRADESMART_ENVIRONMENT`, else production. A bad
 * variable, or `--sandbox` with `TRADESMART_ENVIRONMENT=production`, is a usage error (exit 2,
 * before anything is read, sent or removed); the message is returned. Also says how the variable
 * took part (the variable note and the refusals' suffix depend on it, sdk-behaviour 6.6, 6.8).
 */
function cliEnvironment(
  sandbox: boolean,
  env: NodeJS.ProcessEnv,
): { environment: Environment; chosenBy: ChosenBy } | { error: string } {
  let variable: Environment | null;
  try {
    variable = selectedByVariable(env);
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error;
    return { error: error.message };
  }
  if (sandbox) {
    if (variable === "production") {
      return { error: `--sandbox conflicts with ${VARIABLE}=production; remove one` };
    }
    return {
      environment: "sandbox",
      chosenBy: { variable: false, variableSet: variable !== null },
    };
  }
  return {
    environment: variable ?? "production",
    chosenBy: { variable: variable !== null, variableSet: variable !== null },
  };
}

/** Run the command line (`argv` without the node and script names); returns the exit code. */
export async function runCli(argv: readonly string[], io: CliIo): Promise<ExitCode> {
  const parsed = parseCli(argv);
  if (parsed.kind === "help") {
    for (const line of parsed.text.split("\n")) io.stdout(line);
    return 0;
  }
  if (parsed.kind === "usage") {
    io.stderr(`${PROG}: error: ${parsed.message}`);
    io.stderr(`Run \`${PROG} --help\` for the options.`);
    return 2;
  }
  const command = parsed.command;
  // Decided once, before anything is read, sent or removed.
  const chosen = cliEnvironment(command.sandbox, io.env);
  if ("error" in chosen) {
    io.stderr(chosen.error);
    return 2;
  }
  const { environment, chosenBy } = chosen;
  // TRADESMART_ENVIRONMENT chose the sandbox: login prints the note after its first line; the
  // others print it first, on stderr (the stdout of token-path stays the bare path).
  const note = environment === "sandbox" && chosenBy.variable;
  if (note && command.command !== "login") io.stderr(VARIABLE_NOTE);
  try {
    switch (command.command) {
      case "login":
        return await login(io, command, environment, chosenBy);
      case "token-path":
        io.stdout(tokenFileOf(io, command.tokenFile, environment));
        return 0;
      case "logout":
        return await logout(io, command, environment, chosenBy);
    }
  } catch (error) {
    if (error instanceof CliCancelled || io.interrupt?.aborted === true) {
      io.stderr("Cancelled.");
      return 1;
    }
    // Only the type and message of an SDK or system error: never a stack, which could carry values.
    io.stderr(`Unexpected error: ${error instanceof Error ? error.name : "error"}`);
    return 1;
  }
}
