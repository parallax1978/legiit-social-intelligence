import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { CodeBlock, InlineCode } from "@/components/marketing/CodeBlock";
import { ENDPOINT_GROUPS, MCP_TOOLS, SCOPE_LABEL, curlExample, type Endpoint, type Scope } from "@/components/marketing/developer-docs";
import { Band, PageIntro } from "@/components/marketing/MarketingShell";
import { Tag } from "@/components/ui/Basics";
import { buttonClass } from "@/components/ui/Button";
import { env } from "@/lib/env";
import { cn } from "@/components/marketing/cn";

export const metadata: Metadata = {
  title: "Developers: API, MCP server and browser extension",
  description:
    "Use Legiit Intelligence from your own code with the REST API, from AI assistants with the MCP server, or on X with the browser extension. One developer key for all three.",
  alternates: { canonical: "/developers" },
};

const KEYS_PATH = "/settings/developer-keys";
const EXTENSION_ZIP = "/downloads/legiit-intelligence-extension.zip";
const EXAMPLE_KEY = "li_AbCd2345_…";

const CONTENTS = [
  { id: "keys", title: "Developer keys" },
  { id: "api", title: "REST API" },
  { id: "mcp", title: "MCP server" },
  { id: "extension", title: "Browser extension" },
];

const SCOPE_HELP: Record<Exclude<Scope, "none">, string> = {
  read: "See your research, reports, drafts, saved items, followed topics and the library of measured posts.",
  research: "Start research, follow-up questions, creator reports and drafts. These count against your daily allowances.",
  write: "Save posts and findings, follow or drop topics, and delete research.",
};

export default function DevelopersPage() {
  const site = env.siteUrl();
  const apiBase = `${site}/api/v1`;
  const mcpUrl = `${site}/api/mcp`;
  return (
    <>
      <PageIntro kicker="Developers" title="Build with Legiit Intelligence">
        Use the same research from your own code with the REST API, from an AI assistant with the MCP server, or straight from X with the browser
        extension. All three act for your account with a developer key, and see exactly what you see in the app.
      </PageIntro>

      <Band className="pb-2">
        <nav aria-label="On this page" className="flex flex-wrap gap-2">
          {CONTENTS.map((c) => (
            <a
              key={c.id}
              href={`#${c.id}`}
              className="inline-flex h-9 items-center rounded-md border border-line px-3 text-small font-medium text-muted hover:border-line-strong hover:text-fg"
            >
              {c.title}
            </a>
          ))}
        </nav>
      </Band>

      {/* Keys ------------------------------------------------------------------------------------ */}
      <DocSection id="keys" title="Developer keys" lead="One key works for the API, the MCP server and the extension.">
        <ol className="flex list-decimal flex-col gap-2 pl-5 marker:text-subtle">
          <li>
            Sign in and open{" "}
            <Link href={KEYS_PATH} className="font-medium text-accent underline underline-offset-4">
              Settings → Developer keys
            </Link>
            .
          </li>
          <li>Create a key and choose what it may do. A key made for the browser extension gets all three permissions.</li>
          <li>
            Copy it straight away: it is shown only once. Keys look like <InlineCode>{EXAMPLE_KEY}</InlineCode>. We keep only a fingerprint of it, so we
            cannot show it again; if you lose it, revoke it and create another.
          </li>
          <li>
            Send it with every request as <InlineCode>Authorization: Bearer &lt;your key&gt;</InlineCode>.
          </li>
        </ol>
        <dl className="mt-2 divide-y divide-line border-y border-line">
          {(Object.keys(SCOPE_HELP) as (keyof typeof SCOPE_HELP)[]).map((scope) => (
            <div key={scope} className="grid gap-1 py-3 sm:grid-cols-[8rem_1fr] sm:gap-6">
              <dt>
                <ScopeTag scope={scope} />
              </dt>
              <dd className="text-[0.9375rem] text-muted">{SCOPE_HELP[scope]}</dd>
            </div>
          ))}
        </dl>
        <p className="text-[0.9375rem] text-muted">
          Each key has a limit on requests per minute. Research, creator reports and drafts count against the same daily allowances as in the app. Every
          API answer says where you stand in its <InlineCode>X-RateLimit-Limit</InlineCode>, <InlineCode>X-RateLimit-Remaining</InlineCode> and{" "}
          <InlineCode>X-RateLimit-Reset</InlineCode> headers. Revoking a key in Settings stops it everywhere at once.
        </p>
      </DocSection>

      {/* REST API -------------------------------------------------------------------------------- */}
      <DocSection id="api" title="REST API" lead="JSON over HTTPS, for scripts, dashboards and your own tools.">
        <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-[10rem_1fr]">
          <dt className="text-small font-medium text-fg">Base address</dt>
          <dd className="min-w-0">
            <InlineCode>{apiBase}</InlineCode>
          </dd>
          <dt className="text-small font-medium text-fg">Authentication</dt>
          <dd className="text-[0.9375rem] text-muted">
            <InlineCode>Authorization: Bearer &lt;your key&gt;</InlineCode> on every request except the description below.
          </dd>
          <dt className="text-small font-medium text-fg">Full description</dt>
          <dd className="text-[0.9375rem] text-muted">
            <a href="/api/v1/openapi.json" className="font-medium text-accent underline underline-offset-4">
              /api/v1/openapi.json
            </a>{" "}
            (OpenAPI 3.1): every field, parameter value and answer. It is generated from the same definitions the API checks requests against.
          </dd>
        </dl>

        <div className="flex flex-col gap-3">
          <h3 className="text-item text-fg">How it behaves</h3>
          <ul className="flex list-disc flex-col gap-1.5 pl-5 text-[0.9375rem] text-muted marker:text-subtle">
            <li>
              JSON in and out, with <InlineCode>snake_case</InlineCode> field names and times in ISO 8601, UTC.
            </li>
            <li>
              A number we could not measure is <InlineCode>null</InlineCode>, never 0.
            </li>
            <li>
              Lists answer <InlineCode>{'{ "data": [...], "next_cursor": "..." }'}</InlineCode>. Pass <InlineCode>cursor</InlineCode> to get the next
              page; <InlineCode>next_cursor</InlineCode> is <InlineCode>null</InlineCode> on the last one.
            </li>
            <li>
              Work that takes time (research, creator reports, drafts) answers <InlineCode>202</InlineCode> straight away with an id. Ask for that id
              until it is finished.
            </li>
            <li>
              Errors answer <InlineCode>{'{ "error": { "code": "...", "message": "..." } }'}</InlineCode> with a matching status: 400{" "}
              <InlineCode>invalid_request</InlineCode>, 401 <InlineCode>unauthorized</InlineCode>, 403 <InlineCode>forbidden</InlineCode>, 404{" "}
              <InlineCode>not_found</InlineCode>, 409 <InlineCode>conflict</InlineCode>, 422 <InlineCode>unprocessable</InlineCode>, 429{" "}
              <InlineCode>rate_limited</InlineCode> or <InlineCode>allowance_reached</InlineCode>, 503 <InlineCode>unavailable</InlineCode>.
            </li>
          </ul>
        </div>

        <CodeBlock label="Try it: put your key in LI_KEY, then ask who you are" code={`export LI_KEY="li_…"\ncurl "${apiBase}/me" \\\n  -H "Authorization: Bearer $LI_KEY"`} />

        <div className="flex flex-col gap-12 pt-4">
          {ENDPOINT_GROUPS.map((group) => (
            <section key={group.id} id={group.id} aria-labelledby={`${group.id}-title`} className="scroll-mt-24">
              <h3 id={`${group.id}-title`} className="text-section text-fg">
                {group.title}
              </h3>
              {group.description ? <p className="mt-1 text-[0.9375rem] text-muted">{group.description}</p> : null}
              <ul className="mt-5 flex flex-col gap-8">
                {group.endpoints.map((endpoint) => (
                  <li key={`${endpoint.method} ${endpoint.path}`}>
                    <EndpointDoc endpoint={endpoint} base={apiBase} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </DocSection>

      {/* MCP ------------------------------------------------------------------------------------- */}
      <DocSection
        id="mcp"
        title="MCP server"
        lead="Let an AI assistant that supports the Model Context Protocol research for you, with the evidence attached."
      >
        <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-[10rem_1fr]">
          <dt className="text-small font-medium text-fg">Server address</dt>
          <dd className="min-w-0">
            <InlineCode>{mcpUrl}</InlineCode>
          </dd>
          <dt className="text-small font-medium text-fg">Connection</dt>
          <dd className="text-[0.9375rem] text-muted">Streamable HTTP. Each request stands on its own; nothing to keep open.</dd>
          <dt className="text-small font-medium text-fg">Authentication</dt>
          <dd className="text-[0.9375rem] text-muted">
            Your developer key as a bearer token: <InlineCode>Authorization: Bearer &lt;your key&gt;</InlineCode>.
          </dd>
        </dl>

        <div className="flex flex-col gap-4">
          <h3 className="text-item text-fg">Add it to your MCP client</h3>
          <p className="text-[0.9375rem] text-muted">
            In a client that takes a command, such as Claude Code, add it with your key in the header:
          </p>
          <CodeBlock
            label="Command line"
            code={`claude mcp add --transport http legiit-intelligence ${mcpUrl} \\\n  --header "Authorization: Bearer ${EXAMPLE_KEY}"`}
          />
          <p className="text-[0.9375rem] text-muted">
            Clients configured with a JSON file usually take this shape. Field names differ a little between clients, so check yours:
          </p>
          <CodeBlock
            label="JSON configuration"
            code={JSON.stringify(
              { mcpServers: { "legiit-intelligence": { type: "http", url: mcpUrl, headers: { Authorization: `Bearer ${EXAMPLE_KEY}` } } } },
              null,
              2,
            )}
          />
          <p className="text-[0.9375rem] text-muted">Use a key with the permissions the tools you want need. Keep the key out of shared files.</p>
        </div>

        <div className="flex flex-col gap-4">
          <h3 className="text-item text-fg">Tools</h3>
          <p className="text-[0.9375rem] text-muted">
            Each tool says plainly what was measured and what is interpretation. Answers are short JSON with a one-line summary; ask for{" "}
            <InlineCode>{'detail: "full"'}</InlineCode> to get a whole report.
          </p>
          <ul className="divide-y divide-line border-y border-line">
            {MCP_TOOLS.map((tool) => (
              <li key={tool.name} className="grid gap-1.5 py-3.5 sm:grid-cols-[13rem_6.5rem_1fr] sm:items-baseline sm:gap-6">
                <InlineCode className="justify-self-start text-[0.875rem]">{tool.name}</InlineCode>
                <span>
                  <ScopeTag scope={tool.scope} />
                </span>
                <span className="text-[0.9375rem] text-muted">{tool.summary}</span>
              </li>
            ))}
          </ul>
        </div>
      </DocSection>

      {/* Extension ------------------------------------------------------------------------------- */}
      <DocSection
        id="extension"
        title="Browser extension"
        lead="Save a post, investigate it or get a report on its creator without leaving X."
      >
        <p className="text-[0.9375rem] text-muted">
          It works in Google Chrome, Microsoft Edge, Brave and other Chromium browsers (version 110 or later). It is installed from a download; it is
          not listed in any extension store.
        </p>
        <div>
          <a href={EXTENSION_ZIP} download className={buttonClass("secondary", "md")}>
            Download the extension (.zip)
          </a>
        </div>

        <div className="grid gap-10 lg:grid-cols-2">
          <div>
            <h3 className="text-item text-fg">Install it</h3>
            <ol className="mt-3 flex list-decimal flex-col gap-2 pl-5 text-[0.9375rem] text-muted marker:text-subtle">
              <li>Download the zip above and unzip it. Keep the folder it makes: your browser loads the extension from it.</li>
              <li>
                Open your browser&rsquo;s extensions page: <InlineCode>chrome://extensions</InlineCode> (Chrome, Brave and most others) or{" "}
                <InlineCode>edge://extensions</InlineCode> (Edge).
              </li>
              <li>Turn on Developer mode.</li>
              <li>Choose Load unpacked and select the unzipped folder.</li>
              <li>Pin Legiit Intelligence from the puzzle-piece menu in the toolbar. Its settings page opens by itself the first time.</li>
            </ol>
          </div>
          <div>
            <h3 className="text-item text-fg">Connect your account</h3>
            <ol className="mt-3 flex list-decimal flex-col gap-2 pl-5 text-[0.9375rem] text-muted marker:text-subtle">
              <li>
                In Legiit Intelligence, open{" "}
                <Link href={KEYS_PATH} className="font-medium text-accent underline underline-offset-4">
                  Settings → Developer keys
                </Link>{" "}
                and create an extension key. Copy it.
              </li>
              <li>Open the extension&rsquo;s settings (click its toolbar button, then Settings), paste the key and choose Connect.</li>
              <li>It shows the account you are connected as and what you have left today. Test connection checks again at any time.</li>
            </ol>
          </div>
        </div>

        <div>
          <h3 className="text-item text-fg">What it sends</h3>
          <ul className="mt-3 flex list-disc flex-col gap-1.5 pl-5 text-[0.9375rem] text-muted marker:text-subtle">
            <li>Only the address of the post, or the handle of the profile, you choose, with your key, and only to Legiit Intelligence.</li>
            <li>It never reads the pages you visit or their numbers. We measure every post ourselves.</li>
            <li>
              It asks only for <InlineCode>storage</InlineCode>, <InlineCode>activeTab</InlineCode>, <InlineCode>contextMenus</InlineCode> and access to
              the Legiit Intelligence site. Your key stays in that browser; Disconnect removes it.
            </li>
            <li>Research and creator reports started from the extension count against the same daily allowances as in the app.</li>
          </ul>
        </div>
      </DocSection>
    </>
  );
}

function DocSection({ id, title, lead, children }: { id: string; title: string; lead: string; children: ReactNode }) {
  return (
    <Band id={id} labelledBy={`${id}-title`} className="scroll-mt-20 border-t border-line py-12 sm:py-16">
      <div className="grid gap-8 lg:grid-cols-[minmax(0,3fr)_minmax(0,9fr)] lg:gap-14">
        <div className="lg:sticky lg:top-24 lg:self-start">
          <h2 id={`${id}-title`} className="text-title text-fg">
            {title}
          </h2>
          <p className="mt-2 text-[0.9375rem] text-muted">{lead}</p>
        </div>
        <div className="flex min-w-0 max-w-3xl flex-col gap-6 text-[0.9375rem] leading-6 text-fg">{children}</div>
      </div>
    </Band>
  );
}

const METHOD_TONE: Record<Endpoint["method"], string> = {
  GET: "text-positive",
  POST: "text-accent",
  DELETE: "text-danger",
};

function EndpointDoc({ endpoint, base }: { endpoint: Endpoint; base: string }) {
  return (
    <article className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <code className="font-mono text-[0.9375rem] font-semibold [overflow-wrap:anywhere]">
          <span className={cn("mr-2", METHOD_TONE[endpoint.method])}>{endpoint.method}</span>
          <span className="text-fg">{endpoint.path}</span>
          {endpoint.query ? <span className="font-normal text-subtle">{endpoint.query}</span> : null}
        </code>
        <ScopeTag scope={endpoint.scope} />
      </div>
      <p className="text-[0.9375rem] text-muted">
        {endpoint.summary} <span className="text-subtle">Answers: {endpoint.returns}.</span>
      </p>
      <CodeBlock label="Example" code={curlExample(base, endpoint)} />
    </article>
  );
}

/** The permission a call needs, as a short label (the full words are in its title and for screen readers). */
function ScopeTag({ scope }: { scope: Scope }) {
  const words = scope === "none" ? "No key needed" : `Needs the ${scope} permission`;
  return (
    <span title={words}>
      <Tag tone={scope === "research" ? "accent" : "neutral"} className="whitespace-nowrap">
        <span aria-hidden="true">{SCOPE_LABEL[scope]}</span>
        <span className="sr-only">{words}</span>
      </Tag>
    </span>
  );
}
