import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { env } from "@/lib/env";
import "./globals.css";

const inter = localFont({
  src: [
    { path: "./fonts/Inter-latin.woff2", weight: "100 900", style: "normal" },
  ],
  variable: "--font-inter",
  display: "swap",
  fallback: ["ui-sans-serif", "system-ui", "-apple-system", "Segoe UI", "Roboto", "Helvetica Neue", "Arial", "sans-serif"],
});

const TITLE = "Legiit Intelligence — see what is genuinely working on social media";
const DESCRIPTION =
  "Legiit Intelligence researches X for you: posts that truly broke out, early signals, what audiences are asking for, and original ideas for what to create next — every claim shown with its evidence.";

/**
 * Site-wide metadata. Pages set their own title, description and canonical address; the share
 * image comes from `opengraph-image.tsx` beside this file. Pages that are not for search engines
 * (the signed-in product, shared links, sign-in screens) set `robots` themselves.
 */
export function generateMetadata(): Metadata {
  return {
    metadataBase: new URL(env.siteUrl()),
    title: { default: TITLE, template: "%s · Legiit Intelligence" },
    description: DESCRIPTION,
    applicationName: "Legiit Intelligence",
    robots: { index: true, follow: true },
    formatDetection: { telephone: false, email: false, address: false },
    openGraph: {
      type: "website",
      siteName: "Legiit Intelligence",
      locale: "en_US",
      title: TITLE,
      description:
        "Research that separates real breakouts from big accounts doing their usual numbers. Evidence first, then ideas for what to create.",
    },
    twitter: { card: "summary_large_image" },
  };
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
    { media: "(prefers-color-scheme: dark)", color: "#0c111d" },
  ],
};

/**
 * Applies the saved theme before the first paint so the page never flashes the wrong colours.
 * The preference lives in a cookie ("theme" = system | light | dark); "system" follows the device.
 */
const THEME_SCRIPT = `(function(){try{var m=document.cookie.match(/(?:^|; )theme=([^;]*)/);var t=m?decodeURIComponent(m[1]):"system";var d=t==="dark"||(t!=="light"&&window.matchMedia("(prefers-color-scheme: dark)").matches);var c=document.documentElement.classList;if(d){c.add("dark")}else{c.remove("dark")}}catch(e){}})()`;

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en" className={`${inter.variable} h-full`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className="flex min-h-full flex-col bg-bg text-fg antialiased">{children}</body>
    </html>
  );
}
