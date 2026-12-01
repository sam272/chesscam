# Photo relay

Lets other players share tuning photos with one checkbox: no GitHub account and no token on their phone. The app posts each case to this small Cloudflare Worker ([worker.js](worker.js)). The Worker checks it and commits it to the private tuning repo with its own token, in the same layout as direct uploads (`cases/<day>/<id>/`). So `tools/pull_tuning.sh`, the case viewer and `tools/train/` work unchanged.

The sharing option only appears in the app once `SHARING.relayUrl` in [src/config.js](../../src/config.js) is set.

## What it checks

- **Origin:** only the app's site (`ALLOWED_ORIGINS`) may post.
- **Content:**
  - a KnightVision case id;
  - at most two photos, which must be real JPEGs, each up to about 500 KB;
  - case data up to 100 KB.
- **Rate:** at most 300 cases per hour per IP for each Worker instance, or tighter with the optional rate-limit binding.

It doesn't store IP addresses. Each case carries only what the app puts in `case.json`: a random contributor ID, the phone and browser type, and the camera measurements. A player can find their ID under *Help improve KnightVision* and quote it to have their photos deleted:

```bash
grep -l '"contributor": "<id>"' tuning-data/cases/*/*/case.json
```

## Set it up (about 10 minutes, free, no software to install)

1. **A GitHub token for the Worker.**
   - On GitHub: Settings → Developer settings → Fine-grained tokens → Generate new token.
   - Repository access: *Only select repositories* → `knightvision-tuning`.
   - Permissions: *Contents: Read and write*. Nothing else.
   - Copy the token. It goes straight into Cloudflare in step 3, nowhere else.
   - Note its expiry date. Sharing stops when it expires, until you make a new one.
2. **The Worker.**
   - Sign up at [dash.cloudflare.com](https://dash.cloudflare.com). The free plan allows 100,000 requests a day.
   - Workers & Pages → Create → Create Worker. Name it `knightvision-relay` and deploy the hello-world.
   - Click *Edit code*, replace everything with the contents of `worker.js`, and click *Deploy*.
3. **Its settings.** In the Worker, go to Settings → Variables and Secrets and add:
   - `REPO` (text): `sam272/knightvision-tuning`
   - `ALLOWED_ORIGINS` (text): `https://sam272.github.io`
   - `GITHUB_TOKEN` (secret): the token from step 1

   Then deploy again.
4. **Point the app at it.** Copy the Worker's URL (like `https://knightvision-relay.<you>.workers.dev`) into `SHARING.relayUrl` in `src/config.js` and deploy the app.

With Node installed, `npx wrangler deploy` and `npx wrangler secret put GITHUB_TOKEN` in this folder do steps 2 and 3 ([wrangler.toml](wrangler.toml) holds the plain settings).

**Check it:** this should answer `403 origin not allowed`. That means the Worker is up and refusing other sites:

```bash
curl -s -X POST https://knightvision-relay.<you>.workers.dev -H 'Origin: https://example.com' -d '{}'
```

Then turn on *Share board photos* in the app and play a few moves. The cases appear in the repo as commits named "Shared case …".

## Limits worth knowing

- **Storage:** a shared game is roughly 80 board photos of about 75 KB, so 6 MB. GitHub suggests keeping a repo under about 1 GB, which is roughly 150 games. Past that, move the storage to Cloudflare R2 or similar. Only `commitFiles` in the Worker changes; the app doesn't.
- **Abuse:** anyone who copies the request could post junk photos into the repo, within the limits above. They can't read anything. If it happens, delete the Worker or revoke the token. Every player's uploads then pause, kept on their phone, until it's back.
