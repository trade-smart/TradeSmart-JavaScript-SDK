# The login command

`npx tradesmart` logs you in once a day and saves the day's access token, so that
`TradeSmart.fromEnv()` finds it. It writes the same files as every TradeSmart SDK's
login command (Python, JavaScript, Java, .NET, Go and Rust): the same folder, names and format, so one
login serves all of them.

```bash
npx tradesmart login        # the default command: plain `npx tradesmart` does the same
npx tradesmart token-path   # print the token file's path
npx tradesmart logout       # delete the saved login
```

Once the package is installed in a project, the command is `tradesmart` (`npx tradesmart` finds it).
You need your Client ID, the App Key and the Secret Key of your API app, and `http://127.0.0.1:8080/callback`
registered as the Redirect URL
([Get API access](getting-started.md#1-get-api-access)).

## The sandbox

`--sandbox` (on `login`, `token-path` and `logout`; or `TRADESMART_ENVIRONMENT=sandbox`) works against
TradeSmart's sandbox instead of your live account: its login page, `sandbox-token.json`,
`sandbox-credentials.json` and only the `TRADESMART_SANDBOX_*` variables. It never saves over or removes
a production login, and the other way round: the refusal names the logout command that removes that file
(followed by `(PowerShell)` when its path is quoted for PowerShell only, and by
`(unset TRADESMART_ENVIRONMENT first)` while that variable is set). See [The sandbox](sandbox.md).

## What `login` does

1. Asks for what it does not have (Client ID, App Key, Secret Key; the Secret Key is typed without echo,
   and no answer is kept in a line history, so the Up arrow at a later question cannot show it).
2. Opens the TradeSmart login page in your browser and waits up to 120 seconds on
   `127.0.0.1:8080` for the redirect to `/callback`. The first valid code wins; it is exchanged once. Only
   the browser's own page load can deliver it: a request whose `Host` is not `127.0.0.1`, `localhost`,
   `[::1]` (or the `--listen-host` address), or that the browser marks as part of another page (an
   image, a script or a `fetch`: `Sec-Fetch-Mode` other than `navigate`, `Sec-Fetch-Dest` other than
   `document`), gets HTTP 400, does not use up the login, and the command prints one line naming the
   kind of request it refused. A browser that sends no `Sec-Fetch-*` headers is accepted.
3. If no browser can be opened, the port is busy, the wait runs out or you pass `--no-browser`, it prints
   the URL and asks you to paste the code or the whole redirect URL. This is a fallback: run on a machine
   with a browser and the login completes by itself. When another program is listening on the port, the
   command says so and does not open the browser itself (the redirect would reach that program); stop
   that program and log in again, or open the URL yourself and paste the code from the address bar.
4. Checks that the token belongs to the Client ID you asked for (TradeSmart has no OAuth `state`), and
   saves nothing if it does not.
5. Saves the login and prints the name, the Client ID and the expiry (IST). The token is valid until the
   next 06:00 IST.

It never prints the token, the Secret Key, the checksum or the code. Exit codes: `0` success, `1` the login
failed or was cancelled, `2` a usage or configuration error.

## Options

| Option              | Applies to    | What it does                                                                                                                                                     |
| ------------------- | ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--token-file PATH` | all           | Use this token file instead of `TRADESMART_TOKEN_FILE` (`TRADESMART_SANDBOX_TOKEN_FILE` with `--sandbox`) or the per-user default                                |
| `--sandbox`         | all           | Use the TradeSmart sandbox, not your live account: its login page, token file, saved keys and variables                                                          |
| `--client-id ID`    | login, logout | Your Client ID (else `TRADESMART_CLIENT_ID`, with `--sandbox` `TRADESMART_SANDBOX_CLIENT_ID`, else a prompt)                                                     |
| `--app-key KEY`     | login         | Your App Key. Prefer `TRADESMART_APP_KEY` (`TRADESMART_SANDBOX_APP_KEY` with `--sandbox`) or the prompt: command-line arguments are visible to other local users |
| `--port PORT`       | login         | The port of the redirect URL (1 to 65535, default 8080); it must match the registered Redirect URL                                                               |
| `--listen-host IP`  | login         | The IPv4 address the callback server binds (default `127.0.0.1`); see Docker below                                                                               |
| `--no-browser`      | login         | Do not open a browser or listen: print the URL and ask for the code                                                                                              |
| `--no-save-keys`    | login         | Do not save the keys typed at the prompt (or given with `--app-key`)                                                                                             |
| `--forget-keys`     | logout        | Also remove the saved keys: of `--client-id` only, or of every Client ID without it                                                                              |

The Secret Key comes only from `TRADESMART_SECRET_KEY`, the saved keys or the no-echo prompt, never from
an option.

## Saved keys

So that the next login asks only for the browser step, the command saves your App Key and Secret Key
per Client ID.

- **Where:** `credentials.json` beside the token file in use (on Windows `%APPDATA%\tradesmart\`, else
  `~/.config/tradesmart/`, or beside `--token-file`).
- **What is saved:** only keys you typed at the prompt or gave with `--app-key`, and only after the token was
  saved; keys from environment variables are never saved. A failed save only warns.
- **Protection:** created with mode `0600` in a `0700` folder, replaced atomically. **It is not encrypted**:
  whoever can read the file can read the keys. On a shared or retired computer remove them with
  `npx tradesmart logout --forget-keys`.
- **Keys changed on the dashboard?** A login with outdated saved keys fails and the command says the
  saved keys were used and shows the command to forget them; run it and log in again.
- **A damaged or unknown `credentials.json`** stops the login (exit `2`) with a message naming the file,
  never its content, and the file is never overwritten. When it is not a TradeSmart saved-keys file at
  all (another program's `credentials.json`), the message says so: move or rename it.

| Command                                              | Removes                                               |
| ---------------------------------------------------- | ----------------------------------------------------- |
| `npx tradesmart logout`                              | the saved login only; the saved keys stay             |
| `npx tradesmart logout --forget-keys --client-id ID` | the saved login and that Client ID's saved keys       |
| `npx tradesmart logout --forget-keys`                | the saved login and the saved keys of every Client ID |

`logout` removes only files it recognises: a token file (a JSON object with `client_id`, `access_token`
and `expires_at`, expired or not) and a saved-keys file (a JSON object with a numeric `version` and a
`clients` object, as the SDK writes it, also one whose entries are damaged or whose version this SDK does
not know). Any other file at those paths, for example another program's `credentials.json` (even one
with a `version` key) or a `--token-file` that names some other file, is left as it is, and `logout`
says so and exits `1`.

## Docker

From a clone of the repository's `sdk-javascript` folder the `login` service runs the command in a
container, with the callback port published to your computer's loopback only:

```bash
docker compose run --rm --service-ports login --client-id YOUR_CLIENT_ID
```

Inside the container the callback server listens on `0.0.0.0` (`--listen-host`) so the published port
reaches it; the Redirect URL stays `http://127.0.0.1:8080/callback`. The service keeps the login in the
`tradesmart-login` volume, shared with the Python SDK's compose project and the `dev` service. Any non-loopback `--listen-host` prints a warning, and only
an IPv4 address is accepted.

For the [sandbox](sandbox.md), add `--sandbox` (with your sandbox user id):

```bash
docker compose run --rm --service-ports login --sandbox --client-id YOUR_SANDBOX_USER_ID
```

The container sees only the variables the compose file passes to it; the `login` service passes
`TRADESMART_ENVIRONMENT` and the sandbox client id, App Key, Secret Key and access token variables (when set on
your machine), as well as the production ones. A token-file variable names a path inside the container, so leave
`TRADESMART_TOKEN_FILE` and `TRADESMART_SANDBOX_TOKEN_FILE` unset for the Docker login (the token goes to the
Docker volume). The command asks for the sandbox App Key and Secret Key (the prompts start with `Sandbox`); its
first line says `SANDBOX:` when it runs in the sandbox.

Only the `login` service passes `TRADESMART_ENVIRONMENT` and the sandbox variables. In the `dev` service,
select the sandbox in the config (`environment: "sandbox"`), pass `--sandbox` to `logout` and
`token-path`, or add `-e TRADESMART_ENVIRONMENT` (and the sandbox variables, such as `-e TRADESMART_SANDBOX_CLIENT_ID`)
to `docker compose run`.

## From code

`TradeSmart.fromEnv()` reads the saved login ([Configuration](configuration.md#environment-variables-and-the-saved-login)). When it
finds none or an expired one, the error tells you to run `npx tradesmart login`. To log in from your own
program, for example a web application, use `loginUrl()` and `generateSession()`
([Getting started](getting-started.md#your-own-login-flow)).
