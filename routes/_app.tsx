import { type PageProps } from "$fresh/server.ts";
import { ethosDark } from "../static/ds/tokens/ethos.tokens.ts";
import { MIN_SCORE_PHRASE } from "../utils/score_levels.ts";

// The browser chrome matches the page background; a meta tag cannot read a CSS variable, so this is
// the same token (--ethos-bg-base, dark) from the design system's constants.
const THEME_COLOR = ethosDark.bg.base;

// The picture on the link card, as a full address: the crawlers that draw previews on X, Slack, Discord
// and Telegram do not resolve a relative path. The origin is fixed on purpose, never read from the
// request, so the backup Deno address or a proxy passing plain http cannot change it.
const PUBLIC_ORIGIN = "https://anon.ethos.network";
const CARD_IMAGE = `${PUBLIC_ORIGIN}/anonymous-figure.png`;

// What search engines and link previews say about the page, including who can post.
const DESCRIPTION =
  `Submit anonymous reviews for Ethos profiles. Anyone with an ${MIN_SCORE_PHRASE} can give feedback without revealing their identity.`;

export default function App({ Component, url }: PageProps) {
  return (
    <html data-theme="dark">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>Ethos Anonymous Reviews</title>
        
        {/* Basic Meta Tags */}
        <meta name="description" content={DESCRIPTION} />
        <meta name="keywords" content="Ethos, anonymous reviews, blockchain, reputation, Base, crypto" />
        <meta name="author" content="Ethos Network" />
        
        {/* OpenGraph Meta Tags */}
        <meta property="og:title" content="Ethos Anonymous Reviews" />
        <meta property="og:description" content={DESCRIPTION} />
        <meta property="og:type" content="website" />
        <meta property="og:url" content={url.href} />
        <meta property="og:image" content={CARD_IMAGE} />
        <meta property="og:image:alt" content="Anonymous figure representing anonymous reviews" />
        <meta property="og:image:width" content="1011" />
        <meta property="og:image:height" content="654" />
        <meta property="og:site_name" content="Ethos Anonymous Reviews" />
        <meta property="og:locale" content="en_US" />
        
        {/* Twitter Card Meta Tags */}
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="twitter:title" content="Ethos Anonymous Reviews" />
        <meta name="twitter:description" content={DESCRIPTION} />
        <meta name="twitter:image" content={CARD_IMAGE} />
        <meta name="twitter:image:alt" content="Anonymous figure representing anonymous reviews" />
        
        {/* Additional Meta Tags */}
        <meta name="theme-color" content={THEME_COLOR} />
        <meta name="msapplication-TileColor" content={THEME_COLOR} />
        <link rel="canonical" href={url.href} />
        
        {/* Ethos design system, copied into static/ds by scripts/sync-design-system.sh */}
        <link rel="stylesheet" href="/ds/tokens/ethos.css" />
        <link rel="stylesheet" href="/ds/tokens/ethos.icons.css" />
        <link rel="stylesheet" href="/ds/components.css" />
        <link rel="stylesheet" href="/styles.css" />
      </head>
      <body class="min-h-screen">
        <Component />
      </body>
    </html>
  );
}
