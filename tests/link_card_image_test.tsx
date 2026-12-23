// The link card (the preview X, Slack, Discord and Telegram draw for a shared
// link) can only load its picture from a full address: a crawler does not
// resolve "/anonymous-figure.png" against the page it read. Both picture tags
// must be the public address on every page and on every host the app answers
// on, and the size the card announces must be the picture's real size.
//
// Renders the app shell (routes/_app.tsx) with the renderer Fresh itself uses.
// Needs --allow-read to read the picture's size, as `deno task test` grants.
import { assertEquals } from "$std/assert/mod.ts";
import { type PageProps } from "$fresh/server.ts";
import { renderToString } from "$fresh/src/server/deps.ts";
import App from "../routes/_app.tsx";

const CARD_IMAGE = "https://anon.ethos.network/anonymous-figure.png";

// Every address the page is asked for: the public one, the backup Deno
// address, a proxy that passes plain http on, a developer's machine, and a
// page that is not the front page.
const REQUESTS = [
  "https://anon.ethos.network/",
  "https://ethos-anonymous-reviews.ethos.deno.net/",
  "http://anon.ethos.network/",
  "http://localhost:8000/",
  "https://ethos-anonymous-reviews.ethos.deno.net/greet/someone?ref=x",
];

/** The page's HTML as Fresh would send it for a request to `href`. */
function renderPage(href: string): string {
  const props = {
    url: new URL(href),
    Component: () => <main>page</main>,
  } as unknown as PageProps;
  return renderToString(<App {...props} />);
}

/** The content of every `<meta>` whose property or name is `key`. */
function metaContents(html: string, key: string): string[] {
  const found: string[] = [];
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/g)) {
    const id = /\b(?:property|name)="([^"]*)"/.exec(tag)?.[1];
    const content = /\bcontent="([^"]*)"/.exec(tag)?.[1];
    if (id === key && content !== undefined) found.push(content);
  }
  return found;
}

/** Width and height in pixels, read from a PNG file's header. */
async function pngSize(path: string | URL): Promise<[number, number]> {
  const bytes = await Deno.readFile(path);
  const header = new DataView(bytes.buffer, bytes.byteOffset, 24);
  assertEquals(
    new TextDecoder().decode(bytes.subarray(12, 16)),
    "IHDR",
    "a PNG starts with its IHDR chunk",
  );
  return [header.getUint32(16), header.getUint32(20)];
}

for (const href of REQUESTS) {
  Deno.test(`the link card's picture is a full public address when the page is asked for at ${href}`, () => {
    const html = renderPage(href);

    assertEquals(metaContents(html, "og:image"), [CARD_IMAGE]);
    assertEquals(metaContents(html, "twitter:image"), [CARD_IMAGE]);
  });
}

Deno.test("the link card announces the picture's real pixel size", async () => {
  const [width, height] = await pngSize(
    new URL("../static/anonymous-figure.png", import.meta.url),
  );
  const html = renderPage("https://anon.ethos.network/");

  assertEquals(metaContents(html, "og:image:width"), [String(width)]);
  assertEquals(metaContents(html, "og:image:height"), [String(height)]);
});
