"use client";

import { useEffect, useSyncExternalStore } from "react";

/**
 * The last line of defence: shown when the root layout itself fails. It replaces the whole
 * document, so it brings its own <html>, <body>, title and styles (the site's stylesheet and
 * theme script are not loaded here). It follows the visitor's saved theme, or their device.
 */

type Theme = "light" | "dark";

const COLORS: Record<Theme, { bg: string; fg: string; muted: string; subtle: string; line: string }> = {
  light: { bg: "#ffffff", fg: "#101828", muted: "#475467", subtle: "#667085", line: "#eaecf0" },
  dark: { bg: "#0c111d", fg: "#f2f4f7", muted: "#98a2b3", subtle: "#667085", line: "#1d2939" },
};

const DARK_QUERY = "(prefers-color-scheme: dark)";

function readTheme(): Theme {
  const match = /(?:^|; )theme=([^;]*)/.exec(document.cookie);
  const saved = match?.[1] ? decodeURIComponent(match[1]) : "system";
  if (saved === "dark" || saved === "light") return saved;
  return window.matchMedia(DARK_QUERY).matches ? "dark" : "light";
}

function subscribe(onChange: () => void): () => void {
  const media = window.matchMedia(DARK_QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  const theme = useSyncExternalStore(subscribe, readTheme, (): Theme => "light");
  const c = COLORS[theme];
  const digest = typeof error === "object" && error !== null && "digest" in error && typeof error.digest === "string" ? error.digest : null;

  return (
    <html lang="en" style={{ colorScheme: theme, height: "100%" }}>
      <body
        style={{
          margin: 0,
          minHeight: "100%",
          display: "flex",
          flexDirection: "column",
          background: c.bg,
          color: c.fg,
          fontFamily: 'Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
          WebkitFontSmoothing: "antialiased",
        }}
      >
        <title>Something went wrong · Legiit Intelligence</title>
        <meta name="robots" content="noindex" />
        <main style={{ flex: 1, display: "flex", alignItems: "center", padding: "64px 24px" }}>
          <div role="alert" style={{ maxWidth: 560, margin: "0 auto", width: "100%" }}>
            <p style={{ margin: 0, fontSize: 15, fontWeight: 600, letterSpacing: "-0.01em" }}>Legiit Intelligence</p>
            <h1 style={{ margin: "28px 0 0", fontSize: 32, lineHeight: 1.15, fontWeight: 650, letterSpacing: "-0.025em" }}>Something went wrong</h1>
            <p style={{ margin: "14px 0 0", fontSize: 17, lineHeight: 1.6, color: c.muted }}>
              Legiit Intelligence could not load. This is on our side, not yours. Try again; if it keeps happening, come back in a few minutes.
            </p>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 12, marginTop: 28 }}>
              <button
                type="button"
                onClick={() => retry()}
                style={{
                  height: 44,
                  padding: "0 20px",
                  border: 0,
                  borderRadius: 8,
                  background: "linear-gradient(90deg, #8A12DC, #EB47AC)",
                  color: "#ffffff",
                  fontSize: 15,
                  fontWeight: 600,
                  fontFamily: "inherit",
                  cursor: "pointer",
                }}
              >
                Try again
              </button>
              {/* A full page load on purpose: the app around this page is broken, so client navigation cannot be trusted. */}
              {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- see the line above. */}
              <a
                href="/"
                style={{
                  height: 44,
                  display: "inline-flex",
                  alignItems: "center",
                  padding: "0 20px",
                  borderRadius: 8,
                  border: `1px solid ${c.line}`,
                  color: c.fg,
                  fontSize: 15,
                  fontWeight: 600,
                  textDecoration: "none",
                }}
              >
                Go to the home page
              </a>
            </div>
            {digest ? <p style={{ margin: "28px 0 0", fontSize: 13, color: c.subtle }}>Reference for support: {digest}</p> : null}
          </div>
        </main>
        <footer style={{ borderTop: `1px solid ${c.line}`, padding: "18px 24px", fontSize: 13, color: c.subtle }}>
          Legiit Intelligence is independent and not affiliated with X Corp.
        </footer>
      </body>
    </html>
  );
}
