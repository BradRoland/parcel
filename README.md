# Parcel

Parcel is a self-hosted download portal for people who have access through Authentik. Users search all Usenet categories in Prowlarr, pick a release, and collect the result from the same SABnzbd instance used by the library apps. Each user sees their own transfers. Parcel serves the finished files itself.

## Try the local sample

![Parcel search results in the sample workspace](docs/preview.png)

With Node.js 24.13 or later, run `npm ci` and `npm run preview`. Open http://127.0.0.1:8797 and search for **coast**. Both sample releases contain small downloadable files. Preview binds to loopback, uses a fresh temporary directory, and requires no service credentials. Production starts with `npm start` or the Compose service.

## Configure your installation

Run `npm run setup` from the project folder with Node.js 24.13 or later. The guided setup writes a private `.env` file and prompts for your service addresses, API keys, Authentik provider and storage paths. It hides secrets while you type and preserves any existing configuration. Docker-only installations can copy `.env.example` to `.env` and fill in the same values by hand.

| Connection | How Parcel uses it |
| --- | --- |
| Prowlarr | Searches your configured Usenet indexers and fetches the selected NZB. |
| SABnzbd | Runs downloads in Parcel's dedicated category on your existing client. |
| Authentik | Signs users in through OpenID Connect. |
| Radarr (optional) | Checks your movie library when you open a movie search result with a TMDB ID. |
| Sonarr (optional) | Checks your series library when you open a TV search result with a TVDB ID. |

For either optional library, enter the service URL and its API key together. Leave both blank to disable it. Library checks are read-only. To change connections later, edit your private `.env` and run `docker compose up -d`.

## Install beside SABnzbd

1. In **SABnzbd → Config → Categories**, add a category named **parcel** with its own folder under Completed Download Folder. For example, use `parcel` for the category folder if SABnzbd sees its completed root at `/downloads/complete`. Keep one folder per job. Disable sorting, post-processing scripts and any flattening or renaming of job directories for this category. Do not assign it to an Arr import or other cleanup process. Use your existing SABnzbd instance, servers and queue.
2. Create that category folder on the host and a separate private state directory for SQLite. The paths in `.env.example` are examples. Set the container UID and GID to an account that can read completed files, traverse and remove their directories, and write to the state directory. Grant permissions on these two folders only.
3. In **Authentik → Applications**, create an application with a confidential OAuth2/OpenID Connect provider. Enable the **Authorization Code** grant. Use per-provider issuer mode, a signing key, the `openid` and `profile` scopes, and a strict redirect URI of `https://YOUR-PORTAL/auth/callback`. Bind the intended users or group through the application's access policy. Copy the issuer exactly as it appears in the provider's discovery document, including the trailing slash.
4. In the private configuration created above, enter the public HTTPS origin, Authentik client credentials, Prowlarr URL and API key, and the full API key for SABnzbd. The service URLs must be reachable from the Parcel container. Use the actual LAN hostname or join the existing Docker network if using service names. Parcel accepts NZBs proxied by Prowlarr and HTTPS redirects to the addresses registered on the selected indexer. For an indexer that uses a separate download CDN, turn off Redirect in Prowlarr so it proxies the NZB. Set `SAB_CATEGORY_PATH` to the absolute category path **inside SABnzbd** and `HOST_CATEGORY_PATH` to that same directory **on the host**. Keep `.env` private.
5. Run `docker compose up -d --build` in this directory. Route the portal's HTTPS hostname to the published port. The default bind address is loopback for a host-local reverse proxy. Set `BIND_IP` to the appropriate LAN/interface address for an existing tunnel or reverse proxy on another host. Configure the proxy for long, unbuffered downloads with caching disabled. Use one Parcel process and one replica per database.
6. Sign in, search for a small release, queue it, and choose **Save to device** when ready. Verify that it reaches **Collected** and that its `parcel-<uuid>` job folder disappears from the dedicated category.

## Administration

Sign in with the configured Authentik administrator and open **Admin**. The dashboard lists transfer stages, account activity, client IPs, file expiry deadlines, cleanup outcomes and measured storage freed. **File retention** accepts 1 to 30 days and applies to releases that become ready after the setting is saved. Visitor and transfer IP records are retained for 30 days. Older transfers show the details that were recorded at the time.

Set `PARCEL_ADMIN_OWNER` to the SHA-256 hex digest of the OIDC issuer, a pipe, and the designated account's immutable subject. The issuer and subject must match the verified ID token. Configure `TRUSTED_PROXY_IPS` with exact tunnel connector addresses when available. A route-private origin Host override can also be configured with `PARCEL_TUNNEL_HOST` for connectors behind network address translation. Direct connections use their socket IP.

After signing in, open **Admin / Settings** for stalled downloads, content filtering and file retention. The stall timeout defaults to 30 minutes and accepts 1 to 1440 minutes, or 0 to turn it off. Parcel watches the active download at the front of the SABnzbd queue. Progress, pauses, service errors and monitoring gaps reset the timer. If the timeout expires, Parcel checks the job again, requests removal of its partial files and blocklists the posting. Jobs with automatic alternatives enabled can then try a different posting.

## Collection and cleanup

- **Share for 15 minutes** creates a one-time link for anyone who receives it. The recipient's browser starts the download when the link opens. Creating another share for the same file replaces the previous share. The link expires after 15 minutes or at the file's existing retention deadline, whichever comes first. Once Parcel finishes sending the shared file, it removes its server copy. After an interrupted send, the owner can create a fresh share.
- **Save to device** streams the original file, or a ZIP for a release containing multiple files. A multi-file release uses ZIP64 as needed and streams without creating another archive on the server.
- **Copy link** creates an account-bound link valid for 15 minutes. Minting a new link replaces the previous one. Viewing the link or a link scanner opening the page does not consume it. Starting the actual file transfer claims it atomically.
- Browsers with the local file picker confirm the byte count and close the destination file before sending the cleanup receipt. Keep Parcel open until it reports the save. If the browser only supports ordinary downloads, choose **I saved it** after the download finishes. The same control recovers a successful save if the tab lost its connection before acknowledging it.
- After a broken transfer the user can request a fresh link. For a personal download, a completed network send alone keeps the source available for recovery. Uncollected files expire 24 hours after they become ready by default. Each transfer shows its own deadline. An active device transfer can finish before cleanup begins. Existing ready files receive a full retention period when this feature is first installed. Link expiry and file retention use separate timers.
- Cleanup checks the completed path reported by SABnzbd, the transfer UUID, and the names, identities, sizes and modification times of the files. It accepts ordinary files in the job folder and refuses symbolic links and hard-linked files. It removes only the verified job directory and retries pending cleanup after restart. SABnzbd retains its normal history entry.
- The state directory stores transfer records and hashed session and link tokens. Back it up with the service stopped. Session cookies are secure, HTTP-only and expire after eight hours. API credentials remain in the server environment.

## License

Parcel is distributed under the [MIT license](LICENSE). The bundled Geist font uses the [SIL Open Font License](public/font-license.txt).

## Verification

Run `npm test` with Node.js 24.13 or newer. The tests use temporary folders and disposable service fixtures.

Protocol references: [Prowlarr search](https://wiki.servarr.com/en/prowlarr/search), [SABnzbd API](https://sabnzbd.org/wiki/configuration/5.0/api), [Authentik OAuth2 and OIDC](https://docs.goauthentik.io/add-secure-apps/providers/oauth2/).

