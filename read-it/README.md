# Read-it

Paste a link to an article and read it cleanly formatted — ads and clutter removed, pictures kept — in the same typefaces and color schemes as Journal-it.

It's a small website with its own server: the server fetches the page, pulls out the article with Mozilla's Readability (the engine behind Firefox Reader View), cleans it, and relays the pictures so they show even on sites that block outside apps. Nothing you read is saved.

## Put it online with Render (free)
1. Sign in at https://render.com with your GitHub account.
2. Choose **New → Blueprint**, pick the `Journal-it` repository, and approve. Render reads `render.yaml` and builds Read-it.
3. It asks for `READIT_KEY`: type any password-like phrase to keep strangers from using your server, or leave it blank. If you set one, Read-it asks for it once on each device.
4. When it's done, open the `https://read-it-….onrender.com` address it gives you.

On the free plan the server sleeps after about 15 minutes unused, so the first article after a break can take up to a minute to appear.

## Using it
- **Phone:** open your Read-it address in Safari or Chrome and use *Add to Home Screen* for an app icon. On Android, Read-it then also appears in the Share menu.
- Paste a link (or text containing one) and tap **Read**. You can also open `your-address/?url=ARTICLE_LINK` directly.
- The palette button sets typeface, colors, text size, line spacing and page width.

Sites behind a paywall or that block reading apps can't be read.

## Run it on your own computer
```
cd read-it
npm install
node server.js      # then open http://localhost:3000
```
