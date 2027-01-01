# moodle-mcp

MCP server and CLI for [Moodle](https://moodle.org/): read courses, assignments, deadlines and files
from the terminal or straight from an AI agent — no browser automation, no scraping of interactive
pages in the common case.

The CLI and MCP tools require Moodle Web Services and an HTTPS site. They use the official
Moodle API, including `core_course_get_contents` and `mod_assign_get_assignments`.

```
$ node cli.mjs courses
     101  Introduction to Data Engineering
     102  Academic English

$ node cli.mjs cm 12345
Module 12345: Example practical task
  type:  assign
  course: 101
  due: —
  max grade: 5
```

## Network configuration

On macOS the client tries a source address from en0 or en1 before retrying without binding.
Use `MOODLE_NO_BIND=1` to follow the system routing policy. TLS verification stays enabled.
For an incomplete certificate chain, ask the administrator to repair the server configuration.
For a private CA, set `NODE_EXTRA_CA_CERTS` to a trusted administrator-provided PEM file before
starting Node. For a missing public intermediate, an administrator can also install a verified
single PEM in `MOODLE_SECRETS_DIR/issuer-<hostname>.pem`. The client checks its signature
against existing roots and uses it only for that hostname. Old `.secrets/tls-chain.pem` caches are ignored.

## Requirements

- Node.js **22.12.0 or newer**
- An account on a Moodle site with Web Services enabled (the standard `moodle_mobile_app` service —
  most universities have it for the mobile app) and, preferably, the
  [Moodle mobile service](https://docs.moodle.org/en/Web_services) enabled for your role.

## Install

```bash
git clone https://github.com/d1zcipline/moodle-mcp.git
cd moodle-mcp
npm ci                 # or: npm install
```

## Configure

Credentials are sealed in an encrypted vault (`.secrets/moodle.vault.json`) and are never written
to disk in plaintext. The vault uses the strongest backend the host offers:

| Host | Backend | What protects the values |
|---|---|---|
| Windows | `dpapi` | DPAPI `CurrentUser` — only this Windows account on this machine can decrypt it |
| macOS | `keychain` | a generic-password item in the login keychain |
| Linux | `secret-service` | GNOME Keyring / KWallet through `secret-tool` |
| anything else | `aes-gcm` | AES-256-GCM keyed by `MOODLE_VAULT_KEY` or a 32-byte key file (mode 600) |

```bash
node cli.mjs vault init      # asks for site URL, login and password (the password is not echoed)
node cli.mjs vault status    # backend, paths and whether plaintext is left — never the values
```

During `vault init`, both the token exchange and the site information request must succeed
before the stored credentials change. A different site needs a separate `MOODLE_SECRETS_DIR`.
If set, `MOODLE_BASE_URL` must match the stored site. Use an interactive prompt for the password.

Upgrading from a version that used `.secrets/moodle.json`: run `node cli.mjs vault migrate` — it
encrypts the plaintext files, verifies the vault and then shreds them.

Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `MOODLE_BASE_URL` | stored site | Moodle site root, no trailing slash |
| `MOODLE_TZ` | system time zone | IANA zone used to render due dates |
| `MOODLE_SECRETS_DIR` | `./.secrets` | Vault and token cache |
| `MOODLE_VAULT_BACKEND` | auto | Force `dpapi`, `keychain`, `secret-service` or `aes-gcm` |
| `MOODLE_VAULT_KEY` | unset | Passphrase for the `aes-gcm` backend (scrypt KDF) |
| `MOODLE_MAX_FILE_BYTES` | 2147483648 | Maximum bytes per streamed download |
| `MOODLE_DATA_DIR` | `./moodle-data` | Where downloaded course material goes |
| `MOODLE_LOCAL_ADDR` | auto (`en0`, `en1`) | Source address to bypass a VPN tunnel |
| `MOODLE_NO_BIND` | unset | Set to `1` to never bind a source address |
| `MOODLE_SERVICE` | `moodle_mobile_app` | Web Services shortname used for the token |
| `MOODLE_DEBUG` | unset | Set to `1` for request-level logs on stderr |

## CLI

```bash
node cli.mjs probe                 # is the site reachable at all, with and without the bind
node cli.mjs login                 # sign in, print name and available API functions
node cli.mjs courses               # my courses
node cli.mjs tree <courseid>       # course outline as markdown
node cli.mjs cm <cmid>             # one module by id= from a Moodle URL
node cli.mjs assign <cmid>         # assignment JSON incl. submission status
node cli.mjs files <courseid>      # every downloadable file
node cli.mjs dump <courseid>       # mirror the whole course into ./moodle-data/<courseid>
```

`dump` exports metadata and files. Matching files are skipped when the source ID, size and
modification time agree. Missing timestamps trigger a fresh download. Use `--no-download`
for metadata only, `--include-status` to add private submission details, and `--out DIR` to
choose a destination. With `--json`, stdout contains only the summary. Progress goes to stderr.
A partial export exits with code 1. Old files are retained. Use a fresh directory before sharing.

## MCP

The server speaks stdio and exposes eight read-only tools.

Codex, from the repository root after installing dependencies and configuring the vault:

```bash
codex mcp add moodle -- "$(command -v node)" "$PWD/mcp-server.mjs"
```

DeepSeek Harness (`~/.dsh/profiles/desktop/cordis.patch.yml`): add the snippet below to the profile
patch, then restart the app or let the profile hot-reload. `serverName: moodle` must be unique per
DSH profile — if an older `moodle` entry already exists, replace or rename it instead of adding a
second server.

```yaml
- insert:
    - id: mcp-moodle
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: moodle
        transport: stdio
        command: node
        args: [/absolute/path/to/moodle-mcp/mcp-server.mjs]
        cwd: /absolute/path/to/moodle-mcp
        toolCallTimeoutMs: 300000
        failOnStartupError: true
```

`command: node` uses the `PATH` of the process that launched DSH; if the app is started from the
GUI and Node comes from nvm/asdf, pass the absolute path to the binary instead — see
[`examples/dsh-cordis.patch.yml`](examples/dsh-cordis.patch.yml).

Claude Desktop (`claude_desktop_config.json`) and most other clients:

```json
{
  "mcpServers": {
    "moodle": {
      "command": "node",
      "args": ["/absolute/path/to/moodle-mcp/mcp-server.mjs"],
      "env": { "MOODLE_BASE_URL": "https://moodle.yourschool.edu" }
    }
  }
}
```

Ready-to-copy files are in [`examples/`](examples).

### Tools

| Tool | Arguments | Returns |
|---|---|---|
| `moodle_whoami` | — | name, user id, site release, number of API functions |
| `moodle_courses` | — | `id — fullname (shortname)` list |
| `moodle_course_structure` | `courseid` | markdown outline with due dates and files |
| `moodle_course_module` | `cmid` | module name/type/course, assignment due date and description |
| `moodle_assignment` | `cmid` or `assignid`+`courseid` | description, dates, grade, attachments, submission status |
| `moodle_list_files` | `courseid` | file list with sizes and token-free `fileurl`s |
| `moodle_download_file` | `url`, `filename?`, `subdir?` | saved path and size |
| `moodle_dump_course` | `courseid`, `download?`, `includeStatus?` | mirror of the whole course on disk |

There are deliberately **no** submission or upload tools: an agent can read everything and change
nothing in Moodle.

## What it stores

```
moodle-data/<courseid>/
  structure.md                  human-readable course outline
  course.json                   raw sections/modules from the API
  summary.json                  what was downloaded into this folder
  files/<section>/<cmid>/<path>/<id>-<file>        course files
  assignments/<cmid>-<name>/
    intro.md                    description, dates, grade, attachments
    assignment.json             assignment + optional private status
    files/<file>                attachments
```

Keep `.secrets/` and course exports private. Both are ignored by Git by default.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Cannot reach … ETIMEDOUT` while the browser works | VPN tunnel drops TLS. `node cli.mjs probe` shows whether the bound attempt succeeds; set `MOODLE_LOCAL_ADDR=<ip>` or disable the VPN. |
| `Cannot verify the TLS certificate` | Check the certificate chain with the site administrator. |
| `No Moodle credentials stored` | Run `node cli.mjs vault init` (or `setup-credentials.sh` / `setup-credentials.ps1`). |
| `No Moodle site configured` | Run `node cli.mjs vault init`, or set `MOODLE_BASE_URL` for a connectivity probe. |
| `Cannot decrypt the vault` / `DPAPI call failed` | The vault was copied from another machine or account. Re-run `node cli.mjs vault init`, or use `MOODLE_VAULT_BACKEND=aes-gcm` with the original `MOODLE_VAULT_KEY`. |
| `Refusing a plain http:// site` | Use HTTPS, including on loopback. |
| `Wrong Moodle username or password` | Moodle rejected the form **or** `login/token.php`. Check the account works in the browser. |
| `Service "moodle_mobile_app" is not available` | Ask the Moodle administrator to enable Web Services. |
| Tools return data but file downloads 403 | The `fileurl` is token-free by design; pass it unchanged to `moodle_download_file`, which attaches the token. Check file permissions and refresh the token — `node cli.mjs login`. |
| Empty `moodle_list_files` | The course may only contain pages, links and forums — check `moodle_course_structure`. |

Run `MOODLE_DEBUG=1 node cli.mjs probe` for request-level detail.

## How it works

| File | Role |
|---|---|
| `lib/http.mjs` | HTTPS client: source-address binding, TLS verification, cookies, redirects, retries |
| `lib/auth.mjs` | form login (`logintoken`), token issue/cache, legacy-vault migration |
| `lib/vault.mjs` | encrypted storage: DPAPI, macOS keychain, Secret Service, AES-256-GCM |
| `lib/ws.mjs` | REST wrappers (`core_course_get_contents`, `mod_assign_*`, `core_files_*`) |
| `lib/course.mjs` | HTML→text, course outline rendering, mirroring to disk |
| `cli.mjs` | command line on top of the same library |
| `mcp-server.mjs` | stdio MCP server, eight read-only tools |

A cached token belongs to one site, profile and service. Reinitializing the vault switches
the profile for subsequent tool calls. Previously started operations may still finish.

## Security

- Login and REST requests send credentials in POST bodies. Moodle pluginfile GET requests use
  a token query parameter. Configure the site and proxies to omit queries from logs.
- Downloads require the configured HTTPS origin, site path and a pluginfile.php or
  webservice/pluginfile.php route, including after redirects. External file hosts are unsupported.
- The client filters common credential keys from text and JSON. Downloaded files remain unchanged.
  Inspect course content and personal data before sharing. New POSIX directories use mode 700
  and files use mode 600. Use a private destination on Windows.
- New keyring entries use unique names. Old shared entries remain in the OS keyring for other
  installations. Remove them manually only after all installations have migrated.
- `node cli.mjs vault destroy --yes` removes local records. Revoke active tokens in Moodle separately.

## License

MIT — see [LICENSE](LICENSE).

Not affiliated with Moodle Pty Ltd or any university. Use it on accounts you are allowed to use.
