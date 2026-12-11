import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";

/**
 * The brand card shown when a Legiit Intelligence page is shared (1200 × 630). It carries no
 * numbers and no examples: only the product name and its promise, on the dark brand surface.
 *
 * The font is Inter SemiBold (OFL, licence beside it). The image renderer cannot read woff2, so
 * an OpenType copy lives in src/components/marketing/og/. It is read once, at module scope, so the
 * card is built at build time.
 */

export const alt = "Legiit Intelligence: see what is genuinely working on social media";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const interSemiBold = await readFile(join(process.cwd(), "src/components/marketing/og/Inter-SemiBold.otf"));
const logo = await readFile(join(process.cwd(), "public/brand/legiit-logo-on-dark.svg"));
const logoSrc = `data:image/svg+xml;base64,${logo.toString("base64")}`;

export default function Image() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "72px 80px",
          background: "#0c111d",
          backgroundImage: "radial-gradient(circle at 92% 8%, rgba(138, 18, 220, 0.38), rgba(12, 17, 29, 0) 46%)",
          color: "#f9fafb",
          fontFamily: "Inter",
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-end", gap: 18 }}>
          <img src={logoSrc} width={129} height={60} alt="" />
          <div style={{ display: "flex", fontSize: 40, letterSpacing: "-0.02em", paddingBottom: 6 }}>Intelligence</div>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 28 }}>
          <div style={{ display: "flex", fontSize: 72, lineHeight: 1.06, letterSpacing: "-0.035em", maxWidth: 980 }}>
            See what is genuinely working on social media.
          </div>
          <div style={{ display: "flex", fontSize: 30, lineHeight: 1.35, color: "#98a2b3", maxWidth: 900 }}>
            Posts that truly broke out, measured against each creator&rsquo;s usual results, with the evidence behind every claim.
          </div>
        </div>

        <div style={{ display: "flex", height: 8, width: 220, borderRadius: 4, backgroundImage: "linear-gradient(90deg, #8A12DC, #EB47AC)" }} />
      </div>
    ),
    { ...size, fonts: [{ name: "Inter", data: interSemiBold, weight: 600, style: "normal" }] },
  );
}
