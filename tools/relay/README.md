# Relay

A small Cloudflare Worker with two jobs:

- **Photo sharing** (below): players share tuning photos without a GitHub account.
- **Online games** ([room.js](room.js)): two players, each at their own board, play one game. See [Online games](#online-games).

## Photo sharing

Lets other players share tuning photos with one checkbox: no GitHub account and no token on their phone. The app posts each case to this small Cloudflare Worker ([worker.js](worker.js)). The Worker checks it and commits it to the private tuning repo with its own token, in the layout the tools read (`cases/<day>/<id>/`). So `tools/pull_tuning.sh`, the case viewer and `tools/train/` work unchanged.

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

## Online games

One player taps *Online → Start an online game* and gets a code like `QX7-K2M`. They send it as a link (`…/chesscam/#join=QX7K2M`), and the other player taps it and joins. Each phone reads its own player's moves and tells them the other's, just as it does the computer's moves.

**How it works:**
- Each game is a Durable Object (`Room` in [room.js](room.js)), named by its code. It keeps the move list, the players' names, any offer waiting for an answer (takeback or draw) and the result.
- Both phones hold a WebSocket to it. After every change, it sends both phones the whole game.
- It only checks whose turn it is. Each phone checks that moves are legal.
- A phone that drops off (screen locked, network change) reconnects and catches up from the move list.
- Moves made while offline are sent once it's back.

**Who can play:** the code lets one more phone join, and after that the game is closed. Each phone holds a random seat token, which is the only key to its side. A third phone gets "That game already has two players."

**What's kept:** the moves, and the names the players typed, if any. A game is deleted a day after its last move. No IP addresses are kept.

**Routes** (all limited to the app's origin, and the posts to the same per-IP limit as photos):
- `POST /rooms` with `{ color, name }`: start a game.
- `POST /rooms/<code>/join` with `{ name, seat? }`: take the free seat, or this phone's own again.
- `GET /rooms/<code>/live?seat=…`: the game's WebSocket.

**Deploying:** the Durable Object needs Wrangler; the dashboard editor can't set one up. In this folder:

```bash
npx wrangler login
```

```bash
npx wrangler deploy
```

The GitHub token secret stays as it was. The settings in [wrangler.toml](wrangler.toml) replace the dashboard's, so keep them the same.

**Free plan:** Durable Objects that store their data in SQLite are included. The limits are 100,000 requests a day, with WebSocket messages counting as 1/20 of a request each. A game is a few hundred messages.

**Trying it locally:**
1. In this folder, run `npx wrangler dev --port 8787 --var "ALLOWED_ORIGINS:http://localhost:8765,http://127.0.0.1:8765"`.
2. Open the app twice, once at `http://localhost:8765/?simulator&relay=http://127.0.0.1:8787` and once at the same address with `127.0.0.1` in place of `localhost`. The two addresses give each window its own storage.

